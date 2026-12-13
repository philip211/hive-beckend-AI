import { randomBytes } from 'node:crypto'
import {
  CellRegistered,
  CellVitalsReported,
  HomeostasisChanged,
  PlanApplied,
  PlanProposed,
  PlanRejected,
  PlanReverted,
  QUEEN_BEAT_MS,
  QueenHeartbeat,
  QuotaUsageReported,
  StorageSnapshotReported,
  parseDuration,
  type HiveConfig,
  type QuotaUsage,
  type CellManifest,
  type CellVitals,
  type HiveEvent,
  type Plan,
  type StorageSnapshot,
} from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { connectBus, follow, publishEvent, QUEEN_LEASE_STREAM, QUEEN_LEASE_TOPIC, STORAGE_STREAM, SYS_STREAM, VITALS_STREAM } from '@hive/cell-kit'
import { JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from '@nats-io/jetstream'
import type { NatsConnection } from '@nats-io/transport-node'
import { createElection, type Lease, type LeaseBus } from './election.ts'
import { createMind, type MindOutput } from './mind.ts'
import { createQuotaMind, type QuotaSettings } from './quotaMind.ts'
import { createStorageMind } from './storageMind.ts'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

/**
 * The queen on the live hive. She reads every registration and signal vector, and every 5 s:
 * - takes part in the election (only the leader speaks; reserves keep reading, so a takeover
 *   starts with the hive already in mind);
 * - as leader, beats (hive.sys.queen.heartbeat), moves the homeostasis ladder and proposes plans.
 * She executes nothing: plans go to hive.sys.plan.proposed for the quorum.
 *
 * NATS_URL (127.0.0.1:4222), NATS_USER / NATS_PASSWORD (hive-queen / hive-queen-dev locally).
 */

const instance = randomBytes(3).toString('hex')
const source = `cell://_system/queen/${instance}`
const log = (line: string) => console.log(`[queen] ${new Date().toISOString().slice(11, 19)} ${instance} ${line}`)

const checkRegistered = compileCheck(CellRegistered.schema, 'registration')
const checkVitals = compileCheck(CellVitalsReported.schema, 'vitals')
const checkProposed = compileCheck(PlanProposed.schema, 'plan')

/** The lease on NATS: a write that names the sequence it replaces, and a lookup of the latest message. */
const natsLeaseBus = (nc: NatsConnection): LeaseBus => {
  const js = jetstream(nc)
  const jsm = jetstreamManager(nc)
  return {
    claim: async (lease: Lease, expected: number) => {
      try {
        const ack = await js.publish(QUEEN_LEASE_TOPIC, JSON.stringify(lease), { expect: { lastSubjectSequence: expected } })
        return ack.seq
      } catch (error) {
        if (error instanceof JetStreamApiError && error.code === JetStreamApiCodes.StreamWrongLastSequence) return null
        throw error
      }
    },
    current: async () => {
      const message = await (await jsm).streams.getMessage(QUEEN_LEASE_STREAM, { last_by_subj: QUEEN_LEASE_TOPIC }).catch((error: unknown) => {
        if (error instanceof JetStreamApiError && error.code === JetStreamApiCodes.NoMessageFound) return null
        throw error
      })
      return message ? { seq: message.seq, lease: message.json<Lease>() } : null
    },
  }
}

const nc = await connectBus({
  servers: process.env.NATS_URL ?? '127.0.0.1:4222',
  name: `hive-queen-${instance}`,
  user: process.env.NATS_USER ?? 'hive-queen',
  pass: process.env.NATS_PASSWORD ?? 'hive-queen-dev',
})
log(`connected to NATS; source ${source}`)

const election = createElection({ bus: natsLeaseBus(nc), id: instance })
let leading = false
let lastLeader: string | null = null

const publish = async (output: MindOutput) => {
  if (output.kind === 'ladder') {
    const { kind: _, ...data } = output
    await publishEvent(nc, HomeostasisChanged, HomeostasisChanged.create(data, { source }))
    log(`ladder → ${output.app ? `${output.app} ${output.apps?.[output.app] ?? 0}, hive ` : ''}${output.step}: ${output.reason}`)
  } else {
    await publishEvent(nc, PlanProposed, PlanProposed.create({ plan: output.plan }, { source, subject: `plan:${output.plan.id}` }))
    log(`proposed plan ${output.plan.id}: ${output.plan.explanation}`)
  }
}

const mind = createMind()
const storageMind = createStorageMind()
const quotaMind = createQuotaMind()
const checkUsage = compileCheck(QuotaUsageReported.schema, 'quota usage')

/** regulation.hysteresis from hive.config.yaml, read with every report so a person's change counts at once. */
const CONFIG = process.env.HIVE_CONFIG ?? join(import.meta.dirname, '..', '..', '..', 'hive.config.yaml')
const FALLBACK: QuotaSettings = { maxChangePerPlan: 0.2, cooldownMs: 120_000 }
const quotaSettings = (): QuotaSettings => {
  try {
    const { hysteresis } = (parse(readFileSync(CONFIG, 'utf8')) as HiveConfig).regulation
    return { maxChangePerPlan: hysteresis.maxChangePerPlan, cooldownMs: parseDuration(hysteresis.cooldown) }
  } catch {
    return FALLBACK
  }
}
/** The storage rules' thresholds, read again for every snapshot: a person's edit counts at the next one. */
const storageSettings = () => {
  try {
    const storage = (parse(readFileSync(CONFIG, 'utf8')) as HiveConfig).regulation.storage
    return storage ? { slowMs: storage.slowReadMs, minRowsForIndex: storage.minRowsForIndex } : {}
  } catch {
    return {}
  }
}
const checkSnapshot = compileCheck(StorageSnapshotReported.schema, 'storage snapshot')
const skipped = (subject: string, problem: string) => log(`skipped a message on ${subject}: ${problem}`)
const subscriptions = [
  await follow(nc, SYS_STREAM, CellRegistered.type, (event) => {
    const problem = checkRegistered(event)
    if (problem) return log(`skipped a registration that breaks its contract: ${problem}`)
    mind.register((event as HiveEvent<{ manifest: CellManifest }>).data.manifest)
  }, skipped),
  await follow(nc, VITALS_STREAM, 'hive.sys.cell.vitals.>', (event) => {
    const problem = checkVitals(event)
    if (problem) return log(`skipped vitals that break their contract: ${problem}`)
    mind.vitals((event as HiveEvent<CellVitals>).data)
  }, skipped),
  // A proposed plan holds its cell, an earlier queen's included; a rejected or applied one frees it,
  // and the next plan rests on the hive as it is now. Replayed in order, so a settled plan stays settled.
  await follow(nc, SYS_STREAM, [PlanProposed.type, PlanRejected.type, PlanApplied.type, PlanReverted.type], (event, subject) => {
    if (subject === PlanProposed.type) {
      if (checkProposed(event)) return
      const { plan } = (event as HiveEvent<{ plan: Plan }>).data
      if (plan.kind === 'storage') return storageMind.proposed(plan)
      if (plan.kind === 'thresholds') return quotaMind.proposed(plan)
      return mind.proposed(plan)
    }
    const planId = (event as HiveEvent<{ planId?: unknown }>).data?.planId
    if (typeof planId !== 'string') return
    if (subject === PlanReverted.type) {
      if ((event as HiveEvent<{ reverted?: unknown }>).data.reverted === true) storageMind.reverted(planId, Date.parse((event as HiveEvent<unknown>).time))
      return
    }
    mind.settled(planId)
    storageMind.settled(planId, Date.parse((event as HiveEvent<unknown>).time))
    if (subject === PlanApplied.type && (event as HiveEvent<{ rolledBack?: unknown }>).data.rolledBack === false) storageMind.applied(planId)
    quotaMind.settled(planId, Date.parse((event as HiveEvent<unknown>).time))
  }, skipped),
  // What the fronts counted against each app's quota: an app pressed against it gets a plan to raise it.
  await follow(nc, VITALS_STREAM, 'hive.sys.quota.usage.>', (event) => {
    const problem = checkUsage(event)
    if (problem) return log(`skipped a quota report that breaks its contract: ${problem}`)
    mind.usage((event as HiveEvent<QuotaUsage>).data)
    const plan = quotaMind.usage((event as HiveEvent<QuotaUsage>).data, quotaSettings(), Date.now(), leading)
    if (plan) void publish({ kind: 'plan', plan }).catch((error: Error) => log(`proposing ${plan.id} failed: ${error.message}`))
  }, skipped),
  // The collector's snapshots: an index the storage rules find becomes a plan (ADR-0009).
  await follow(nc, STORAGE_STREAM, 'hive.sys.storage.snapshot.>', (event) => {
    const problem = checkSnapshot(event)
    if (problem) return log(`skipped a storage snapshot that breaks its contract: ${problem}`)
    const plans = storageMind.snapshot((event as HiveEvent<StorageSnapshot>).data, Date.now(), leading, storageSettings())
    for (const plan of plans) void publish({ kind: 'plan', plan }).catch((error: Error) => log(`proposing ${plan.id} failed: ${error.message}`))
  }, skipped),
]

const round = async () => {
  const standing = await election.step()
  if (standing.role === 'leader' && !leading) log(`leading, term ${standing.term}`)
  if (standing.role === 'reserve' && (leading || standing.leader !== lastLeader)) log(`reserve; leader ${standing.leader ?? 'none yet'}, term ${standing.term ?? '—'}`)
  const tookOver = standing.role === 'leader' && !leading
  leading = standing.role === 'leader'
  lastLeader = standing.leader
  // Reserves think along without speaking, so a takeover does not repeat the leader's plans.
  const outputs = mind.tick()
  if (!leading || standing.term === null) return
  await publishEvent(nc, QueenHeartbeat, QueenHeartbeat.create({ leader: instance, term: standing.term }, { source }))
  // A new leader states the ladder as she found it, so readers never keep a step nobody holds.
  if (tookOver && !outputs.some((output) => output.kind === 'ladder')) {
    await publish({ kind: 'ladder', step: mind.step(), apps: mind.steps(), reason: `новая матка ${instance} приняла улей` })
  }
  for (const output of outputs) await publish(output)
}

// One round at a time: a slow bus delays the next beat instead of running two elections at once.
let busy = false
const beat = () => {
  if (busy) return
  busy = true
  round()
    .catch((error: Error) => log(`round failed: ${error.message}`))
    .finally(() => {
      busy = false
    })
}
const timer = setInterval(beat, QUEEN_BEAT_MS)
beat()

const stop = async () => {
  clearInterval(timer)
  election.resign()
  subscriptions.forEach((subscription) => subscription.stop())
  await nc.drain()
  log('stopped; a reserve takes over within 15 s')
  process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
