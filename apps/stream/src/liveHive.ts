import {
  cellMajor,
  cellName,
  PROTOCOL_VERSION,
  newEventId,
  newTraceId,
  planRisk,
  QUEEN_SILENT_AFTER_MS,
  vitalsLoad,
  vitalsRate,
  type LadderStep,
  type Plan,
  type QuorumPlan,
  type SignalKind,
  type CellEvent,
  type CellEventKind,
  type CellManifest,
  type CellUpdate,
  type CellVitals,
  type HiveCell,
  type HiveMessage,
  type HiveState,
  type IndexTrial,
  type PlannerEstimate,
  type StorageSnapshot,
  type BackupState,
  type AppClients,
  type EntranceClients,
} from '@hive/contracts'
import { createFeedHub } from '@hive/simulation'
import { createHash } from 'node:crypto'
import { createStorageAdvice } from './storageAdvice.ts'
import { createStoragePlans } from './storagePlans.ts'

/**
 * The live hive: real cells as their signal vectors describe them. Every field on the sphere comes
 * from a CellVitals or a cell's registered manifest; what the hive does not measure yet is left
 * out rather than made up, so the console shows the gaps instead of hiding them:
 *
 * - no reaction threshold or queue share: CellVitals carries an absolute queue, the sphere needs 0–1;
 * - requests per second only from cells that report their window (cell-kit does);
 * - the queen, the ladder and plans only once a queen beats (apps/queen); no dance or breakers yet;
 * - a plan's checks follow the quorum's votes (apps/quorum), then the orchestrator's report (apps/orchestrator).
 */

/** A decided plan stays on screen this long, then makes room for the next one. */
export const DECIDED_PLAN_SHOWN_MS = 120_000

/** Handoff wait above this is a tremble (3); the same limit cell-kit's reportHandoff uses. */
export const TREMBLE_LIMIT_MS = 250
/** Cells report every 5 s: three missed vectors and the cell is offline. */
export const OFFLINE_AFTER_MS = 15_000
/** HIVE_VITALS keeps a vector for a minute; a cell silent that long has left the hive. */
export const FORGET_AFTER_MS = 60_000

const sphereId = (vitals: Pick<CellVitals, 'cellId' | 'instance'>) => `${vitals.cellId}/${vitals.instance}`

/** `letok.orders.v1` → app `letok`, cell `orders`, without a manifest. */
const partsOf = (cellId: string) => {
  const [app = 'unknown', cell = cellId] = cellId.split('.')
  return { app, cell }
}

const statusOf = (vitals: CellVitals, manifest: CellManifest | undefined): HiveCell['status'] => {
  switch (vitals.state) {
    case 'quarantine':
      return 'quarantine'
    case 'stopped':
      return 'offline'
    case 'active':
      if (manifest && vitals.errorRate > manifest.slo.errorRate) return 'error'
      // A cell that did nothing in the whole window is waiting for work, whatever its lifecycle state
      // says. Requests last milliseconds, so inFlight alone, a snapshot every 5 s, would almost never see them.
      return vitals.load.inFlight > 0 || (vitals.operations ?? 0) > 0 ? 'active' : 'idle'
    default:
      // starting, warming, canary, draining: alive but not taking a full share of work
      return 'idle'
  }
}

/** One instance as the sphere draws it, from its latest vector and, if it registered, its manifest. */
export const sphereCellOf = (vitals: CellVitals, manifest: CellManifest | undefined): HiveCell => {
  const { app, cell } = manifest ? { app: manifest.app, cell: cellName(manifest) } : partsOf(vitals.cellId)
  return {
    id: sphereId(vitals),
    name: `${cell}-${vitals.instance.slice(0, 6)}`,
    group: cell,
    app,
    status: statusOf(vitals, manifest),
    load: vitalsLoad(vitals),
    ...(vitalsRate(vitals) === undefined ? {} : { rps: vitalsRate(vitals) }),
    // Core and system cells always work; only mantle sleeps in winter (7).
    tier: manifest && manifest.class !== 'mantle' ? 'core' : 'mantle',
    brood: manifest?.data.personalData ?? false,
    handoffWaitMs: vitals.handoffWaitMs,
    trembling: vitals.handoffWaitMs > TREMBLE_LIMIT_MS,
    version: manifest ? `v${cellMajor(manifest)}` : undefined,
    stage: vitals.state === 'canary' ? 'canary' : 'full',
    updatedAt: Date.parse(vitals.ts),
  }
}

/** Fields of `next` that differ from `previous`; the id always. */
const diff = (previous: HiveCell, next: HiveCell): CellUpdate | null => {
  const update: CellUpdate = { id: next.id }
  let changed = false
  for (const key of Object.keys(next) as (keyof HiveCell)[]) {
    if (key === 'id' || previous[key] === next[key]) continue
    ;(update as Record<string, unknown>)[key] = next[key]
    changed = true
  }
  return changed ? update : null
}

const percent = (share: number) => `${Math.round(share * 100)}%`

/** A real vector in one terminal line: only what the cell measured. */
export const liveVitalsSummary = (vitals: CellVitals) =>
  [
    `в работе ${vitals.load.inFlight} из ${vitals.load.capacity}`,
    `очередь ${vitals.queueDepth}`,
    `ожидание ${Math.round(vitals.handoffWaitMs)} мс`,
    `p95 ${Math.round(vitals.latencyMs.p95)} мс`,
    `ошибки ${(vitals.errorRate * 100).toFixed(1).replace('.', ',')}%`,
    `цикл ${Math.round(vitals.eventLoopLagMs)} мс`,
    `память ${Math.round(vitals.memoryMb)} МБ`,
    vitals.deniedActions > 0 && `отказано в действиях: ${vitals.deniedActions}`,
  ]
    .filter(Boolean)
    .join('  ')

/** How the stream reads a change of status, from the vector that caused it. */
const statusLine = (before: HiveCell['status'], after: HiveCell, vitals: CellVitals): { kind: CellEventKind; summary: string } | null => {
  if (before === after.status) return null
  switch (after.status) {
    case 'active':
      return { kind: 'lifecycle', summary: `взялась за работу: в работе ${vitals.load.inFlight} из ${vitals.load.capacity}` }
    case 'idle':
      return { kind: 'lifecycle', summary: vitals.state === 'active' ? 'ждёт работы: ничего не в работе' : `состояние ${vitals.state}` }
    case 'error':
      return { kind: 'error', summary: `ошибки ${percent(vitals.errorRate)} выше SLO` }
    case 'quarantine':
      return { kind: 'lifecycle', summary: 'на карантине' }
    case 'offline':
      return { kind: 'lifecycle', summary: 'остановилась' }
    default:
      return null
  }
}

/** A vote's reason as a sentence of its own: capital first letter, a full stop at the end. */
/**
 * The id of a signal the bus can replay: the same plan's verdict gets the same id after a restart of
 * the stream, so the history (which keeps events by id) records it once.
 */
const stableId = (key: string, length = 16) => createHash('sha256').update(key).digest('hex').slice(0, length)

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/.test(text) ? '' : '.'}`

/** A plan's title for a person, from its first operation; anything else falls back to its first sentence. */
export const planTitle = (plan: Plan) => {
  const [first] = plan.ops
  const cell = first.target.split('.')[1] ?? first.target
  if (first.op === 'scale-instances' && typeof first.params.from === 'number' && typeof first.params.to === 'number') {
    return `${cell}: ${first.params.to > first.params.from ? 'добавить' : 'убрать'} экземпляр, ${first.params.from} → ${first.params.to}`
  }
  return plan.explanation.split(/[.:]/)[0] ?? plan.explanation
}

export type LiveHive = ReturnType<typeof createLiveHive>

export const createLiveHive = (emit: (message: HiveMessage) => void, startedAt = Date.now()) => {
  const manifests = new Map<string, CellManifest>()
  const cells = new Map<string, { cell: HiveCell; vitals: CellVitals; seenAt: number }>()
  /** The event feed of every instance: the CloudEvents it published, plus what the stream concluded. */
  const feed = createFeedHub()
  const line = (cellId: string, kind: CellEventKind, summary: string, origin: CellEvent['origin'], envelope: unknown, at: number, id = newEventId()) =>
    feed.push(cellId, { id, at, kind, summary, origin, envelope })
  const eventId = (envelope: unknown) => {
    const id = (envelope as { id?: unknown } | null)?.id
    return typeof id === 'string' && id ? id : newEventId()
  }

  const apps = (): HiveState['apps'] => {
    const counts = new Map<string, number>()
    for (const { cell } of cells.values()) if (cell.app) counts.set(cell.app, (counts.get(cell.app) ?? 0) + 1)
    return [...counts].map(([name, instances]) => ({ name, instances, dance: 0 }))
  }

  /** Until a queen beats she is honestly silent; the ladder and plan are hers, so they wait for her. */
  let queen: HiveState['queen'] = { state: 'silent', leader: 'ещё нет', lastHeartbeatAt: startedAt }
  let ladder: LadderStep = 0
  let ladders: Record<string, LadderStep> = {}
  /** The entrance's latest report per project. */
  let clients: Record<string, AppClients> = {}
  /**
   * Open plans, with when each leaves and the queen's own words, which every vote is added to. The
   * protocol shows one: the plan that waits for a person comes first, so two cells planning at once
   * never hide a decision behind a plan that needs none.
   */
  type LivePlan = QuorumPlan & { expiresAt: number; explanation: string; traceId: string }
  const plans = new Map<string, LivePlan>()
  const waitsForPerson = (entry: LivePlan) => entry.status === 'voting' && entry.checks.some((check) => check.key === 'human' && check.state === 'running')
  const onScreen = () => {
    // the map keeps plans in the order they last changed: the newest news first
    const open = [...plans.values()].reverse()
    return open.find(waitsForPerson) ?? open.find((entry) => entry.status === 'voting') ?? open[0] ?? null
  }
  /** Every signal carries a trace (protocol 1.1); a plan's signals share one, from proposal to application. */
  const signal = (kind: SignalKind, at: number, detail?: string, cause?: string, traceId = newTraceId(), id = newEventId()) =>
    emit({ type: 'signal', signal: { id, traceId, kind, at, ...(detail ? { detail } : {}), ...(cause ? { cause } : {}) } })
  const shownPlan = (): QuorumPlan | null => {
    const plan = onScreen()
    if (!plan) return null
    const { expiresAt: _, explanation: __, traceId: ___, ...rest } = plan
    return rest
  }
  /** Keeps a plan's new state and shows whichever plan is on screen now. */
  const putPlan = (next: LivePlan) => {
    plans.delete(next.id)
    plans.set(next.id, next)
    emit({ type: 'hive', state: { plan: shownPlan() } })
  }

  /** Hive-wide state as far as it is known. */
  const storage = createStorageAdvice()
  const storagePlans = createStoragePlans()
  /** Live index plans first by time, with the advice for everything the live hive cannot apply. */
  const storageList = () => [...storagePlans.list(), ...storage.list()].sort((a, b) => b.proposedAt - a.proposedAt)
  const showStorage = () => emit({ type: 'hive', state: { storage: storageList() } })
  /** The keeper's latest report (slice 3); none until a keeper runs. */
  let backups: BackupState | null = null
  const hive = (): HiveState => ({
    mode: 'summer',
    threat: 0,
    ladder,
    ladders,
    queen,
    plan: shownPlan(),
    apps: apps(),
    breakers: [],
    swarm: null,
    ...(storageList().length ? { storage: storageList() } : {}),
    ...(backups ? { backups } : {}),
    ...(Object.keys(clients).length ? { clients } : {}),
  })

  const put = (vitals: CellVitals, now: number) => {
    const next = sphereCellOf(vitals, manifests.get(vitals.cellId))
    const known = cells.get(next.id)
    cells.set(next.id, { cell: next, vitals, seenAt: now })
    if (!known) {
      line(next.id, 'lifecycle', 'первый сигнальный вектор: сота в улье', 'stream', { cell: next }, now)
      emit({ type: 'update', cells: [next] })
      emit({ type: 'hive', state: { apps: apps() } })
      return
    }
    const status = statusLine(known.cell.status, next, vitals)
    if (status) line(next.id, status.kind, status.summary, 'stream', { before: known.cell.status, cell: next }, now)
    const update = diff(known.cell, next)
    if (update) emit({ type: 'update', cells: [update] })
  }

  return {
    /**
     * hive.sys.cell.register: remember the manifest and redraw the cell's instances with it. With the
     * registering instance and its CloudEvent, the registration becomes a line of that instance's feed.
     */
    register: (manifest: CellManifest, now = Date.now(), source?: { instance: string; envelope: unknown }) => {
      manifests.set(manifest.id, manifest)
      if (source) {
        const id = sphereId({ cellId: manifest.id, instance: source.instance })
        line(id, 'lifecycle', `зарегистрировала манифест ${manifest.id}, класс ${manifest.class}`, 'bus', source.envelope, now, eventId(source.envelope))
      }
      for (const { vitals } of [...cells.values()].filter(({ vitals }) => vitals.cellId === manifest.id)) put(vitals, now)
    },

    /** hive.sys.cell.vitals.<cellId>: the latest signal vector of one instance, and its CloudEvent if there is one. */
    vitals: (vitals: CellVitals, now = Date.now(), envelope: unknown = vitals) => {
      put(vitals, now)
      line(sphereId(vitals), 'vitals', liveVitalsSummary(vitals), 'bus', envelope, Date.parse(vitals.ts) || now, eventId(envelope))
    },

    /** The feed of one instance: its recent lines at once, then each new one. */
    watch: feed.watch,

    /**
     * hive.sys.queen.heartbeat: control works. A beat older than the silence limit (a replay after a
     * restart) does not wake her; a new leader is an election the console shows.
     */
    queenBeat: ({ leader, term }: { leader: string; term: number }, at: number, now = Date.now()) => {
      if (now - at > QUEEN_SILENT_AFTER_MS) return
      const before = queen
      queen = { state: 'alive', leader, lastHeartbeatAt: at, mind: 'library' }
      const elected = before.leader !== leader
      emit({ type: 'hive', state: { queen } })
      if (elected) signal('queen-elected', at, `матка ${leader}, срок ${term}`, before.state === 'alive' ? `прежняя матка ${before.leader} уступила` : undefined, undefined, stableId(`queen-elected:${leader}:${term}`))
      else if (before.state !== 'alive') signal('queen-elected', at, `матка ${leader} снова на связи`)
      signal('queen-heartbeat', at)
    },

    /** hive.sys.entrance.clients.<app>: who comes to the project, and which versions its contract breaks. */
    clients: (report: EntranceClients) => {
      const next: AppClients = {
        active: report.active,
        sessions: report.sessions,
        hellos: report.hellos,
        refused: Object.values(report.refused).reduce((sum, count) => sum + count, 0),
        versions: report.versions.length,
        broken: report.versions.filter((version) => version.status === 'breaks').map(({ platform, appVersion, sessions, breaks }) => ({ platform, appVersion, sessions, breaks })),
      }
      if (JSON.stringify(next) === JSON.stringify(clients[report.app])) return
      clients = { ...clients, [report.app]: next }
      emit({ type: 'hive', state: { clients } })
    },

    /** hive.sys.homeostasis.step: the queen moved the ladder. The protocol has no signal for it: the state is enough. */
    homeostasis: ({ step, apps }: { step: LadderStep; apps?: Record<string, LadderStep> }) => {
      const next = apps ?? ladders
      if (step === ladder && JSON.stringify(next) === JSON.stringify(ladders)) return
      ladder = step
      ladders = next
      emit({ type: 'hive', state: { ladder, ladders } })
    },

    /**
     * hive.sys.plan.proposed: a plan waits for the quorum; its first check is running. An expired plan
     * (a replay) is not shown at all.
     */
    planProposed: (proposed: Plan, now = Date.now()) => {
      const expiresAt = Date.parse(proposed.expiresAt)
      if (expiresAt <= now) return
      const risk = planRisk(proposed)
      const keys: QuorumPlan['checks'][number]['key'][] = ['policy', 'dry-run', 'reviewer', ...(risk === 'A' ? [] : ['canary' as const]), ...(risk === 'C' ? ['human' as const] : [])]
      const plan: LivePlan = {
        id: proposed.id,
        title: planTitle(proposed),
        reason: proposed.explanation,
        checks: keys.map((key, index) => ({ key, state: index === 0 ? 'running' : 'pending' })),
        status: 'voting',
        proposedAt: Date.parse(proposed.createdAt),
        expiresAt,
        explanation: proposed.explanation,
        traceId: stableId(`plan:${proposed.id}`, 32),
      }
      putPlan(plan)
      if (storagePlans.proposed(proposed, now)) showStorage()
      signal('plan-proposed', plan.proposedAt, plan.title, proposed.explanation, plan.traceId, stableId(`plan-proposed:${proposed.id}`))
    },

    /** hive.sys.plan.voted: one check finished; a passed check hands over to the next one. */
    planVoted: ({ planId, check, passed, reason, checks: named }: { planId: string; check: QuorumPlan['checks'][number]['key']; passed: boolean; reason: string; checks?: QuorumPlan['checks'][number]['key'][] }) => {
      let plan = plans.get(planId)
      if (!plan) return
      // The quorum's own list replaces the one guessed from the plan: it may have raised the class.
      const known = plan
      const listed = named ? named.map((key) => known.checks.find((entry) => entry.key === key) ?? { key, state: 'pending' as const }) : plan.checks
      const checks = listed.map((entry) => (entry.key === check ? { ...entry, state: passed ? ('passed' as const) : ('failed' as const) } : entry))
      const next = passed ? checks.findIndex((entry) => entry.state === 'pending') : -1
      if (next >= 0) checks[next] = { ...checks[next]!, state: 'running' }
      plan = { ...plan, checks, reason: `${plan.explanation} ${sentence(reason)}` }
      putPlan(plan)
      if (storagePlans.voted({ planId, check, passed, ...(named ? { checks: named } : {}) })) showStorage()
    },

    /** hive.sys.plan.approved / rejected: the quorum's verdict. A rejected plan stays on screen a while, then leaves. */
    planDecided: (planId: string, approved: boolean, at = Date.now(), reason?: string) => {
      if (storagePlans.decided(planId, approved, at, reason)) showStorage()
      let plan = plans.get(planId)
      if (!plan) return
      plan = {
        ...plan,
        status: approved ? 'approved' : 'rejected',
        ...(approved ? { checks: plan.checks.map((entry) => ({ ...entry, state: 'passed' as const })) } : {}),
        ...(approved ? {} : { expiresAt: Math.min(plan.expiresAt, at + DECIDED_PLAN_SHOWN_MS) }),
        ...(reason ? { reason: `${plan.explanation} ${sentence(reason)}` } : {}),
      }
      putPlan(plan)
      const verdict = approved ? 'plan-approved' : 'plan-rejected'
      signal(verdict, at, plan.title, reason, plan.traceId, stableId(`${verdict}:${planId}`))
    },

    /** hive.sys.plan.canary-started: the orchestrator's canary runs (or could not start); the card says where. */
    planCanary: ({ planId, started, reason }: { planId: string; started: boolean; reason: string }) => {
      let plan = plans.get(planId)
      if (!plan) return
      // the reason starts with a cell's name, which keeps its case
      plan = { ...plan, reason: `${plan.explanation} ${started ? 'Канарейка' : 'Канарейка не запустилась'}: ${reason}${/[.!?]$/.test(reason) ? '' : '.'}` }
      putPlan(plan)
    },

    /** hive.sys.plan.trialed: the planner asked and the masked copy of an index plan measured; the card says what they found. */
    planTrialed: ({ planId, ran, reason, measured, planner }: { planId: string; ran: boolean; reason: string; measured?: IndexTrial; planner?: PlannerEstimate }) => {
      if (storagePlans.trialed({ planId, ...(measured ? { measured } : {}), ...(planner ? { planner } : {}) })) showStorage()
      const plan = plans.get(planId)
      if (!plan) return
      putPlan({ ...plan, reason: `${plan.explanation} ${ran ? 'Проверка' : 'Проверка не прошла'}: ${reason}${/[.!?]$/.test(reason) ? '' : '.'}` })
    },

    /** hive.sys.plan.revert: the quorum asks for an applied index to be undone. */
    planRevert: ({ planId, reason }: { planId: string; reason: string }) => {
      if (storagePlans.revert({ planId, reason })) showStorage()
    },

    /** hive.sys.plan.reverted: the orchestrator undid the plan, or says why it could not. */
    planReverted: ({ planId, reverted, reason }: { planId: string; reverted: boolean; reason: string }, at = Date.now()) => {
      if (storagePlans.reverted({ planId, reverted, reason }, at)) showStorage()
      if (!reverted) return
      const title = storagePlans.list().find((change) => change.id === planId)?.title ?? plans.get(planId)?.title ?? planId
      signal('plan-reverted', at, title, reason, stableId(`plan:${planId}`, 32), stableId(`plan-reverted:${planId}`))
    },

    /** Whether this plan waits for a person now: only then may the console decide it. */
    waitsForPerson: (planId: string) => {
      const plan = plans.get(planId)
      return !!plan && waitsForPerson(plan)
    },

    /** hive.sys.plan.verified: the quorum measured a forecast; the queen's record is made of these. */
    /** hive.sys.storage.snapshot.<app>: the collector's reading; the advice changes only when a rule says something new. */
    /** The keeper's state of the backups: replaces the last one, every dashboard gets it at once. */
    backupState: (state: BackupState) => {
      backups = state
      emit({ type: 'hive', state: { backups } })
    },

    storageSnapshot: (snapshot: StorageSnapshot) => {
      if (storage.snapshot(snapshot)) showStorage()
    },

    forecastChecked: ({ planId, cameTrue, reason, metric, actual }: { planId: string; cameTrue: boolean; reason: string; metric?: string; actual?: number }, at = Date.now()) => {
      if (metric !== undefined && actual !== undefined && storagePlans.verified({ planId, metric, actual })) showStorage()
      signal('forecast-checked', at, reason, cameTrue ? 'прогноз сбылся' : 'прогноз не сбылся: доверие к матке падает', stableId(`plan:${planId}`, 32), stableId(`forecast-checked:${planId}`))
    },

    /** hive.sys.guard.anomaly (ADR-0010): what the guard saw in pollen, and the rule it set if it set one. */
    guardAnomaly: ({ id, explanation, rule }: { id: string; explanation: string; rule?: string }, at = Date.now()) => {
      // the audit replays a year of them on start: only the last ten minutes are news
      if (at < Date.now() - 10 * 60_000) return
      signal('anomaly', at, explanation, rule ? `стража поставила правило ${rule}` : 'стража отметила, правило не ставила', stableId(`anomaly:${id}`, 32), stableId(`anomaly:${id}`))
    },

    /** hive.sys.plan.applied: the orchestrator's report. Applied or rolled back, the plan is done and leaves after a while. */
    planApplied: ({ planId, rolledBack, reason }: { planId: string; rolledBack: boolean; reason?: string }, at = Date.now()) => {
      if (storagePlans.applied({ planId, rolledBack, ...(reason ? { reason } : {}) }, at)) showStorage()
      let plan = plans.get(planId)
      if (!plan) return
      const outcome = reason ? sentence(reason) : rolledBack ? 'Не применён.' : 'Применён.'
      plan = { ...plan, reason: `${plan.explanation} ${outcome}`, expiresAt: Math.min(plan.expiresAt, at + DECIDED_PLAN_SHOWN_MS) }
      putPlan(plan)
      const id = stableId(`plan-applied:${planId}`)
      if (rolledBack) signal('plan-rejected', at, `${plan.title}: не применён`, reason, plan.traceId, id)
      else signal('plan-applied', at, plan.title, reason, plan.traceId, id)
    },

    /** Marks silent cells offline and forgets the ones gone for a minute; notices a silent queen and an expired plan. */
    sweep: (now = Date.now()) => {
      if (queen.state === 'alive' && now - queen.lastHeartbeatAt > QUEEN_SILENT_AFTER_MS) {
        queen = { ...queen, state: 'silent' }
        emit({ type: 'hive', state: { queen } })
        signal('queen-silent', now, `матка ${queen.leader}`, `нет сердцебиения ${Math.round((now - queen.lastHeartbeatAt) / 1000)} с`)
      }
      if (storagePlans.sweep(now)) showStorage()
      const expired = [...plans.values()].filter((entry) => entry.expiresAt <= now)
      if (expired.length) {
        expired.forEach((entry) => plans.delete(entry.id))
        emit({ type: 'hive', state: { plan: shownPlan() } })
      }
      const gone: string[] = []
      for (const [id, entry] of cells) {
        const silence = now - entry.seenAt
        if (silence > FORGET_AFTER_MS) gone.push(id)
        else if (silence > OFFLINE_AFTER_MS && entry.cell.status !== 'offline') {
          entry.cell = { ...entry.cell, status: 'offline', load: 0 }
          line(id, 'lifecycle', `молчит ${Math.round(silence / 1000)} с: считаем недоступной`, 'stream', { silenceMs: silence }, now)
          emit({ type: 'update', cells: [{ id, status: 'offline', load: 0 }] })
        }
      }
      if (!gone.length) return
      gone.forEach((id) => {
        line(id, 'lifecycle', 'молчит больше минуты: ушла из улья', 'stream', { silenceMs: now - (cells.get(id)?.seenAt ?? now) }, now)
        feed.forget(id)
        cells.delete(id)
      })
      emit({ type: 'remove', ids: gone })
      emit({ type: 'hive', state: { apps: apps() } })
    },

    snapshot: (): Extract<HiveMessage, { type: 'snapshot' }> => ({
      type: 'snapshot',
      protocol: PROTOCOL_VERSION,
      cells: [...cells.values()].map(({ cell }) => ({ ...cell })),
      hive: hive(),
    }),

    size: () => cells.size,
  }
}
