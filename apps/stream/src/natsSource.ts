import {
  CellRegistered,
  CellVitalsReported,
  HomeostasisChanged,
  EntranceClientsReported,
  type EntranceClients,
  PlanApplied,
  PlanApproved,
  PlanCanaryStarted,
  PlanHumanDecided,
  PlanProposed,
  PlanRejected,
  PlanRevert,
  PlanReverted,
  PlanTrialed,
  PlanVerified,
  GuardAnomalyRaised,
  StorageSnapshotReported,
  BackupStateReported,
  BackupRequested,
  type BackupState,
  PlanVoted,
  QueenHeartbeat,
  type HiveEvent,
  type HiveMessage,
  type LadderStep,
  type Plan,
} from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { publishEvent } from '@hive/cell-kit'
import { randomBytes } from 'node:crypto'
import { jetstream } from '@nats-io/jetstream'
import { connect, type NatsConnection } from '@nats-io/transport-node'
import { createLiveHive } from './liveHive.ts'
import type { HiveSource } from './source.ts'

/**
 * The live source of hive.stream: real cells over NATS instead of the scripted simulation.
 *
 * Two ordered consumers, each replaying what the stream holds and then following it live:
 * - HIVE_SYS, hive.sys.cell.register: every manifest registered so far, then new ones;
 * - HIVE_VITALS, hive.sys.cell.vitals.>: the latest vector of every cell (the stream keeps one per
 *   cell for a minute), then each new one every 5 s.
 * So a dashboard sees the cells at once, not after the next report. The queen's topics follow the
 * same way: her heartbeat (HIVE_VITALS), the homeostasis ladder and plans (HIVE_SYS). Every event is
 * checked against its contract; a malformed one is logged and skipped.
 */

export type NatsSourceOptions = {
  servers: string
  user?: string
  pass?: string
  log?: (line: string) => void
}

const checkRegistered = compileCheck(CellRegistered.schema, 'registration')
const checkVitals = compileCheck(CellVitalsReported.schema, 'vitals')
const checkBeat = compileCheck(QueenHeartbeat.schema, 'heartbeat')
const checkStep = compileCheck(HomeostasisChanged.schema, 'homeostasis')
const checkClients = compileCheck(EntranceClientsReported.schema, 'entrance clients')
const checkProposed = compileCheck(PlanProposed.schema, 'plan')
const checkApproved = compileCheck(PlanApproved.schema, 'plan verdict')
const checkRejected = compileCheck(PlanRejected.schema, 'plan verdict')
const checkVoted = compileCheck(PlanVoted.schema, 'plan vote')
const checkApplied = compileCheck(PlanApplied.schema, 'plan applied')
const checkCanary = compileCheck(PlanCanaryStarted.schema, 'canary report')
const checkVerified = compileCheck(PlanVerified.schema, 'forecast check')
const checkAnomaly = compileCheck(GuardAnomalyRaised.schema, 'guard anomaly')
const checkTrialed = compileCheck(PlanTrialed.schema, 'trial report')
const checkRevert = compileCheck(PlanRevert.schema, 'revert request')
const checkReverted = compileCheck(PlanReverted.schema, 'revert report')
const checkSnapshot = compileCheck(StorageSnapshotReported.schema, 'storage snapshot')
const checkBackups = compileCheck(BackupStateReported.schema, 'backup state')

const follow = async (nc: NatsConnection, stream: string, subject: string, handle: (event: unknown) => void, stopped: () => boolean) => {
  const consumer = await jetstream(nc).consumers.get(stream, { filter_subjects: subject })
  const messages = await consumer.consume()
  void (async () => {
    for await (const message of messages) {
      if (stopped()) break
      try {
        handle(message.json())
      } catch {
        handle(null)
      }
    }
  })()
  return messages
}

export const natsSource = async ({ servers, user, pass, log = () => undefined }: NatsSourceOptions) => {
  const instance = randomBytes(3).toString('hex')
  const nc = await connect({ servers: servers.split(','), name: 'hive-stream', user, pass, maxReconnectAttempts: -1, reconnectTimeWait: 1_000 })
  log(`live source: connected to NATS ${servers}`)

  return (broadcast: (message: HiveMessage) => void): HiveSource => {
    const hive = createLiveHive(broadcast)
    let stopped = false
    const subscriptions: { stop: () => void }[] = []

    const skip = (kind: string, problem: string) => log(`live source: skipped a ${kind} event that breaks its contract: ${problem}`)

    void follow(
      nc,
      'HIVE_SYS',
      CellRegistered.type,
      (event) => {
        const problem = checkRegistered(event)
        if (problem) return skip('registration', problem)
        const { manifest, instance } = (event as HiveEvent<{ manifest: Parameters<typeof hive.register>[0]; instance: string }>).data
        hive.register(manifest, Date.now(), { instance, envelope: event })
      },
      () => stopped,
    )
      .then((messages) => subscriptions.push(messages))
      .catch((error: Error) => log(`live source: registrations unavailable (${error.message}); cells will show without their manifests`))

    void follow(
      nc,
      'HIVE_VITALS',
      'hive.sys.cell.vitals.>',
      (event) => {
        const problem = checkVitals(event)
        if (problem) return skip('vitals', problem)
        hive.vitals((event as HiveEvent<Parameters<typeof hive.vitals>[0]>).data, Date.now(), event)
      },
      () => stopped,
    )
      .then((messages) => subscriptions.push(messages))
      .catch((error: Error) => log(`live source: vitals unavailable (${error.message})`))

    /** One more ordered consumer, with the contract check and the skip log every follower shares. */
    const listen = (stream: string, subject: string, label: string, handle: (event: HiveEvent) => void) =>
      void follow(nc, stream, subject, (event) => (event && typeof event === 'object' ? handle(event as HiveEvent) : skip(label, 'not JSON')), () => stopped)
        .then((messages) => subscriptions.push(messages))
        .catch((error: Error) => log(`live source: ${label} unavailable (${error.message})`))
    const timeOf = (event: HiveEvent) => Date.parse(event.time) || Date.now()

    listen('HIVE_VITALS', QueenHeartbeat.type, 'heartbeat', (event) => {
      const problem = checkBeat(event)
      if (problem) return skip('heartbeat', problem)
      hive.queenBeat(event.data as { leader: string; term: number }, timeOf(event))
    })
    listen('HIVE_VITALS', 'hive.sys.entrance.clients.>', 'entrance clients', (event) => {
      const problem = checkClients(event)
      if (problem) return skip('entrance clients', problem)
      hive.clients(event.data as EntranceClients)
    })
    listen('HIVE_SYS', 'hive.sys.guard.anomaly', 'anomaly', (event) => {
      const problem = checkAnomaly(event)
      if (problem) return skip('guard anomaly', problem)
      hive.guardAnomaly(event.data as Parameters<typeof hive.guardAnomaly>[0], timeOf(event))
    })
    listen('HIVE_SYS', 'hive.sys.homeostasis.>', 'homeostasis', (event) => {
      const problem = checkStep(event)
      if (problem) return skip('homeostasis', problem)
      hive.homeostasis(event.data as { step: LadderStep; apps?: Record<string, LadderStep> })
    })
    listen('HIVE_SYS', 'hive.sys.plan.>', 'plan', (event) => {
      if (event.type === PlanProposed.type) {
        const problem = checkProposed(event)
        if (problem) return skip('plan', problem)
        return hive.planProposed((event.data as { plan: Plan }).plan)
      }
      if (event.type === PlanVoted.type) {
        const problem = checkVoted(event)
        if (problem) return skip('plan vote', problem)
        return hive.planVoted(event.data as Parameters<typeof hive.planVoted>[0])
      }
      if (event.type === PlanApplied.type) {
        const problem = checkApplied(event)
        if (problem) return skip('plan applied', problem)
        return hive.planApplied(event.data as Parameters<typeof hive.planApplied>[0], timeOf(event))
      }
      if (event.type === PlanCanaryStarted.type) {
        const problem = checkCanary(event)
        if (problem) return skip('canary report', problem)
        return hive.planCanary(event.data as Parameters<typeof hive.planCanary>[0])
      }
      if (event.type === PlanTrialed.type) {
        const problem = checkTrialed(event)
        if (problem) return skip('trial report', problem)
        return hive.planTrialed(event.data as Parameters<typeof hive.planTrialed>[0])
      }
      if (event.type === PlanRevert.type) {
        const problem = checkRevert(event)
        if (problem) return skip('revert request', problem)
        return hive.planRevert(event.data as Parameters<typeof hive.planRevert>[0])
      }
      if (event.type === PlanReverted.type) {
        const problem = checkReverted(event)
        if (problem) return skip('revert report', problem)
        return hive.planReverted(event.data as Parameters<typeof hive.planReverted>[0], timeOf(event))
      }
      if (event.type === PlanVerified.type) {
        const problem = checkVerified(event)
        if (problem) return skip('forecast check', problem)
        return hive.forecastChecked(event.data as Parameters<typeof hive.forecastChecked>[0], timeOf(event))
      }
      const approved = event.type === PlanApproved.type
      if (!approved && event.type !== PlanRejected.type) return
      const problem = (approved ? checkApproved : checkRejected)(event)
      if (problem) return skip('plan verdict', problem)
      const { planId, reason } = event.data as { planId: string; reason?: string }
      hive.planDecided(planId, approved, timeOf(event), reason)
    })

    listen('HIVE_STORAGE', 'hive.sys.storage.snapshot.>', 'storage snapshot', (event) => {
      const problem = checkSnapshot(event)
      if (problem) return skip('storage snapshot', problem)
      hive.storageSnapshot((event as HiveEvent<Parameters<typeof hive.storageSnapshot>[0]>).data)
    })

    listen('HIVE_VITALS', BackupStateReported.type, 'backup state', (event) => {
      const problem = checkBackups(event)
      if (problem) return skip('backup state', problem)
      hive.backupState(event.data as BackupState)
    })

    const sweep = setInterval(() => hive.sweep(), 1_000)

    /**
     * A person's decision from the console, passed to the quorum on hive.sys.plan.human: the one topic
     * this stream may publish. Only the plan on screen, and only while it waits for a person.
     */
    const decide = (subject: 'plan' | 'storage', id: string, decision: 'approve' | 'reject', by = 'консоль') => {
      if (subject !== 'plan') return 'изменения хранилища в живом улье ещё не решаются из консоли'
      if (!hive.waitsForPerson(id)) return 'этот план сейчас не ждёт решения человека'
      const event = PlanHumanDecided.create({ planId: id, decision, by }, { source: `cell://_system/stream/${instance}`, subject: `plan:${id}` })
      publishEvent(nc, PlanHumanDecided, event).catch((error: Error) => log(`live source: the decision on ${id} did not reach the quorum (${error.message})`))
      return null
    }

    /** A person's backup request, passed to the keeper on hive.sys.backup.request (audited in HIVE_SYS). */
    const backup = (action: 'backup' | 'drill' | 'copy' | 'drop-copy', target: number | undefined, by: string) => {
      const event = BackupRequested.create({ action, by, ...(target === undefined ? {} : { target }) }, { source: `cell://_system/stream/${instance}`, subject: `backup:${action}` })
      publishEvent(nc, BackupRequested, event).catch((error: Error) => log(`live source: the backup request did not reach the keeper (${error.message})`))
      return null
    }

    return {
      snapshot: hive.snapshot,
      backup,
      scenario: () => null,
      watch: hive.watch,
      decide,
      stop: () => {
        stopped = true
        clearInterval(sweep)
        subscriptions.forEach((messages) => messages.stop())
        void nc.drain()
      },
    }
  }
}
