import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import {
  CellRegistered,
  CellVitalsReported,
  HiveConfig,
  Plan,
  PlanApplied,
  PlanApproved,
  PlanCanary,
  PlanCanaryStarted,
  PlanHumanDecided,
  PlanProposed,
  PlanRejected,
  PlanRevert,
  PlanTrialed,
  PlanVerified,
  PlanVoted,
  StorageSnapshotReported,
  QuotaUsageReported,
  type QuotaUsage,
  type CellManifest,
  type CellVitals,
  type HiveEvent,
  type IndexTrial,
  type PlannerEstimate,
  type StorageSnapshot,
} from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { connectBus, follow, publishEvent, STORAGE_STREAM, SYS_STREAM, VITALS_STREAM } from '@hive/cell-kit'
import { liveRuleOf } from '@hive/storage'
import { checksFor, createQuorum, TRACK_RECORD, type Autonomy, type QuotaConfig, type Vote } from './quorum.ts'

/**
 * The quorum on the live hive. It reads the cells itself (registrations and signal vectors) and
 * every plan the queen proposes, runs the plan's checks in order and publishes each vote
 * (hive.sys.plan.voted), then the verdict (hive.sys.plan.approved or rejected). It applies nothing:
 * the orchestrator acts on an approval.
 *
 * On start it replays the plan history first, so a plan already decided is not voted on again; a
 * plan still undecided (the quorum stopped mid-vote) is voted on from the beginning.
 *
 * A canary (classes B and C) is asked of the orchestrator (hive.sys.plan.canary); once it reports the
 * canary running, the quorum watches it for a window and votes on what it measured. A class C plan
 * then waits for a person (hive.sys.plan.human, sent by hive.stream from the console) until it expires.
 * Every applied plan's forecast is measured when it is due (hive.sys.plan.verified): that record is
 * how the queen earns autonomy (hive.config.yaml, queen.autonomy).
 *
 * A storage plan (an index, protocol 1.9) is checked against the collector's snapshots; its canary is
 * a trial the orchestrator runs on a masked copy of the table (hive.sys.plan.trialed). An index whose
 * forecast did not come true and that the reads do not take, or that did not make them even twice as
 * fast, is undone: the quorum asks the orchestrator for the plan's rollback (hive.sys.plan.revert).
 *
 * NATS_URL (127.0.0.1:4222), NATS_USER / NATS_PASSWORD (hive-quorum / hive-quorum-dev locally),
 * HIVE_CONFIG (hive.config.yaml at the repository root), HIVE_CANARY_WINDOW_MS (60000).
 */

const instance = randomBytes(3).toString('hex')
const source = `cell://_system/quorum/${instance}`
const log = (line: string) => console.log(`[quorum] ${new Date().toISOString().slice(11, 19)} ${line}`)

/** How long the reviewer waits for a reading taken after the plan was written: three reports. */
const REVIEW_WAIT_MS = 15_000
/** A storage plan waits for the collector instead, which reads once a minute: two readings and a little. */
const STORAGE_REVIEW_WAIT_MS = 150_000
/** Copying a big table and building the index on it takes a while. */
const TRIAL_WAIT_MS = 5 * 60_000
/** The canary: the share of requests a new instance gets, how long it is watched, how long it may take to start. */
const CANARY_SHARE = 0.2
const CANARY_WINDOW_MS = Number(process.env.HIVE_CANARY_WINDOW_MS ?? 60_000)
const CANARY_START_WAIT_MS = 150_000
/** A forecast measured this late says nothing about the plan any more. */
const VERIFY_LATE_MS = 10 * 60_000
const STREAM_SOURCE = 'cell://_system/stream/'
const ORCHESTRATOR_SOURCE = 'cell://_system/orchestrator/'

/** Earned autonomy from hive.config.yaml; a hive without a readable config trusts nothing it has not checked. */
const CONFIG_PATH = process.env.HIVE_CONFIG ?? join(import.meta.dirname, '..', '..', '..', 'hive.config.yaml')
const readAutonomy = (): Autonomy => {
  const path = CONFIG_PATH
  const fallback: Autonomy = { startAt: 'B', minAccuracy: 0.8 }
  try {
    const config = parse(readFileSync(path, 'utf8')) as HiveConfig
    const problem = compileCheck(HiveConfig, 'config')(config)
    if (problem) {
      log(`hive.config.yaml is not valid (${problem}); autonomy starts at ${fallback.startAt}`)
      return fallback
    }
    return config.queen.autonomy
  } catch (error) {
    log(`could not read ${path} (${(error as Error).message}); autonomy starts at ${fallback.startAt}`)
    return fallback
  }
}

const checkRegistered = compileCheck(CellRegistered.schema, 'registration')
const checkVitals = compileCheck(CellVitalsReported.schema, 'vitals')
const checkProposed = compileCheck(PlanProposed.schema, 'plan')
const checkApplied = compileCheck(PlanApplied.schema, 'plan applied')
const checkCanaryStarted = compileCheck(PlanCanaryStarted.schema, 'canary report')
const checkHuman = compileCheck(PlanHumanDecided.schema, 'human decision')
const checkVerified = compileCheck(PlanVerified.schema, 'forecast check')
const checkTrialed = compileCheck(PlanTrialed.schema, 'trial report')
const checkSnapshot = compileCheck(StorageSnapshotReported.schema, 'storage snapshot')
const checkUsage = compileCheck(QuotaUsageReported.schema, 'quota usage')

const nc = await connectBus({
  servers: process.env.NATS_URL ?? '127.0.0.1:4222',
  name: `hive-quorum-${instance}`,
  user: process.env.NATS_USER ?? 'hive-quorum',
  pass: process.env.NATS_PASSWORD ?? 'hive-quorum-dev',
})
log(`connected to NATS; source ${source}`)

const autonomy = readAutonomy()
/** For quota plans: the step hive.config.yaml allows and the quota as it stands in the file, read at every vote. */
const quotaConfig = (): QuotaConfig | null => {
  try {
    const config = parse(readFileSync(CONFIG_PATH, 'utf8')) as HiveConfig
    return {
      maxChangePerPlan: config.regulation.hysteresis.maxChangePerPlan,
      quotaOf: (app, field) => {
        const value = config.apps?.[app]?.quotas?.[field]
        return typeof value === 'number' ? value : null
      },
    }
  } catch {
    return null
  }
}
// one report period and a little: every instance has spoken once
const quorum = createQuorum(autonomy, { warmupMs: 7_000, quotaConfig })
log(`autonomy: plans start at class ${autonomy.startAt} until ${TRACK_RECORD} forecasts are checked; then ${Math.round(autonomy.minAccuracy * 100)}% must come true`)
/** Every plan seen, by id, for the forecast check after it is applied. */
const plans = new Map<string, Plan>()
/** Plans waiting for a verdict, by id; a decided plan leaves. */
const waiting = new Map<string, Plan>()
const decided = new Set<string>()
const voting = new Set<string>()
const verified = new Set<string>()
const verifying = new Set<string>()
const canaries = new Map<string, { started: boolean; instance?: string; reason: string; at: number }>()
const people = new Map<string, { decision: 'approve' | 'reject'; by: string }>()
const trials = new Map<string, { ran: boolean; reason: string; measured?: IndexTrial; planner?: PlannerEstimate }>()
const timeOf = (event: HiveEvent<unknown>) => Date.parse(event.time)
const skipped = (subject: string, problem: string) => log(`skipped a message on ${subject}: ${problem}`)

const subscriptions = [
  await follow(nc, SYS_STREAM, CellRegistered.type, (event) => {
    const problem = checkRegistered(event)
    if (problem) return log(`skipped a registration that breaks its contract: ${problem}`)
    quorum.register((event as HiveEvent<{ manifest: CellManifest }>).data.manifest)
  }, skipped),
  await follow(nc, VITALS_STREAM, 'hive.sys.cell.vitals.>', (event) => {
    if (checkVitals(event)) return
    quorum.vitals((event as HiveEvent<CellVitals>).data)
  }, skipped),
  await follow(nc, VITALS_STREAM, 'hive.sys.quota.usage.>', (event) => {
    if (checkUsage(event)) return
    quorum.usage((event as HiveEvent<QuotaUsage>).data)
  }, skipped),
  await follow(nc, STORAGE_STREAM, 'hive.sys.storage.snapshot.>', (event) => {
    if (checkSnapshot(event)) return
    quorum.snapshot((event as HiveEvent<StorageSnapshot>).data)
  }, skipped),
  await follow(nc, SYS_STREAM, [PlanProposed.type, PlanApproved.type, PlanRejected.type, PlanApplied.type, PlanCanaryStarted.type, PlanTrialed.type, PlanHumanDecided.type, PlanVerified.type], (event, subject) => {
    const hiveEvent = event as HiveEvent<Record<string, unknown>>
    if (subject === PlanProposed.type) {
      const problem = checkProposed(event)
      if (problem) return log(`skipped a plan that breaks its contract: ${problem}`)
      const { plan } = (event as HiveEvent<{ plan: Plan }>).data
      plans.set(plan.id, plan)
      // an expired plan from the history is nobody's business any more: no vote, no verdict
      if (!decided.has(plan.id) && Date.parse(plan.expiresAt) > Date.now()) waiting.set(plan.id, plan)
      return
    }
    if (subject === PlanApplied.type) {
      if (checkApplied(event)) return
      const { planId, rolledBack } = (event as HiveEvent<{ planId: string; rolledBack: boolean }>).data
      if (!rolledBack) scheduleVerification(planId, timeOf(hiveEvent))
      return
    }
    if (subject === PlanCanaryStarted.type) {
      const problem = checkCanaryStarted(event)
      if (problem) return log(`skipped a canary report that breaks its contract: ${problem}`)
      if (!hiveEvent.source.startsWith(ORCHESTRATOR_SOURCE)) return log(`skipped a canary report from ${hiveEvent.source}`)
      const report = (event as HiveEvent<{ planId: string; started: boolean; instance?: string; reason: string }>).data
      canaries.set(report.planId, { ...report, at: timeOf(hiveEvent) })
      return
    }
    if (subject === PlanTrialed.type) {
      const problem = checkTrialed(event)
      if (problem) return log(`skipped a trial report that breaks its contract: ${problem}`)
      if (!hiveEvent.source.startsWith(ORCHESTRATOR_SOURCE)) return log(`skipped a trial report from ${hiveEvent.source}`)
      const { planId, ...report } = (event as HiveEvent<{ planId: string; ran: boolean; reason: string; measured?: IndexTrial; planner?: PlannerEstimate }>).data
      trials.set(planId, report)
      return
    }
    if (subject === PlanHumanDecided.type) {
      const problem = checkHuman(event)
      if (problem) return log(`skipped a human decision that breaks its contract: ${problem}`)
      // NATS lets only hive.stream publish it; the source is checked as well
      if (!hiveEvent.source.startsWith(STREAM_SOURCE)) return log(`skipped a human decision from ${hiveEvent.source}`)
      const { planId, decision, by } = (event as HiveEvent<{ planId: string; decision: 'approve' | 'reject'; by: string }>).data
      people.set(planId, { decision, by })
      return
    }
    if (subject === PlanVerified.type) {
      if (checkVerified(event)) return
      const { planId, cameTrue } = (event as HiveEvent<{ planId: string; cameTrue: boolean }>).data
      verified.add(planId)
      quorum.verified(planId, cameTrue)
      return
    }
    const planId = (event as HiveEvent<{ planId?: unknown }>).data?.planId
    if (typeof planId !== 'string') return
    decided.add(planId)
    waiting.delete(planId)
  }, skipped),
]

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const about = (planId: string) => ({ source, subject: `plan:${planId}` })

/** Measures an applied plan's forecast once it is due, unless that was done before or it is too late to mean anything. */
function scheduleVerification(planId: string, appliedAt: number) {
  const plan = plans.get(planId)
  const metric = !plan
    ? 'load'
    : liveRuleOf(plan) === 'cache'
      ? 'route_db_reads_per_s'
      : plan.kind === 'storage'
        ? 'statement_mean_ms'
        : plan.kind === 'thresholds'
          ? 'refused_share'
          : plan.expected.some((entry) => entry.metric === 'shed_per_s')
            ? 'shed_per_s'
            : 'load'
  const expected = plan?.expected.find((entry) => entry.metric === metric)
  if (!plan || !expected || verified.has(planId) || verifying.has(planId)) return
  const due = appliedAt + expected.withinMin * 60_000
  if (Date.now() > due + VERIFY_LATE_MS) return
  verifying.add(planId)
  setTimeout(async () => {
    try {
      if (verified.has(planId)) return
      const result = quorum.verify(plan, Date.now(), appliedAt)
      if (!result) return log(`forecast of ${planId}: no reading of the cell to check it against`)
      if ('unverifiable' in result) return log(`forecast of ${planId} not counted: ${result.unverifiable}`)
      const { revert, ...verdict } = result
      await publishEvent(nc, PlanVerified, PlanVerified.create({ planId, ...verdict }, about(planId)))
      log(`forecast of ${planId}: ${result.reason}`)
      if (!revert) return
      // the verdict on the forecast is the queen's record; undoing the change is the orchestrator's work
      await publishEvent(nc, PlanRevert, PlanRevert.create({ planId, reason: revert }, about(planId)))
      log(`asked the orchestrator to revert ${planId}: ${revert}`)
    } catch (error) {
      log(`checking the forecast of ${planId} failed: ${(error as Error).message}`)
    } finally {
      verifying.delete(planId)
    }
  }, Math.max(0, due - Date.now())).unref()
}

/**
 * The canary: ask the orchestrator, wait for it to report the canary running, watch it for the
 * window, then judge what was measured. A canary that never starts fails the check.
 */
const canaryVote = async (plan: Plan): Promise<Vote> => {
  canaries.delete(plan.id)
  await publishEvent(nc, PlanCanary, PlanCanary.create({ planId: plan.id, share: CANARY_SHARE, windowMs: CANARY_WINDOW_MS }, about(plan.id)))
  log(`canary of ${plan.id} asked of the orchestrator`)
  const deadline = Date.now() + CANARY_START_WAIT_MS
  while (!canaries.has(plan.id) && Date.now() < deadline) await wait(1_000)
  const report = canaries.get(plan.id)
  if (!report) return { check: 'canary', passed: false, reason: `оркестратор не запустил канарейку за ${CANARY_START_WAIT_MS / 1000} с` }
  if (!report.started || !report.instance) return { check: 'canary', passed: false, reason: `канарейка не запустилась: ${report.reason}` }
  log(`canary of ${plan.id} on ${report.instance}: ${report.reason}; watching ${CANARY_WINDOW_MS / 1000} s`)
  await wait(Math.max(0, report.at + CANARY_WINDOW_MS - Date.now()))
  return quorum.judgeCanary(plan, { instance: report.instance, startedAt: report.at }, Date.now())
}

/** The canary of an index: the orchestrator tries it on a masked copy of the table and reports what it measured. */
const trialVote = async (plan: Plan): Promise<Vote> => {
  trials.delete(plan.id)
  await publishEvent(nc, PlanCanary, PlanCanary.create({ planId: plan.id, share: CANARY_SHARE, windowMs: CANARY_WINDOW_MS }, about(plan.id)))
  log(`trial of ${plan.id} on a masked copy asked of the orchestrator`)
  const deadline = Date.now() + TRIAL_WAIT_MS
  while (!trials.has(plan.id) && Date.now() < deadline) await wait(1_000)
  const report = trials.get(plan.id)
  if (!report) return { check: 'canary', passed: false, reason: `оркестратор не прислал замер на копии за ${TRIAL_WAIT_MS / 60_000} мин` }
  return quorum.judgeTrial(plan, report)
}

/** A person decides in the console; the plan waits until it expires. */
const humanVote = async (plan: Plan): Promise<Vote> => {
  log(`${plan.id} waits for a person in the console until ${plan.expiresAt}`)
  while (!people.has(plan.id) && Date.parse(plan.expiresAt) > Date.now()) await wait(1_000)
  const person = people.get(plan.id)
  if (!person) return { check: 'human', passed: false, reason: 'план истёк, не дождавшись решения человека' }
  return person.decision === 'approve'
    ? { check: 'human', passed: true, reason: `одобрил человек (${person.by})` }
    : { check: 'human', passed: false, reason: `отклонил человек (${person.by})` }
}

const readingVote = async (check: Vote['check'], plan: Plan): Promise<Vote> => {
  // Voted on again after a restart, a plan that adds an instance may already have its canary running:
  // that instance is the plan's own, not the hive it was written for. A quota plan's trial may be on:
  // then hive.config.yaml and the fronts already hold its new value.
  const [op] = plan.ops
  const report = canaries.get(plan.id)
  const apart = plan.kind === 'capacity' && report?.started && op && Number(op.params.to) > Number(op.params.from) ? report.instance : undefined
  const trialSince = plan.kind === 'thresholds' && report?.started ? report.at : undefined
  let vote = quorum.vote(check, plan, Date.now(), apart, trialSince)
  const deadline = Date.now() + (plan.kind === 'storage' ? STORAGE_REVIEW_WAIT_MS : REVIEW_WAIT_MS)
  while (vote === null && Date.now() < deadline) {
    await wait(1_000)
    vote = quorum.vote(check, plan, Date.now(), apart, trialSince)
  }
  const nothing = plan.kind === 'storage' ? 'нет свежего снимка хранилища' : plan.kind === 'thresholds' ? 'нет свежего отчёта фронтов о квоте' : 'нет свежего замера соты'
  return vote ?? { check, passed: false, reason: `${nothing}: проверять план не на чем` }
}

/** Runs a plan's checks in order and publishes every vote, then the verdict. */
const decide = async (plan: Plan) => {
  log(`voting on ${plan.id}: ${plan.explanation}`)
  const { risk } = quorum.classOf(plan)
  const checks = checksFor(risk)
  for (const check of checks) {
    const vote = check === 'canary' ? await (liveRuleOf(plan) === 'index' ? trialVote(plan) : canaryVote(plan)) : check === 'human' ? await humanVote(plan) : await readingVote(check, plan)
    await publishEvent(nc, PlanVoted, PlanVoted.create({ planId: plan.id, ...vote, ...(check === 'policy' ? { checks } : {}) }, about(plan.id)))
    log(`${check}: ${vote.passed ? 'да' : 'нет'}, ${vote.reason}`)
    if (!vote.passed) {
      await publishEvent(nc, PlanRejected, PlanRejected.create({ planId: plan.id, failedCheck: check, reason: vote.reason }, about(plan.id)))
      log(`rejected ${plan.id} at ${check}`)
      return
    }
  }
  await publishEvent(nc, PlanApproved, PlanApproved.create({ planId: plan.id, risk, checks }, about(plan.id)))
  log(`approved ${plan.id}: ${checks.length} of ${checks.length} checks passed`)
}

// Votes start only once the history is read, so the quorum knows which plans are already decided.
await Promise.all(subscriptions.map((subscription) => subscription.caughtUp))
const { checked, cameTrue } = quorum.trackRecord()
log(`caught up; ${waiting.size} plan(s) waiting for a verdict; the queen's forecasts: ${cameTrue} of ${checked} came true`)

const sweep = () => {
  for (const plan of waiting.values()) {
    if (voting.has(plan.id)) continue
    voting.add(plan.id)
    decide(plan)
      .catch((error: Error) => log(`voting on ${plan.id} failed: ${error.message}; it will be voted on again`))
      .finally(() => voting.delete(plan.id))
  }
}
const timer = setInterval(sweep, 1_000)
sweep()

const stop = async () => {
  clearInterval(timer)
  subscriptions.forEach((subscription) => subscription.stop())
  await nc.drain()
  log('stopped')
  process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
