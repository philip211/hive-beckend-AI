import { cellName, planRisk, quotaChangeOf, SHED_PRESSED_PER_S, shedRate, quotaStep, vitalsLoad, vitalsRate, type CellManifest, type CellVitals, type IndexTrial, type Plan, type PlannerEstimate, type QUORUM_CHECKS, type QuotaChange, type QuotaUsage, type RiskClass, type StorageSnapshot, type TunableQuota } from '@hive/contracts'
import { cacheChangeOf, createSnapshotHistory, filterRate, indexChangeOf, indexKeyLabel, indexStartsWith, liveRuleOf, routeRate, type CacheChange, type IndexChange } from '@hive/storage'

/**
 * The quorum's checks, as pure decisions over what it has read itself: the cells' manifests and
 * their signal vectors. It shares nothing with the queen but the bus, so a mistake in her reading is
 * not repeated here. Each check answers on its own; the process runs them in order and the first
 * that fails rejects the plan.
 *
 * - policy: the plan is one the live hive may apply at all: not expired, operations from the
 *   catalogue that the orchestrator can carry out, inside the manifest's bounds, with an exact rollback.
 * - dry-run: played against the hive as it is now: the plan still describes the current number of
 *   instances, and the forecast after the change does not push the cell over its threshold.
 * - reviewer: a second opinion on a reading taken after the plan was written: the load the plan
 *   rests on is still there. It waits for that reading rather than trusting the queen's.
 * - canary (classes B and C): the orchestrator tries the change on part of the hive and the quorum
 *   compares what the canary measured with the rest (judgeCanary); the process runs the wait.
 * - human (class C): a person decides in the console; the process waits for the decision.
 *
 * A storage plan (kind storage, protocol 1.9: only add-index) is checked against the collector's
 * snapshots instead of signal vectors: policy reads the change, dry-run the newest snapshot (the table
 * is there, the index is not), reviewer a snapshot taken after the plan (the slow read still runs and
 * still reads the whole table). Its canary is a trial on a masked copy (judgeTrial), asked of the planner
 * first, and its forecast is the read's mean time in the snapshots after the index was built. An index
 * that did not keep its promise and is not worth its writes is undone (verifyStorage's `revert`).
 *
 * A plan's class is earned autonomy (hive.config.yaml, queen.autonomy): until the quorum has checked
 * enough of the queen's forecasts, every plan is at least startAt; after that a plan keeps its own
 * class while her forecasts come true often enough, and is one class stricter when they do not.
 */

export type QuorumCheck = (typeof QUORUM_CHECKS)[number]
export type Vote = { check: QuorumCheck; passed: boolean; reason: string }

/** A vector older than this is a silent instance: three missed reports. */
const STALE_AFTER_MS = 15_000

const percent = (share: number) => `${Math.round(share * 100)}%`

/** The checks a class needs, in order. */
export const checksFor = (risk: RiskClass): QuorumCheck[] => ['policy', 'dry-run', 'reviewer', ...(risk === 'A' ? [] : (['canary'] as const)), ...(risk === 'C' ? (['human'] as const) : [])]

export type Autonomy = { startAt: RiskClass; minAccuracy: number }

/** Forecasts checked before the queen's own record counts, and how many recent ones it is made of. */
export const TRACK_RECORD = 5
const RECENT = 20

const ORDER: Record<RiskClass, number> = { A: 0, B: 1, C: 2 }
const stricter = (a: RiskClass, b: RiskClass) => (ORDER[a] >= ORDER[b] ? a : b)

/**
 * A forecast came true when the metric ended near where the plan said: within half the change it
 * promised, and never closer than 0.1, since a load reading moves that much on its own.
 */
export const forecastCameTrue = (expected: { from: number; to: number }, actual: number) =>
  Math.abs(actual - expected.to) <= Math.max(0.1, Math.abs(expected.from - expected.to) / 2)

/** The queen's record: which of her forecasts came true, the newest last. */
export const createTrust = ({ startAt, minAccuracy }: Autonomy) => {
  const results = new Map<string, boolean>()
  const recent = () => [...results.values()].slice(-RECENT)
  return {
    record: (planId: string, cameTrue: boolean) => {
      results.delete(planId)
      results.set(planId, cameTrue)
    },
    summary: () => ({ checked: results.size, cameTrue: [...results.values()].filter(Boolean).length }),
    /** The class the quorum gives a plan, and why when that is not the plan's own. */
    classOf: (plan: Pick<Plan, 'risk' | 'ops'>): { risk: RiskClass; why?: string } => {
      const own = planRisk(plan)
      if (results.size < TRACK_RECORD) {
        const risk = stricter(own, startAt)
        const came = [...results.values()].filter(Boolean).length
        return risk === own ? { risk } : { risk, why: `доверие к матке ещё зарабатывается: проверено прогнозов ${results.size} из ${TRACK_RECORD}, сбылось ${came}` }
      }
      const last = recent()
      const accuracy = last.filter(Boolean).length / last.length
      if (accuracy >= minAccuracy) return { risk: own }
      const risk: RiskClass = own === 'A' ? 'B' : 'C'
      return { risk, why: `прогнозы матки сбываются в ${percent(accuracy)} случаев при пороге ${percent(minAccuracy)}: план строже на класс` }
    },
  }
}

/** What the orchestrator reported about a running canary, and when it started. */
export type CanaryRun = { instance: string; startedAt: number }

/** The one change a capacity plan makes, if it is well formed. */
const scaling = (plan: Plan) => {
  const [op] = plan.ops
  if (!op || op.op !== 'scale-instances') return null
  const { from, to } = op.params
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null
  return { cellId: op.target, from: from as number, to: to as number }
}

/** Fewer failed operations than this in a window is too little to call an error rate a breach. */
const MIN_FAILED_OPERATIONS = 3

/**
 * The cell's SLO (manifest slo) against what was measured during a change and before it: a breach is
 * a cell that was inside its SLO and is outside it now, by p95 or by errors. A cell already outside it
 * before the change is the reason for plans, not a verdict on this one; comparing with neighbours alone
 * would pass a canary that is as slow as a slow cell.
 */
export const sloBreach = (manifest: Pick<CellManifest, 'slo'>, during: CellVitals[], before: CellVitals[], who: string): string | null => {
  if (!during.length) return null
  const p95 = average(during.map((vitals) => vitals.latencyMs.p95))
  const p95Before = before.length ? average(before.map((vitals) => vitals.latencyMs.p95)) : 0
  if (p95 > manifest.slo.p95Ms && p95Before <= manifest.slo.p95Ms) {
    return `${who} вышла за SLO: p95 ${Math.round(p95)} мс при обещанных ${manifest.slo.p95Ms} мс${before.length ? `, до пробы ${Math.round(p95Before)} мс` : ''}`
  }
  const errors = average(during.map((vitals) => vitals.errorRate))
  const errorsBefore = before.length ? average(before.map((vitals) => vitals.errorRate)) : 0
  const failed = during.reduce((sum, vitals) => sum + vitals.errorRate * (vitals.operations ?? 0), 0)
  if (errors > manifest.slo.errorRate && errorsBefore <= manifest.slo.errorRate && failed >= MIN_FAILED_OPERATIONS) {
    return `${who} вышла за SLO: ошибок ${(errors * 100).toFixed(2)}% при обещанных ${(manifest.slo.errorRate * 100).toFixed(2)}%`
  }
  return null
}

/** What the quorum reads from hive.config.yaml for a quota plan: the step allowed and the quota as the file has it now. */
export type QuotaConfig = { maxChangePerPlan: number; quotaOf: (app: string, field: TunableQuota) => number | null }

/** A quota report counts as pressure at this share of the quota used, or with this share refused. */
const QUOTA_PRESSED_SHARE = 0.9
const QUOTA_REFUSED_SHARE = 0.01

/** Below this many operations per second a cell's demand is noise: a forecast is checked whatever it is. */
const MEANINGFUL_RATE = 1

/** How long the quorum keeps every vector it hears: a canary window and the minute before it. */
const KEEP_SAMPLES_MS = 5 * 60_000
/** What a front turned away is read over the last minute: one 5 s report says little. */
const SHED_WINDOW_MS = 60_000
/** The reviewer judges a fresh report of refusals with the reports of this long before the plan: they come in bursts. */
const SHED_RECENT_MS = 12_000

/** A trial on the copy must make the read at least this many times faster... */
export const TRIAL_MIN_SPEEDUP = 3
/** ...and may make a batch of inserts into the table (with its own indexes) at most twice as slow. */
export const TRIAL_MAX_WRITE_OVERHEAD = 1
/**
 * An applied index whose forecast did not come true is undone when the reads do not take it (they
 * still read the whole table) or it did not make them even this many times faster than before: then
 * it costs every write and its disk for nothing. One that helped, only less than promised, stays.
 */
export const REVERT_BELOW_SPEEDUP = 2
/**
 * Fewer reads than this after the build say nothing about an index: no forecast is counted and nothing
 * is undone. (The first live rollback came from one read: a query someone ran by hand.)
 */
export const MIN_VERIFY_READS = 20

export type Verification = { metric: string; expected: number; actual: number; cameTrue: boolean; reason: string; revert?: string }

const clock = (at: number) => new Date(at).toISOString().slice(11, 16)
const ms = (value: number) => (value >= 10 ? `${Math.round(value)} мс` : `${Number(value.toFixed(1))} мс`)
const bytes = (value: number) => (value >= 1024 * 1024 ? `${(value / 1024 / 1024).toFixed(1)} МБ` : `${Math.max(1, Math.round(value / 1024))} КБ`)

const average = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0)

/**
 * warmupMs: after a start the bus hands over only the last vector of each cell, one instance's, so
 * counting instances waits until every instance has had time to report once.
 */
export const createQuorum = (autonomy: Autonomy = { startAt: 'A', minAccuracy: 0 }, { warmupMs = 0, quotaConfig = (): QuotaConfig | null => null } = {}) => {
  /** The fronts' reports on each app's quota (hive.sys.quota.usage), kept as long as the vitals. */
  const usages: { usage: QuotaUsage; at: number }[] = []
  let listeningSince: number | null = null
  const manifests = new Map<string, CellManifest>()
  const latest = new Map<string, { vitals: CellVitals; at: number }>()
  const samples: { vitals: CellVitals; at: number }[] = []
  const trust = createTrust(autonomy)
  const storage = createSnapshotHistory()

  /** The instances of a cell that serve now: fresh, and neither draining nor stopped; `apart` is left out. */
  const serving = (cellId: string, now: number, apart?: string) =>
    [...latest.values()]
      .filter(({ vitals, at }) => vitals.cellId === cellId && vitals.instance !== apart && now - at <= STALE_AFTER_MS && vitals.state !== 'draining' && vitals.state !== 'stopped')
      .map(({ vitals }) => vitals)
  const warm = (now: number) => listeningSince !== null && now - listeningSince >= warmupMs

  const loadOf = (instances: CellVitals[]) => instances.reduce((sum, vitals) => sum + vitalsLoad(vitals), 0) / instances.length

  /** Vectors of one cell heard in [from, to), optionally only one instance's or all but one's. */
  const heard = (cellId: string, from: number, to: number, only?: (instance: string) => boolean) =>
    samples.filter(({ vitals, at }) => vitals.cellId === cellId && at >= from && at < to && (!only || only(vitals.instance))).map(({ vitals }) => vitals)

  /**
   * The canary, once its window is over. Adding an instance: the new one must answer as well as the
   * others (errors, p95, no denied actions). Removing one: the others must hold the load without it.
   */
  const judgeCanary = (plan: Plan, run: CanaryRun, now: number): Vote => {
    if (plan.kind === 'thresholds') return judgeQuotaTrial(plan, run, now)
    if (liveRuleOf(plan) === 'cache') return judgeCacheTrial(plan, run, now)
    const change = scaling(plan)!
    const manifest = manifests.get(change.cellId)!
    const name = cellName(manifest)
    const fail = (reason: string): Vote => ({ check: 'canary', passed: false, reason })
    const pass = (reason: string): Vote => ({ check: 'canary', passed: true, reason })
    const others = heard(change.cellId, run.startedAt, now, (instance) => instance !== run.instance)
    const errors = (list: CellVitals[]) => average(list.map((vitals) => vitals.errorRate))
    if (change.to > change.from) {
      const canary = heard(change.cellId, run.startedAt, now, (instance) => instance === run.instance)
      if (canary.length < 2) return fail(`канарейка ${name}#${run.instance} почти не сообщала о себе: замеров ${canary.length}, судить не по чему`)
      const last = canary.at(-1)!
      if (last.state === 'quarantine' || last.state === 'stopped' || last.state === 'draining') return fail(`канарейка ${name}#${run.instance} в состоянии ${last.state}`)
      const denied = Math.max(...canary.map((vitals) => vitals.deniedActions))
      if (denied > 0) return fail(`канарейка ${name}#${run.instance} пыталась выйти за манифест: ${denied} отказов`)
      const operations = canary.reduce((sum, vitals) => sum + (vitals.operations ?? 0), 0)
      const canaryErrors = errors(canary)
      const othersErrors = errors(others)
      if (canaryErrors > Math.max(0.02, othersErrors * 2 + 0.01)) return fail(`у канарейки ${name}#${run.instance} ошибок ${percent(canaryErrors)}, у остальных ${percent(othersErrors)}`)
      const p95 = average(canary.map((vitals) => vitals.latencyMs.p95))
      const othersP95 = average(others.map((vitals) => vitals.latencyMs.p95))
      if (operations > 0 && others.length > 0 && p95 > Math.max(othersP95 * 2, othersP95 + 100)) {
        return fail(`канарейка ${name}#${run.instance} отвечает медленнее: p95 ${Math.round(p95)} мс против ${Math.round(othersP95)} мс у остальных`)
      }
      // against the cell's SLO too: a canary as slow as slow neighbours still breaks the promise if they keep it
      const breach = operations > 0 ? sloBreach(manifest, canary, others, `канарейка ${name}#${run.instance}`) : null
      if (breach) return fail(breach)
      return pass(`канарейка ${name}#${run.instance}: ${operations} операций за окно, ошибок ${percent(canaryErrors)}, p95 ${Math.round(p95)} мс${others.length ? ` против ${Math.round(othersP95)} мс у остальных` : ''}`)
    }
    if (others.length === 0) return fail(`без ${name}#${run.instance} остальные экземпляры не сообщали о себе: судить не по чему`)
    const load = average(others.map(vitalsLoad))
    if (load >= manifest.threshold.max) return fail(`без ${name}#${run.instance} нагрузка остальных ${percent(load)}: это выше порога ${percent(manifest.threshold.max)}`)
    const window = now - run.startedAt
    const before = errors(heard(change.cellId, run.startedAt - window, run.startedAt, (instance) => instance !== run.instance))
    const after = errors(others)
    if (after > Math.max(0.02, before * 2 + 0.01)) return fail(`без ${name}#${run.instance} ошибок стало ${percent(after)}, было ${percent(before)}`)
    const breach = sloBreach(manifest, others, heard(change.cellId, run.startedAt - window, run.startedAt, (instance) => instance !== run.instance), `без ${name}#${run.instance} ${name}`)
    if (breach) return fail(breach)
    return pass(`без ${name}#${run.instance} остальные держат: нагрузка ${percent(load)} при пороге ${percent(manifest.threshold.max)}, ошибок ${percent(after)}`)
  }

  // Quota plans (kind thresholds): read from the fronts' reports and hive.config.yaml, judged against the app's SLO.
  const quotaOf = (plan: Plan) => quotaChangeOf(plan) as QuotaChange
  const reportsOf = (app: string, from = 0, to = Infinity) => usages.filter(({ usage, at }) => usage.app === app && at >= from && at < to).map(({ usage }) => usage)
  /**
   * Requests a second a cell's front turned away to keep its SLO (1.14), over the reports that came in
   * [from, to); null with no report in that time.
   */
  const shedOf = (cellId: string, from: number, to: number) => {
    const manifest = manifests.get(cellId)
    const reports = manifest ? reportsOf(manifest.app, from, to) : []
    if (!reports.length) return null
    const seconds = reports.reduce((sum, usage) => sum + usage.windowMs / 1000, 0)
    return reports.reduce((sum, usage) => sum + shedRate(usage, cellId) * (usage.windowMs / 1000), 0) / seconds
  }
  const perSecondText = (value: number) => (value >= 10 ? String(Math.round(value)) : String(Math.round(value * 10) / 10))
  const pressure = (usage: QuotaUsage) => {
    const seconds = usage.windowMs / 1000
    const asked = usage.admitted + usage.refused
    return { demand: asked / seconds, refused: asked ? usage.refused / asked : 0, pressed: (asked && usage.refused / asked >= QUOTA_REFUSED_SHARE) || usage.admitted / seconds >= usage.rpsApp * QUOTA_PRESSED_SHARE }
  }

  const quotaPolicy = (plan: Plan): Vote => {
    const fail = (reason: string): Vote => ({ check: 'policy', passed: false, reason })
    const change = quotaChangeOf(plan)
    if ('problem' in change) return fail(change.problem)
    if (change.to < change.from) return fail(`${change.path}: квоту снижает человек, матка может только поднять упёршееся приложение`)
    const config = quotaConfig()
    if (!config) return fail('hive.config.yaml не прочитан: шаг квоты проверить не по чему')
    if (quotaStep(change) > config.maxChangePerPlan + 1e-9) {
      return fail(`шаг ${change.from} → ${change.to} — ${percent(quotaStep(change))}, а regulation.hysteresis.maxChangePerPlan позволяет ${percent(config.maxChangePerPlan)}`)
    }
    const { risk, why } = trust.classOf(plan)
    return { check: 'policy', passed: true, reason: `класс ${risk}${why ? ` (${why})` : ''}: tune-thresholds из каталога, ${change.path} ${change.from} → ${change.to} (шаг ${percent(quotaStep(change))}), откат точный` }
  }

  /**
   * null until the fronts have reported on the app. `trialSince`: the plan's own trial already runs (it
   * is voted on again after a restart), so the file and the fronts hold its `to`, not its `from`.
   */
  const quotaDryRun = (plan: Plan, trialSince?: number): Vote | null => {
    const change = quotaOf(plan)
    const fail = (reason: string): Vote => ({ check: 'dry-run', passed: false, reason })
    const holds = trialSince === undefined ? change.from : change.to
    const meant = trialSince === undefined ? `план рассчитан на ${change.from}` : `его проба должна держать ${change.to}`
    const inFile = quotaConfig()?.quotaOf(change.app, change.field) ?? null
    if (inFile !== holds) return fail(`${change.path} в hive.config.yaml — ${inFile ?? 'нет'}, а ${meant}: файл уже не тот`)
    const last = reportsOf(change.app).at(-1)
    if (!last) return null
    if (change.field === 'rpsApp' && last.rpsApp !== holds) return fail(`фронты держат rpsApp ${last.rpsApp}, а ${meant}`)
    const { demand } = pressure(last)
    const trial = trialSince === undefined ? '' : ` (проба идёт с ${clock(trialSince)})`
    return { check: 'dry-run', passed: true, reason: `${change.app}: спрос ${Math.round(demand * 10) / 10} запросов/с, ${change.field} ${change.from} → ${change.to}${trial}` }
  }

  /**
   * null until a report written after the plan arrives. While the plan's own trial runs, the pressure it
   * was written for is what the trial relieves: the canary judges it, not the reviewer.
   */
  const quotaReviewer = (plan: Plan, trialSince?: number): Vote | null => {
    const change = quotaOf(plan)
    const fresh = reportsOf(change.app).filter((usage) => Date.parse(usage.ts) > Date.parse(plan.createdAt))
    const last = fresh.at(-1)
    if (!last) return null
    const { demand, refused, pressed } = pressure(last)
    const reading = `спрос ${Math.round(demand * 10) / 10} запросов/с при rpsApp ${last.rpsApp}, отказано ${percent(refused)}`
    if (trialSince !== undefined) return { check: 'reviewer', passed: true, reason: `проба квоты идёт с ${clock(trialSince)}, её судит канарейка: ${reading}` }
    return pressed
      ? { check: 'reviewer', passed: true, reason: `свежий отчёт фронтов подтверждает: ${reading}` }
      : { check: 'reviewer', passed: false, reason: `свежий отчёт фронтов не подтверждает план: ${reading}` }
  }

  /**
   * The canary of a quota plan: the new quota tried on the whole app for the window. Every cell of the
   * app that was inside its SLO before must still be inside it: more requests let through must not
   * break the promise to the ones already served.
   */
  const judgeQuotaTrial = (plan: Plan, run: CanaryRun, now: number): Vote => {
    const change = quotaOf(plan)
    const cellsOfApp = [...manifests.values()].filter((manifest) => manifest.app === change.app)
    const window = now - run.startedAt
    let heardAny = false
    for (const manifest of cellsOfApp) {
      const during = heard(manifest.id, run.startedAt, now)
      if (during.length) heardAny = true
      const breach = sloBreach(manifest, during, heard(manifest.id, run.startedAt - window, run.startedAt), `с квотой ${change.to} ${cellName(manifest)}`)
      if (breach) return { check: 'canary', passed: false, reason: breach }
    }
    if (!heardAny) return { check: 'canary', passed: false, reason: `за окно пробы соты ${change.app} не сообщали о себе: судить не по чему` }
    const during = reportsOf(change.app, run.startedAt, now)
    const admitted = during.reduce((sum, usage) => sum + usage.admitted, 0)
    const asked = during.reduce((sum, usage) => sum + usage.admitted + usage.refused, 0)
    return {
      check: 'canary',
      passed: true,
      reason: `с квотой ${change.to} соты ${change.app} держат SLO; за окно пропущено ${admitted} из ${asked} запросов`,
    }
  }

  /** The share refused in the minute before `now`, against the queen's forecast; unverifiable if the demand fell by half. */
  const verifyQuota = (plan: Plan, now: number, appliedAt: number) => {
    const change = quotaChangeOf(plan)
    const expected = plan.expected.find((entry) => entry.metric === 'refused_share')
    if ('problem' in change || !expected) return null
    const recent = reportsOf(change.app, Math.max(appliedAt, now - 60_000), now + 1)
    if (!recent.length) return null
    const asked = recent.reduce((sum, usage) => sum + usage.admitted + usage.refused, 0)
    const seconds = recent.reduce((sum, usage) => sum + usage.windowMs, 0) / 1000
    const demandThen = plan.rationale.find((entry) => entry.signal === 'rate')?.value
    const demandNow = asked / seconds
    if (demandThen !== undefined && demandThen >= MEANINGFUL_RATE && demandNow < demandThen / 2) {
      return { unverifiable: `спрос ${change.app} упал с ${demandThen} до ${Math.round(demandNow * 10) / 10} запросов/с: прогноз писался не для этого` }
    }
    const actual = asked ? recent.reduce((sum, usage) => sum + usage.refused, 0) / asked : 0
    const cameTrue = forecastCameTrue(expected, actual)
    const reason = `${change.app}: матка обещала отказов ${percent(expected.from)} → ${percent(expected.to)} за ${expected.withinMin} мин, вышло ${percent(actual)}: ${cameTrue ? 'сбылось' : 'не сбылось'}`
    return { metric: 'refused_share', expected: expected.to, actual, cameTrue, reason }
  }

  const indexOf = (plan: Plan) => indexChangeOf(plan) as IndexChange
  const indexed = (change: IndexChange) => `${change.table} (${indexKeyLabel(change)})`
  /** What the read filters on, for a person: the first column, or the JSONB key. */
  const byKey = (change: IndexChange) => (change.path ? indexKeyLabel(change) : change.columns[0]!)
  /** The reads an index plan is for, between two snapshots. */
  const readsOf = (change: IndexChange, previous: StorageSnapshot, current: StorageSnapshot) =>
    filterRate(previous, current, { schema: change.schema, table: change.table, column: change.columns[0]!, ...(change.path ? { path: change.path } : {}) })

  // Cache plans (set-cache, 1.12): checked against the snapshots, tried on the cell's front, judged by the cell's SLO.
  const cacheOf = (plan: Plan) => cacheChangeOf(plan) as CacheChange
  const cellOf = (change: { app: string; schema: string }) => [...manifests.values()].find((manifest) => manifest.app === change.app && cellName(manifest) === change.schema)
  const perSecond = (value: number) => (value >= 10 ? Math.round(value).toLocaleString('ru-RU') : String(Number(value.toFixed(2))))

  const cachePolicy = (plan: Plan): Vote => {
    const change = cacheChangeOf(plan)
    if ('problem' in change) return { check: 'policy', passed: false, reason: change.problem }
    if (!cellOf(change)) return { check: 'policy', passed: false, reason: `сота ${change.app}.${change.schema} не зарегистрирована: у кэша не будет фронта` }
    const { risk, why } = trust.classOf(plan)
    return {
      check: 'policy',
      passed: true,
      reason: `класс ${risk}${why ? ` (${why})` : ''}: set-cache из каталога, ${change.route} в ${change.app}.${change.schema} на ${change.ttlSeconds} с, откат — выключить кэш`,
    }
  }

  /** null until there are two snapshots of the app to compare. */
  const cacheDryRun = (plan: Plan): Vote | null => {
    const change = cacheOf(plan)
    const kept = storage.of(change.app)
    const current = kept.at(-1)
    const previous = kept.at(-2)
    if (!current || !previous) return null
    const rate = routeRate(previous, current, change)
    if (rate.statements === 0) return { check: 'dry-run', passed: false, reason: `в снимке ${clock(current.at)} нет чтений ${change.route}: соте нечего кэшировать` }
    return { check: 'dry-run', passed: true, reason: `в снимке ${clock(current.at)} ${change.route} читает базу ${perSecond(rate.readsPerSecond)} раз в секунду` }
  }

  /** null until a snapshot taken after the plan was written has arrived. */
  const cacheReviewer = (plan: Plan): Vote | null => {
    const change = cacheOf(plan)
    const written = Date.parse(plan.createdAt)
    const kept = storage.of(change.app)
    const current = kept.at(-1)
    const previous = kept.at(-2)
    if (!current || !previous || current.at <= written) return null
    const fail = (reason: string): Vote => ({ check: 'reviewer', passed: false, reason })
    const hot = plan.rationale.find((entry) => entry.signal === 'route_reads_per_s')?.baseline ?? 200
    const quiet = plan.rationale.find((entry) => entry.signal === 'seconds_between_writes')?.baseline ?? 600
    const rate = routeRate(previous, current, change)
    const window = `за ${Math.round((current.at - previous.at) / 1000)} с до ${clock(current.at)}`
    if (rate.readsPerSecond < hot / 2) return fail(`свежий снимок не подтверждает план: ${window} ${change.route} читал базу ${perSecond(rate.readsPerSecond)} раз в секунду при пороге ${hot}`)
    if (rate.writesPerSecond > 1 / quiet) {
      return fail(`свежий снимок не подтверждает план: ${window} таблицы под ${change.route} менялись ${perSecond(rate.writesPerSecond)} раз в секунду, кэш отдавал бы устаревшее`)
    }
    return { check: 'reviewer', passed: true, reason: `свежий снимок подтверждает: ${window} ${change.route} читал базу ${perSecond(rate.readsPerSecond)} раз в секунду, таблицы под ним почти не менялись` }
  }

  /** The canary of a cache: the cell kept its SLO while the cache was on, against the window before. */
  const judgeCacheTrial = (plan: Plan, run: CanaryRun, now: number): Vote => {
    const change = cacheOf(plan)
    const manifest = cellOf(change)
    if (!manifest) return { check: 'canary', passed: false, reason: `сота ${change.app}.${change.schema} пропала, судить не по чему` }
    const window = now - run.startedAt
    const during = heard(manifest.id, run.startedAt, now)
    if (during.length === 0) return { check: 'canary', passed: false, reason: `за окно пробы ${change.schema} не сообщала о себе: судить не по чему` }
    const breach = sloBreach(manifest, during, heard(manifest.id, run.startedAt - window, run.startedAt), `с кэшем ${change.route} ${change.schema}`)
    if (breach) return { check: 'canary', passed: false, reason: breach }
    const p95 = average(during.map((vitals) => vitals.latencyMs.p95))
    return { check: 'canary', passed: true, reason: `с кэшем ${change.route} ${change.schema} держит SLO: p95 ${Math.round(p95)} мс, ошибок ${percent(average(during.map((vitals) => vitals.errorRate)))}` }
  }

  /** Did the route's reads leave the database? The forecast, and `revert` when not even half of them did. */
  const verifyCache = (plan: Plan, now: number, appliedAt: number): Verification | { unverifiable: string } | null => {
    const change = cacheChangeOf(plan)
    const expected = plan.expected.find((entry) => entry.metric === 'route_db_reads_per_s')
    if ('problem' in change || !expected) return null
    const kept = storage.of(change.app).filter((snapshot) => snapshot.at >= appliedAt && snapshot.at <= now)
    const first = kept[0]
    const last = kept.at(-1)
    if (!first || !last || last.at - first.at < 30_000) return null
    const rate = routeRate(first, last, change)
    const actual = rate.readsPerSecond
    const cameTrue = forecastCameTrue(expected, actual)
    const reason = `кэш ${change.route}: матка обещала чтения базы ${perSecond(expected.from)} → ${perSecond(expected.to)} в секунду, вышло ${perSecond(actual)}: ${cameTrue ? 'сбылось' : 'не сбылось'}`
    const verdict = { metric: 'route_db_reads_per_s', expected: expected.to, actual, cameTrue, reason }
    if (cameTrue || actual * 2 <= expected.from) return verdict
    return { ...verdict, revert: `с кэшем ${change.route} база читается ${perSecond(actual)} раз в секунду против ${perSecond(expected.from)} до него: запросы почти не повторяются, кэш только держит память` }
  }

  /**
   * A plan that added an instance because the front turned requests away (1.14): how much it turns
   * away in the last minute, against the forecast; unverifiable when the app's demand fell by half.
   */
  const verifyShed = (plan: Plan, cellId: string, expected: Plan['expected'][number], now: number): Verification | { unverifiable: string } | null => {
    const manifest = manifests.get(cellId)
    const actual = shedOf(cellId, now - SHED_WINDOW_MS, now + 1)
    if (!manifest || actual === null) return null
    const recent = reportsOf(manifest.app, now - SHED_WINDOW_MS, now + 1)
    const seconds = recent.reduce((sum, usage) => sum + usage.windowMs / 1000, 0)
    const demandNow = seconds ? recent.reduce((sum, usage) => sum + usage.admitted + usage.refused, 0) / seconds : 0
    const demandThen = plan.rationale.find((entry) => entry.signal === 'demand_per_s')?.value
    if (demandThen !== undefined && demandThen >= MEANINGFUL_RATE && demandNow < demandThen / 2) {
      return { unverifiable: `спрос ${manifest.app} упал с ${perSecondText(demandThen)} до ${perSecondText(demandNow)} запросов/с: прогноз писался не для этого` }
    }
    const cameTrue = forecastCameTrue(expected, actual)
    const name = cellName(manifest)
    const reason = `${name}: матка обещала отказы фронта ${perSecondText(expected.from)} → ${perSecondText(expected.to)} в секунду за ${expected.withinMin} мин, вышло ${perSecondText(actual)}: ${cameTrue ? 'сбылось' : 'не сбылось'}`
    return { metric: 'shed_per_s', expected: expected.to, actual, cameTrue, reason }
  }

  const storagePolicy = (plan: Plan): Vote => {
    if (liveRuleOf(plan) === 'cache') return cachePolicy(plan)
    const change = indexChangeOf(plan)
    if ('problem' in change) return { check: 'policy', passed: false, reason: change.problem }
    const { risk, why } = trust.classOf(plan)
    return {
      check: 'policy',
      passed: true,
      reason: `класс ${risk}${why ? ` (${why})` : ''}: add-index из каталога, ${indexed(change)} в ${change.app}.${change.schema}, без блокировки таблицы, откат точный`,
    }
  }

  /** null until the collector has sent a snapshot of the app. */
  const storageDryRun = (plan: Plan): Vote | null => {
    const change = indexOf(plan)
    const latest = storage.latest(change.app)
    if (!latest) return null
    const fail = (reason: string): Vote => ({ check: 'dry-run', passed: false, reason })
    const table = latest.tables.find((entry) => entry.schema === change.schema && entry.table === change.table)
    if (!table) return fail(`в снимке ${clock(latest.at)} нет таблицы ${change.schema}.${change.table}: улей уже не тот, для которого писался план`)
    const existing = table.indexes.find((index) => index.name === change.name || indexStartsWith(index.columns, change))
    if (existing) return fail(`индекс уже есть: ${existing.name} (${existing.columns.join(', ')})`)
    return { check: 'dry-run', passed: true, reason: `в снимке ${clock(latest.at)} у ${change.table} ${table.rows.toLocaleString('ru-RU')} строк, индекса по ${byKey(change)} нет` }
  }

  /** null until a snapshot taken after the plan was written has arrived. */
  const storageReviewer = (plan: Plan): Vote | null => {
    const change = indexOf(plan)
    const written = Date.parse(plan.createdAt)
    const kept = storage.of(change.app)
    const current = kept.at(-1)
    const previous = kept.at(-2)
    if (!current || !previous || current.at <= written) return null
    const fail = (reason: string): Vote => ({ check: 'reviewer', passed: false, reason })
    const slow = plan.rationale.find((entry) => entry.signal === 'statement_mean_ms')?.baseline ?? 100
    const read = readsOf(change, previous, current)
    const window = `за ${Math.round((current.at - previous.at) / 1000)} с до ${clock(current.at)}`
    if (read.calls === 0) return fail(`свежий снимок не подтверждает план: ${window} чтений ${change.table} по ${byKey(change)} не было`)
    if (!read.seqScan) return fail(`свежий снимок не подтверждает план: чтение ${change.table} по ${byKey(change)} уже не читает всю таблицу`)
    if (read.meanMs < slow) return fail(`свежий снимок не подтверждает план: чтение идёт ${ms(read.meanMs)} при пороге ${ms(slow)}`)
    return { check: 'reviewer', passed: true, reason: `свежий снимок подтверждает: ${window} ${read.calls} чтений по ${byKey(change)}, в среднем ${ms(read.meanMs)}, читают всю таблицу` }
  }

  /**
   * The canary of an index plan: what the orchestrator measured on the masked copy. The index must
   * make the read several times faster and must not make writes much slower.
   */
  const judgeTrial = (plan: Plan, report: { ran: boolean; reason: string; measured?: IndexTrial; planner?: PlannerEstimate }): Vote => {
    const change = indexOf(plan)
    const fail = (reason: string): Vote => ({ check: 'canary', passed: false, reason })
    const trial = report.measured
    const planner = report.planner
    const cost = (value: number) => Math.round(value).toLocaleString('ru-RU')
    if (planner && !planner.used) {
      return fail(`планировщик не взял бы индекс по ${indexKeyLabel(change)} (стоимость ${cost(planner.costBefore)} → ${cost(planner.costAfter)}): копию не делали, строить незачем`)
    }
    const asked = planner ? `; планировщик с гипотетическим индексом: стоимость ${cost(planner.costBefore)} → ${cost(planner.costAfter)}` : ''
    if (!report.ran || !trial) return fail(`проверка на копии не прошла: ${report.reason}`)
    if (trial.samples === 0) return fail(`на копии ${change.table} не нашлось значений ${byKey(change)}, мерить чтение не на чем`)
    const overhead = trial.insertBeforeMs > 0 ? trial.insertAfterMs / trial.insertBeforeMs - 1 : 0
    const where = `на маскированной копии (${trial.copiedRows.toLocaleString('ru-RU')} строк, ${trial.samples} значений ${byKey(change)})`
    if (trial.afterMs * TRIAL_MIN_SPEEDUP > trial.beforeMs) return fail(`${where} индекс почти не помог: чтение ${ms(trial.beforeMs)} → ${ms(trial.afterMs)}`)
    if (overhead > TRIAL_MAX_WRITE_OVERHEAD) return fail(`${where} запись с индексом медленнее на ${percent(overhead)}: при пороге ${percent(TRIAL_MAX_WRITE_OVERHEAD)} он дороже, чем стоит`)
    return {
      check: 'canary',
      passed: true,
      reason: `${where}: чтение ${ms(trial.beforeMs)} → ${ms(trial.afterMs)}, запись медленнее на ${percent(Math.max(0, overhead))}, индекс строился ${ms(trial.buildMs)} и занял ${bytes(trial.indexBytes)}${asked}`,
    }
  }

  /**
   * The read's mean time in the snapshots since the index was built, against the queen's forecast; and
   * `revert` when the index is to go again (REVERT_BELOW_SPEEDUP).
   */
  const verifyStorage = (plan: Plan, now: number, appliedAt: number): Verification | { unverifiable: string } | null => {
    const change = indexChangeOf(plan)
    const expected = plan.expected.find((entry) => entry.metric === 'statement_mean_ms')
    if ('problem' in change || !expected) return null
    const kept = storage.of(change.app).filter((snapshot) => snapshot.at >= appliedAt && snapshot.at <= now)
    const first = kept[0]
    const last = kept.at(-1)
    if (!first || !last || last.at - first.at < 30_000) return null
    const read = readsOf(change, first, last)
    if (read.calls < MIN_VERIFY_READS) {
      return { unverifiable: `после индекса чтений ${change.table} по ${byKey(change)} ${read.calls}, меньше ${MIN_VERIFY_READS}: проверять прогноз не на чем` }
    }
    const cameTrue = forecastCameTrue(expected, read.meanMs)
    const reason = `индекс ${change.name}: матка обещала чтение ${ms(expected.from)} → ${ms(expected.to)} за ${expected.withinMin} мин, вышло ${ms(read.meanMs)} на ${read.calls} чтениях: ${cameTrue ? 'сбылось' : 'не сбылось'}`
    const verdict = { metric: 'statement_mean_ms', expected: expected.to, actual: read.meanMs, cameTrue, reason }
    if (cameTrue) return verdict
    if (read.seqShare >= 0.5) {
      return { ...verdict, revert: `${percent(read.seqShare)} чтений ${change.table} по ${byKey(change)} и после индекса читают всю таблицу: индекс ${change.name} не берут, а запись он замедляет` }
    }
    if (read.meanMs * REVERT_BELOW_SPEEDUP > expected.from) {
      return { ...verdict, revert: `с индексом ${change.name} чтение ${ms(expected.from)} → ${ms(read.meanMs)}, не быстрее и вдвое: он не стоит записи и места` }
    }
    return verdict
  }

  const policy = (plan: Plan, now: number): Vote => {
    const fail = (reason: string): Vote => ({ check: 'policy', passed: false, reason })
    if (Date.parse(plan.expiresAt) <= now) return fail('план истёк, просроченный план не применяется')
    if (plan.kind === 'storage') return storagePolicy(plan)
    if (plan.kind === 'thresholds') return quotaPolicy(plan)
    if (plan.kind !== 'capacity') return fail(`оркестратор живого улья умеет менять число экземпляров, квоты запросов, строить индексы и включать кэш, а это план «${plan.kind}»`)
    if (plan.ops.length !== 1) return fail('план ёмкости меняет одно число экземпляров за раз')
    const change = scaling(plan)
    if (!change) return fail('в плане ёмкости допустима только операция scale-instances с целыми from и to')
    if (plan.target.cell !== change.cellId) return fail(`операция меняет ${change.cellId}, а план заявлен для ${plan.target.cell ?? 'неизвестной соты'}`)
    const manifest = manifests.get(change.cellId)
    if (!manifest) return fail(`сота ${change.cellId} не зарегистрирована: у неё нет манифеста с границами`)
    if (Math.abs(change.to - change.from) !== 1) return fail(`шаг ${change.from} → ${change.to}: за раз меняется один экземпляр`)
    const { minInstances, maxInstances } = manifest.resources
    if (change.to < Math.max(1, minInstances) || change.to > maxInstances) {
      return fail(`${change.to} экземпляров вне границ манифеста: от ${Math.max(1, minInstances)} до ${maxInstances}`)
    }
    const [back] = plan.rollback
    const exact = plan.rollback.length === 1 && back?.op === 'scale-instances' && back.target === change.cellId && back.params.from === change.to && back.params.to === change.from
    if (!exact) return fail('откат должен быть точной обратной операцией: вернуть прежнее число экземпляров')
    const { risk, why } = trust.classOf(plan)
    return {
      check: 'policy',
      passed: true,
      reason: `класс ${risk}${why ? ` (${why})` : ''}: scale-instances из каталога, ${change.to} в границах ${Math.max(1, minInstances)}…${maxInstances}, откат точный`,
    }
  }

  /** null while the quorum has not heard every instance yet. */
  const dryRun = (plan: Plan, now: number, apart?: string): Vote | null => {
    if (!warm(now)) return null
    const change = scaling(plan)!
    const manifest = manifests.get(change.cellId)!
    const name = cellName(manifest)
    const instances = serving(change.cellId, now, apart)
    if (instances.length !== change.from) {
      return { check: 'dry-run', passed: false, reason: `план рассчитан на ${change.from} экз., а сейчас у ${name} ${instances.length}: улей уже не тот, для которого он писался` }
    }
    const load = loadOf(instances)
    const after = Math.min(1, (load * change.from) / change.to)
    const shed = shedOf(change.cellId, now - SHED_WINDOW_MS, Infinity) ?? 0
    if (change.to < change.from && shed >= SHED_PRESSED_PER_S) {
      return { check: 'dry-run', passed: false, reason: `фронт ${name} отказывает ${perSecondText(shed)} запросам в секунду, чтобы держать SLO: снимать экземпляр нельзя` }
    }
    if (change.to < change.from && after >= manifest.threshold.max) {
      return { check: 'dry-run', passed: false, reason: `после снятия экземпляра нагрузка ${name} станет ${percent(after)}: это выше порога ${percent(manifest.threshold.max)}` }
    }
    return { check: 'dry-run', passed: true, reason: `${name}: ${change.from} → ${change.to} экз., нагрузка ${percent(load)} → около ${percent(after)}` }
  }

  /** null until every serving instance has reported after the plan was written. */
  const reviewer = (plan: Plan, now: number, apart?: string): Vote | null => {
    const change = scaling(plan)!
    const manifest = manifests.get(change.cellId)!
    const name = cellName(manifest)
    const instances = serving(change.cellId, now, apart)
    const written = Date.parse(plan.createdAt)
    if (instances.length === 0 || instances.some((vitals) => Date.parse(vitals.ts) <= written)) return null
    const load = loadOf(instances)
    const adding = change.to > change.from
    // a front holding the SLO by turning requests away hides the demand from the load: what it turns away confirms it
    // the fronts report every 5 s, the instances sooner: a plan written on shedding waits for the next report
    const fresh = shedOf(change.cellId, written, Infinity)
    const shedBefore = shedOf(change.cellId, written - SHED_WINDOW_MS, written)
    if (adding && load < manifest.threshold.max && fresh === null && shedBefore !== null && shedBefore >= SHED_PRESSED_PER_S) return null
    // refusals come in bursts (49, 61, then 2 in three 5 s reports): one report is judged with the two before it
    const shed = fresh === null ? null : shedOf(change.cellId, written - SHED_RECENT_MS, Infinity)
    if (adding && load < manifest.threshold.max && shed !== null && shed >= SHED_PRESSED_PER_S) {
      return { check: 'reviewer', passed: true, reason: `свежий замер подтверждает: фронт ${name} отказывает ${perSecondText(shed)} запросам в секунду, чтобы держать SLO, при нагрузке ${percent(load)}` }
    }
    const holds = adding ? load >= manifest.threshold.max : load <= manifest.threshold.min
    const bound = adding ? `порог ${percent(manifest.threshold.max)}` : `нижний порог ${percent(manifest.threshold.min)}`
    return holds
      ? { check: 'reviewer', passed: true, reason: `свежий замер подтверждает: ${name} ${percent(load)}, ${bound}` }
      : { check: 'reviewer', passed: false, reason: `свежий замер не подтверждает план: у ${name} уже ${percent(load)}, ${bound}` }
  }

  /**
   * The forecast of an applied plan, measured now: null when the plan has none the quorum can read,
   * `unverifiable` when the demand it was written for is gone (it fell by more than half), so the
   * reading would say nothing about the queen.
   */
  const verify = (plan: Plan, now: number, appliedAt = 0): Verification | { unverifiable: string } | null => {
    if (liveRuleOf(plan) === 'cache') return verifyCache(plan, now, appliedAt)
    if (plan.kind === 'storage') return verifyStorage(plan, now, appliedAt)
    if (plan.kind === 'thresholds') return verifyQuota(plan, now, appliedAt)
    const change = scaling(plan)
    const shedExpected = plan.expected.find((entry) => entry.metric === 'shed_per_s')
    if (change && shedExpected) return verifyShed(plan, change.cellId, shedExpected, now)
    const expected = plan.expected.find((entry) => entry.metric === 'load')
    if (!change || !expected) return null
    const instances = serving(change.cellId, now)
    if (instances.length === 0) return null
    const demandThen = plan.rationale.find((entry) => entry.signal === 'rate')?.value
    const demandNow = instances.reduce((sum, vitals) => sum + (vitalsRate(vitals) ?? 0), 0)
    if (demandThen !== undefined && demandThen >= MEANINGFUL_RATE && demandNow < demandThen / 2) {
      return { unverifiable: `спрос упал с ${demandThen} до ${Math.round(demandNow * 10) / 10} оп/с: прогноз писался не для этого` }
    }
    const actual = loadOf(instances)
    const cameTrue = forecastCameTrue(expected, actual)
    const name = manifests.get(change.cellId) ? cellName(manifests.get(change.cellId)!) : change.cellId
    const reason = `${name}: матка обещала нагрузку ${percent(expected.from)} → ${percent(expected.to)} за ${expected.withinMin} мин, вышло ${percent(actual)}: ${cameTrue ? 'сбылось' : 'не сбылось'}`
    return { metric: 'load', expected: expected.to, actual, cameTrue, reason }
  }

  return {
    register: (manifest: CellManifest) => void manifests.set(manifest.id, manifest),
    vitals: (vitals: CellVitals, now = Date.now()) => {
      listeningSince ??= now
      latest.set(`${vitals.cellId}/${vitals.instance}`, { vitals, at: now })
      for (const [key, entry] of latest) if (now - entry.at > STALE_AFTER_MS * 4) latest.delete(key)
      samples.push({ vitals, at: now })
      const keepFrom = samples.findIndex(({ at }) => now - at <= KEEP_SAMPLES_MS)
      if (keepFrom > 0) samples.splice(0, keepFrom)
    },
    /** The class this plan gets now, and why when it is stricter than the plan's own. */
    classOf: trust.classOf,
    /** A forecast the quorum checked, live or replayed from the history. */
    verified: trust.record,
    trackRecord: trust.summary,
    /** hive.sys.quota.usage.<app>: the fronts' count against the app's quota, for quota plans. */
    usage: (usage: QuotaUsage, now = Date.now()) => {
      usages.push({ usage, at: now })
      const keepFrom = usages.findIndex(({ at }) => now - at <= KEEP_SAMPLES_MS)
      if (keepFrom > 0) usages.splice(0, keepFrom)
    },
    /** hive.sys.storage.snapshot.<app>: the collector's reading, for storage plans. */
    snapshot: (snapshot: StorageSnapshot) => void storage.add(snapshot),
    verify,
    judgeCanary,
    judgeTrial,
    /**
     * One check on a plan; null means the check is waiting for a fresh reading and should be asked again.
     * `apart` is an instance not to count: the canary this plan already added, when it is voted on again.
     * `trialSince`: when the trial of this quota plan started, if it already runs.
     */
    vote: (check: QuorumCheck, plan: Plan, now = Date.now(), apart?: string, trialSince?: number): Vote | null => {
      const allowed = policy(plan, now)
      if (check === 'policy') return allowed
      // every later check reads the plan's change, so it never runs on a plan policy refuses
      if (!allowed.passed) return { ...allowed, check }
      if (liveRuleOf(plan) === 'cache') {
        if (check === 'dry-run') return cacheDryRun(plan)
        if (check === 'reviewer') return cacheReviewer(plan)
        return null
      }
      if (plan.kind === 'storage') {
        if (check === 'dry-run') return storageDryRun(plan)
        if (check === 'reviewer') return storageReviewer(plan)
        return null
      }
      if (plan.kind === 'thresholds') {
        if (check === 'dry-run') return quotaDryRun(plan, trialSince)
        if (check === 'reviewer') return quotaReviewer(plan, trialSince)
        return null
      }
      if (check === 'dry-run') return dryRun(plan, now, apart)
      if (check === 'reviewer') return reviewer(plan, now, apart)
      // canary and human wait on the orchestrator and on a person: the process runs them
      return null
    },
  }
}
