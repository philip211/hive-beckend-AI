import { cellName, SHED_PRESSED_PER_S, shedRate, vitalsLoad, vitalsRate, type CellManifest, type CellVitals, type LadderStep, type Plan, type QuotaUsage } from '@hive/contracts'

/**
 * What the queen concludes from the cells, as pure decisions: the same vectors give the same answer,
 * so every rule is tested without a bus. The queen has no right to execute anything: she moves the
 * homeostasis ladder and proposes plans from the closed catalogue, each with its rollback.
 *
 * - The ladder (6), one per project: from the project's cell furthest from its SLO, p95 over the SLO's
 *   p95. It climbs after two readings in a row and comes down after three, so one slow window does not
 *   flap it. The hive's step is the highest of its projects'.
 * - Capacity (1): a cell whose load holds at or above the top of its reaction threshold for three
 *   readings gets a plan to add an instance (class A), up to its manifest's maxInstances; one at or
 *   below the bottom for six readings gets a plan to remove one, down to minInstances. One open plan
 *   per cell until it is decided or expires.
 * - Shedding (1.14): a cell's front that turns requests away to keep the SLO hides the demand from the
 *   p95 and the load alike, since what it lets in is served in time. So a cell shedding at least
 *   SHED_PRESSED_PER_S puts its project on step 2 at least (more instances, the cache on), counts as a
 *   hot reading, and is never shrunk; its plan forecasts how much shedding the new instance takes away.
 */

export type MindOutput =
  | { kind: 'ladder'; step: LadderStep; app?: string; apps?: Record<string, LadderStep>; reason: string; worst?: { cellId: string; ratio: number } }
  | { kind: 'plan'; plan: Plan }

/** A vector older than this is a silent instance: three missed reports. */
export const STALE_AFTER_MS = 15_000
const HOLD_UP = 2
const HOLD_DOWN = 3
const LOAD_READINGS = 3
/** Removing capacity is slower than adding it: half a minute of quiet, so a pause between bursts does not shrink the cell. */
const COOL_READINGS = 6
const PLAN_TTL_MS = 15 * 60 * 1000
/** The step a shedding project is put on at least: more instances, with the cache step below it on. */
const SHED_STEP: LadderStep = 2

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits
const percent = (share: number) => `${Math.round(share * 100)}%`

/** The step for a distance from the SLO: the cheapest reaction that should hold it. */
export const stepFor = (ratio: number): LadderStep => (ratio < 0.8 ? 0 : ratio < 1 ? 1 : ratio < 1.5 ? 2 : ratio < 2.5 ? 3 : 4)

const REACTION: Record<LadderStep, string> = {
  0: 'все соты укладываются в SLO',
  1: 'подходит к SLO: включаем кэш',
  2: 'вышла за SLO: нужны ещё экземпляры',
  3: 'далеко за SLO: упрощённые ответы',
  4: 'намного за SLO: сбрасываем фоновую работу',
}

export const createMind = ({ newId = () => crypto.randomUUID() }: { newId?: () => string } = {}) => {
  const manifests = new Map<string, CellManifest>()
  /** The latest vector of each instance, by `${cellId}/${instance}`. */
  const latest = new Map<string, { vitals: CellVitals; at: number }>()
  /** Each project's ladder: its step, and its readings in a row towards another one. */
  const ladders = new Map<string, { step: LadderStep; climb: number; descend: number }>()
  /** Readings in a row at or above the threshold, per cell. */
  const hot = new Map<string, number>()
  /** Readings in a row at or below the bottom of the threshold, per cell. */
  const cold = new Map<string, number>()
  /** Open plans per cell: no second plan for the same cell until the first is decided or expires. */
  const open = new Map<string, number>()
  /** Which cell each open plan is for, to free it once the plan is decided. */
  const planCell = new Map<string, string>()
  /** Requests a second each cell's front turned away, from the latest quota report, and when it came. */
  const shedding = new Map<string, { perSecond: number; at: number }>()
  /** Requests a second each app was asked for, from its latest quota report: the demand a shedding plan is written for. */
  const demand = new Map<string, number>()
  /** A cell shedding now: the latest report is fresh and over the line. */
  const shedOf = (cellId: string, now: number) => {
    const entry = shedding.get(cellId)
    return entry && now - entry.at <= STALE_AFTER_MS && entry.perSecond >= SHED_PRESSED_PER_S ? entry.perSecond : 0
  }

  const fresh = (now: number) => [...latest.values()].filter((entry) => now - entry.at <= STALE_AFTER_MS).map((entry) => entry.vitals)

  /** The hive's step: the highest of its projects', so a reader that knows only `step` still sees trouble. */
  const hiveStep = () => Math.max(0, ...[...ladders.values()].map((entry) => entry.step)) as LadderStep
  const steps = () => Object.fromEntries([...ladders].filter(([, entry]) => entry.step > 0).map(([app, entry]) => [app, entry.step])) as Record<string, LadderStep>

  /**
   * One ladder per project: each app climbs and comes down on its own cells' distance from their SLO.
   * A slow project moves its own step; its neighbours stay where their own cells put them.
   */
  const ladder = (now: number): MindOutput[] => {
    const worstByApp = new Map<string, { cellId: string; ratio: number; p95: number; slo: number }>()
    const shedByApp = new Map<string, { cellId: string; perSecond: number }>()
    for (const manifest of manifests.values()) {
      const perSecond = shedOf(manifest.id, now)
      if (perSecond > (shedByApp.get(manifest.app)?.perSecond ?? 0)) shedByApp.set(manifest.app, { cellId: manifest.id, perSecond })
    }
    for (const vitals of fresh(now)) {
      const manifest = manifests.get(vitals.cellId)
      // A cell without a registered manifest has no SLO to measure against.
      if (!manifest || vitals.state !== 'active') continue
      const ratio = vitals.latencyMs.p95 / manifest.slo.p95Ms
      const worst = worstByApp.get(manifest.app)
      if (!worst || ratio > worst.ratio) worstByApp.set(manifest.app, { cellId: vitals.cellId, ratio, p95: vitals.latencyMs.p95, slo: manifest.slo.p95Ms })
    }
    const apps = new Set([...[...manifests.values()].map((manifest) => manifest.app), ...ladders.keys()])
    const moved: MindOutput[] = []
    for (const app of [...apps].sort()) {
      const entry = ladders.get(app) ?? { step: 0 as LadderStep, climb: 0, descend: 0 }
      ladders.set(app, entry)
      const worst = worstByApp.get(app) ?? null
      const shed = shedByApp.get(app) ?? null
      const bySlo = worst ? stepFor(worst.ratio) : 0
      // the front holds the p95 by turning requests away: the step the p95 alone would give is too low
      const target = (shed && bySlo < SHED_STEP ? SHED_STEP : bySlo) as LadderStep
      if (target === entry.step) {
        entry.climb = 0
        entry.descend = 0
        continue
      }
      if (target > entry.step) {
        entry.descend = 0
        if (++entry.climb < HOLD_UP) continue
      } else {
        entry.climb = 0
        if (++entry.descend < HOLD_DOWN) continue
      }
      entry.step = target
      entry.climb = 0
      entry.descend = 0
      const name = worst ? cellName(manifests.get(worst.cellId)!) : null
      const byShed = shed && bySlo < SHED_STEP
      const reason = byShed
        ? `${app}: ${cellName(manifests.get(shed.cellId)!)} отказывает ${Math.round(shed.perSecond)} запросам в секунду, чтобы держать SLO: ${REACTION[SHED_STEP].split(': ')[1]}`
        : target === 0 || !worst || !name
          ? `${app}: ${REACTION[0]}`
          : `${app}: ${name} ${REACTION[target]} (p95 ${Math.round(worst.p95)} мс при SLO ${worst.slo} мс)`
      moved.push({ kind: 'ladder', step: hiveStep(), app, apps: steps(), reason, ...(worst && target > 0 ? { worst: { cellId: worst.cellId, ratio: round(worst.ratio, 2) } } : {}) })
    }
    return moved
  }

  /**
   * The forecast holds for the demand the plan was written under, so the plan names it (operations per
   * second, when the cell reports them): the quorum does not count a forecast once that demand is gone.
   */
  const capacityPlan = (manifest: CellManifest, load: number, from: number, to: number, now: number, rate?: number, shed = 0): Plan => {
    const name = cellName(manifest)
    const adding = to > from
    const baseline = adding ? manifest.threshold.max : manifest.threshold.min
    const readings = adding ? LOAD_READINGS : COOL_READINGS
    // shedding, not load, made this plan: the forecast is in what the front turns away
    const byShed = adding && shed > 0 && load < manifest.threshold.max
    const why = byShed
      ? `${name} отказывает ${Math.round(shed)} запросам в секунду, чтобы держать p95 ${manifest.slo.p95Ms} мс, уже ${readings} замера подряд: добавить экземпляр`
      : adding
        ? `${name} держит нагрузку ${percent(load)} при пороге ${percent(baseline)} уже ${readings} замера подряд: добавить экземпляр`
        : `${name} почти без работы: нагрузка ${percent(load)} при нижнем пороге ${percent(baseline)} уже ${readings} замеров подряд: снять экземпляр`
    // one more instance takes about what each one serves now off the turned-away requests
    const served = rate ?? 0
    const expected = byShed
      ? [{ metric: 'shed_per_s', from: Math.round(shed * 10) / 10, to: Math.round(Math.max(0, shed - (served * (to - from)) / from) * 10) / 10, withinMin: 5 }]
      : [{ metric: 'load', from: round(load), to: round(Math.min(1, (load * from) / to)), withinMin: 5 }]
    return {
      id: newId(),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
      kind: 'capacity',
      target: { app: manifest.app, cell: manifest.id },
      ops: [{ op: 'scale-instances', target: manifest.id, params: { from, to } }],
      rationale: [
        { signal: 'load', value: round(load), baseline },
        ...(rate !== undefined ? [{ signal: 'rate', value: Math.round(rate * 10) / 10, baseline: Math.round(rate * 10) / 10 }] : []),
        ...(byShed ? [{ signal: 'shed_per_s', value: Math.round(shed * 10) / 10, baseline: SHED_PRESSED_PER_S }] : []),
        ...(byShed && demand.has(manifest.app) ? [{ signal: 'demand_per_s', value: demand.get(manifest.app)!, baseline: demand.get(manifest.app)! }] : []),
      ],
      expected,
      risk: 'A',
      rollback: [{ op: 'scale-instances', target: manifest.id, params: { from: to, to: from } }],
      explanation: `${why}, ${from} → ${to}. Откат — вернуть ${from}.`,
    }
  }

  const capacity = (now: number): MindOutput[] => {
    for (const [cellId, expiresAt] of open) if (expiresAt <= now) open.delete(cellId)
    const byCell = new Map<string, CellVitals[]>()
    // A draining or stopped instance no longer serves: it is not counted and its load does not dilute.
    for (const vitals of fresh(now)) {
      if (vitals.state === 'draining' || vitals.state === 'stopped') continue
      byCell.set(vitals.cellId, [...(byCell.get(vitals.cellId) ?? []), vitals])
    }
    const plans: MindOutput[] = []
    for (const [cellId, instances] of byCell) {
      const manifest = manifests.get(cellId)
      if (!manifest) continue
      const count = instances.length
      const { minInstances, maxInstances } = manifest.resources
      const load = instances.reduce((sum, vitals) => sum + vitalsLoad(vitals), 0) / count
      const shed = shedOf(cellId, now)
      const hotReadings = (load >= manifest.threshold.max || shed > 0) && count < maxInstances ? (hot.get(cellId) ?? 0) + 1 : 0
      // a cell turning requests away is never too idle, whatever its load
      const coldReadings = load <= manifest.threshold.min && shed === 0 && count > Math.max(1, minInstances) ? (cold.get(cellId) ?? 0) + 1 : 0
      hot.set(cellId, hotReadings)
      cold.set(cellId, coldReadings)
      if (open.has(cellId)) continue
      const to = hotReadings >= LOAD_READINGS ? count + 1 : coldReadings >= COOL_READINGS ? count - 1 : null
      if (to === null) continue
      const rates = instances.map(vitalsRate).filter((rate): rate is number => rate !== undefined)
      const plan = capacityPlan(manifest, load, count, to, now, rates.length ? rates.reduce((sum, rate) => sum + rate, 0) : undefined, shed)
      open.set(cellId, now + PLAN_TTL_MS)
      planCell.set(plan.id, cellId)
      plans.push({ kind: 'plan', plan })
    }
    return plans
  }

  return {
    register: (manifest: CellManifest) => void manifests.set(manifest.id, manifest),
    vitals: (vitals: CellVitals, now = Date.now()) => void latest.set(`${vitals.cellId}/${vitals.instance}`, { vitals, at: now }),
    /** A front's quota report (hive.sys.quota.usage): what each cell of the app turned away to keep its SLO. */
    usage: (usage: QuotaUsage, now = Date.now()) => {
      demand.set(usage.app, Math.round(((usage.admitted + usage.refused) / (usage.windowMs / 1000)) * 10) / 10)
      for (const manifest of manifests.values()) {
        if (manifest.app === usage.app) shedding.set(manifest.id, { perSecond: shedRate(usage, manifest.id), at: now })
      }
    },
    /** One reading of the whole hive, every 5 s: what changed and what she proposes. */
    tick: (now = Date.now()): MindOutput[] => {
      for (const [key, entry] of latest) if (now - entry.at > STALE_AFTER_MS * 4) latest.delete(key)
      return [...ladder(now), ...capacity(now)]
    },
    /**
     * A plan on the bus, hers or an earlier queen's: its cell is busy until the plan settles or expires.
     * A queen who takes over learns this from the history, so she does not plan over a decision in progress.
     */
    proposed: (plan: Plan, now = Date.now()) => {
      const cellId = plan.target.cell
      const expiresAt = Date.parse(plan.expiresAt)
      if (!cellId || expiresAt <= now) return
      planCell.set(plan.id, cellId)
      open.set(cellId, expiresAt)
    },
    /**
     * The quorum rejected a plan, or the orchestrator applied it: the cell is free for a new plan,
     * and its readings start over, so the next plan rests on the hive as it is now.
     */
    settled: (planId: string) => {
      const cellId = planCell.get(planId)
      if (!cellId) return
      planCell.delete(planId)
      open.delete(cellId)
      hot.delete(cellId)
      cold.delete(cellId)
    },
    /** The hive's step, the highest of its projects'. */
    step: hiveStep,
    /** The projects above step 0, by app. */
    steps,
    openPlans: () => open.size,
  }
}
