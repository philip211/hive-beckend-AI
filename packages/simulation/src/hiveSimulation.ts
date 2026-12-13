import type {
  CellUpdate,
  HiveCell,
  HiveMessage,
  HiveSignal,
  HiveState,
  LadderStep,
  QuorumCheckKey,
  QuorumCheckState,
  QuorumPlan,
  Breaker,
  ScenarioChapter,
  AppFloor,
  SignalKind,
  ThreatLevel,
} from '@hive/contracts'
import { newEventId, newTraceId, PROTOCOL_VERSION } from '@hive/contracts'
import { createStorageStory } from './storageStory.ts'

/**
 * A scripted hive: the dashboard runs it in the browser when there is no stream,
 * and the hive.stream server (server/) runs the same code for every connected dashboard.
 * It uses nothing from the DOM, so it works in Node and in the browser alike. It follows the architecture document:
 * cells pick up work by reaction threshold (1), instances move between apps on the dance floor (2),
 * and a 136-second scenario plays the other mechanisms in turn so every visual state can be seen and tuned.
 */

type Service = { group: string; tier: HiveCell['tier']; brood: boolean }

const SERVICES: Service[] = [
  { group: 'gateway', tier: 'core', brood: false },
  { group: 'auth', tier: 'core', brood: true },
  { group: 'payments', tier: 'core', brood: true },
  { group: 'users', tier: 'core', brood: true },
  { group: 'realtime', tier: 'core', brood: false },
  { group: 'orders', tier: 'core', brood: false },
  { group: 'catalog', tier: 'core', brood: false },
  { group: 'cache', tier: 'core', brood: false },
  { group: 'ai', tier: 'mantle', brood: false },
  { group: 'analytics', tier: 'mantle', brood: false },
  { group: 'pipeline', tier: 'mantle', brood: false },
  { group: 'notify', tier: 'mantle', brood: false },
]

const APPS = ['SUSHIPAK-OS', 'Мафия']
/** The app that outgrows the shared hive and swarms (12). */
const SWARMING_APP = APPS[1]
const CYCLE_SECONDS = 136
/** A dance on the floor every this many seconds (2). */
const DANCE_SECONDS = 9
/** The swarm moves over this many seconds. */
const SWARM_SECONDS = 8
const SWARM_START = 116
/** How often the scenario position is sent, in seconds; dashboards animate in between. */
const SCENARIO_SECONDS = 1
/** A jump lands just before the chapter, so its first event plays a moment after. */
const JUMP_LEAD = 0.6

/** Chapters of the cycle. Dances (2) and the homeostasis ladder (6) run all the time. */
export const CHAPTERS: ScenarioChapter[] = [
  { at: 6, mechanisms: [3], title: 'Тремор: затор на передаче' },
  { at: 14, mechanisms: [5, 1], title: 'Кворум и выкатка catalog v2.5' },
  { at: 34, mechanisms: [9], title: 'Гигиена: карантин и пересоздание' },
  { at: 42, mechanisms: [8], title: 'Стража и тревога' },
  { at: 58, mechanisms: [10], title: 'Матка молчит, выборы' },
  { at: 70, mechanisms: [7], title: 'Зима: работает только ядро' },
  { at: 86, mechanisms: [4], title: 'Брейкер и стоп-сигнал' },
  { at: 106, mechanisms: [12], title: 'Роение «Мафии»' },
]
const HEARTBEAT_SECONDS = 2
/** Handoff wait above this is a tremble (3). */
const TREMBLE_LIMIT_MS = 500
const QUEENS = ['queen-a', 'queen-b', 'queen-c', 'queen-d']

const between = (min: number, max: number) => min + Math.random() * (max - min)
const clamp01 = (value: number) => Math.min(1, Math.max(0, value))
const pick = <T,>(items: T[]) => items[Math.floor(Math.random() * items.length)]

/** «Мафия» starts slightly heavier, so it is the one that later outgrows the hive. */
const assignApp = () => (Math.random() < 0.56 ? APPS[1] : APPS[0])

const BREAKERS: Breaker[] = [
  { name: 'llm-provider', state: 'closed', fallback: 'кеш ответов' },
  { name: 'psp-acquirer', state: 'closed', fallback: 'очередь платежей' },
]

const createCells = (count: number): HiveCell[] => {
  const perGroup = Math.ceil(count / SERVICES.length)
  return Array.from({ length: count }, (_, i) => {
    // Cells of one service come in a row, so each service gets its own district on the sphere.
    const service = SERVICES[Math.floor(i / perGroup)]
    return {
      id: `cell-${String(i).padStart(4, '0')}`,
      name: `${service.group}-${String((i % perGroup) + 1).padStart(2, '0')}`,
      group: service.group,
      tier: service.tier,
      brood: service.brood,
      app: assignApp(),
      status: 'idle',
      load: 0.1,
      rps: 0,
      threshold: between(0.3, 0.95),
      queueDepth: 0,
      handoffWaitMs: 20,
      version: 'v2.4',
      stage: 'full',
      updatedAt: Date.now(),
    }
  })
}

const countApps = (cells: Iterable<HiveCell>, dances: Map<string, number>): AppFloor[] => {
  const counts = new Map(APPS.map((name) => [name, 0]))
  for (const cell of cells) if (cell.app) counts.set(cell.app, (counts.get(cell.app) ?? 0) + 1)
  return APPS.map((name) => ({ name, instances: counts.get(name) ?? 0, dance: dances.get(name) ?? 0.5 }))
}

const initialHive = (cells: Iterable<HiveCell>, dances: Map<string, number>): HiveState => ({
  mode: 'summer',
  threat: 0,
  ladder: 0,
  queen: { state: 'alive', leader: QUEENS[0], lastHeartbeatAt: Date.now() },
  plan: null,
  apps: countApps(cells, dances),
  breakers: BREAKERS.map((breaker) => ({ ...breaker })),
  swarm: null,
  storage: [],
})

export type HiveSimulation = {
  /** Everything known right now, for a dashboard that just connected. */
  snapshot: () => Extract<HiveMessage, { type: 'snapshot' }>
  /** Where the scenario is, as the stream reports it. */
  scenario: () => Extract<HiveMessage, { type: 'scenario' }>
  /** Calms the hive and plays the scenario from this second of the cycle. */
  jump: (at: number) => void
  /** A person approves or rejects what waits for one; returns why it could not be done, or null. */
  decide: (subject: 'plan' | 'storage', id: string, decision: 'approve' | 'reject') => string | null
  /**
   * The real guard of the server reports a threat it measured itself (8). The hive shows the higher of
   * that and the scenario's own; a rise comes with an alarm and its cause.
   */
  guard: (level: ThreatLevel, cause: string) => void
  stop: () => void
}

export const startHiveSimulation = (count: number, onMessage: (message: HiveMessage) => void, intervalMs = 200): HiveSimulation => {
  const cells = new Map(createCells(count).map((cell) => [cell.id, cell]))
  const dances = new Map(APPS.map((name) => [name, between(0.4, 0.7)]))
  const hive = initialHive(cells.values(), dances)
  const demand = new Map(SERVICES.map((service) => [service.group, between(0.35, 0.55)]))

  let pending = new Map<string, CellUpdate>()
  const started = performance.now()
  /** Scenario time runs ahead of or behind the clock by this much after a jump, in seconds. */
  let offset = 0
  let cycle = -1
  let fired = new Set<number>()
  let lastHeartbeat = -Infinity
  let trembling: string[] = []
  let quarantined: string | null = null
  let lastDance = 0
  let swarmMovers: string[] = []

  /**
   * Chains of decisions: every event of one story (a plan, an outage, an election) shares a trace id,
   * so the journal can show the whole chain from the cause to the last reaction.
   */
  const traces = new Map<string, string>()
  const startChain = (chain: string) => traces.set(chain, newTraceId())
  const traceOf = (chain?: string) => (chain && traces.get(chain)) || newTraceId()

  type SignalOptions = { cellId?: string; cellIds?: string[]; detail?: string; cause?: string; chain?: string }

  const signal = (kind: SignalKind, { chain, ...fields }: SignalOptions = {}) => {
    const message: HiveSignal = { id: newEventId(), traceId: traceOf(chain), kind, at: Date.now() }
    // Only fields that are set: the schema has no room for undefined.
    Object.entries(fields).forEach(([key, value]) => {
      if (value !== undefined) Object.assign(message, { [key]: value })
    })
    onMessage({ type: 'signal', signal: message })
  }

  const setHive = (state: Partial<HiveState>) => {
    Object.assign(hive, state)
    onMessage({ type: 'hive', state })
  }

  // Storage evolution (ADR-0009): the advisor's proposals, played through their checks.
  const storageStory = createStorageStory((storage) => setHive({ storage }))

  /** Threat comes from two places: the scenario's chapter and the server's real guard. */
  let scriptedThreat: ThreatLevel = 0
  let guardThreat: ThreatLevel = 0
  const showThreat = () => {
    const threat = Math.max(scriptedThreat, guardThreat) as ThreatLevel
    if (threat !== hive.threat) setHive({ threat })
  }
  const setScriptedThreat = (level: ThreatLevel) => {
    scriptedThreat = level
    showThreat()
  }

  const change = (id: string, update: Omit<CellUpdate, 'id'>) => {
    const cell = cells.get(id)
    if (!cell) return
    Object.assign(cell, update, { updatedAt: Date.now() })
    pending.set(id, { ...pending.get(id), id, ...update, updatedAt: cell.updatedAt })
  }

  const groupCells = (group: string) => [...cells.values()].filter((cell) => cell.group === group)

  const setCheck = (key: QuorumCheckKey, state: QuorumCheckState) => {
    if (!hive.plan) return
    const plan: QuorumPlan = {
      ...hive.plan,
      checks: hive.plan.checks.map((check) => (check.key === key ? { ...check, state } : check)),
    }
    setHive({ plan })
  }

  const setBreaker = (name: string, state: Breaker['state']) =>
    setHive({ breakers: hive.breakers.map((breaker) => (breaker.name === name ? { ...breaker, state } : breaker)) })

  const refreshApps = () => {
    const swarmed = hive.swarm?.stage === 'settled'
    const apps = countApps(cells.values(), dances).map((app) =>
      swarmed && app.name === hive.swarm?.app ? { ...app, instances: hive.swarm.cells, ownHive: true } : app,
    )
    setHive({ apps })
  }

  /** The machine checks every plan goes through; a class C plan also waits for a person (`human`). */
  const MACHINE_CHECKS: QuorumCheckKey[] = ['policy', 'dry-run', 'reviewer', 'canary']

  const proposePlan = (chain: string, title: string, reason: string, detail: string, rival?: QuorumPlan['rival'], keys = MACHINE_CHECKS) => {
    setHive({
      plan: {
        id: `plan-${cycle}-${title.length}`,
        title,
        reason,
        checks: keys.map((key) => ({ key, state: 'pending' })),
        status: 'voting',
        proposedAt: Date.now(),
        rival,
      },
    })
    signal('plan-proposed', { detail, cause: reason, chain })
  }

  /** Approval passes what was still running, and names the cells the decision reaches, for the pulse from the queen. */
  const approvePlan = (chain: string, detail: string, reach: HiveCell[] = []) => {
    const checks = hive.plan?.checks.length ?? 4
    if (hive.plan) setHive({ plan: { ...hive.plan, status: 'approved', checks: hive.plan.checks.map((check) => ({ ...check, state: 'passed' })) } })
    const cellIds = reach.slice(0, 24).map((cell) => cell.id)
    signal('plan-approved', { detail, cause: `кворум: пройдены ${checks} из ${checks} независимых проверок`, chain, ...(cellIds.length ? { cellIds } : {}) })
  }

  /**
   * (2) The dance floor: a busy instance of the app with the longer dance (more value per unit of latency)
   * recruits idle instances of the other app, mostly from its own service.
   */
  const dance = () => {
    if (hive.mode === 'winter' || hive.swarm) return
    const [first, second] = APPS
    const leader = (dances.get(first) ?? 0) >= (dances.get(second) ?? 0) ? first : second
    const other = leader === first ? second : first
    const all = [...cells.values()]
    const dancer = pick(all.filter((cell) => cell.app === leader && cell.status === 'active'))
    if (!dancer) return
    // The dance is seen by neighbours first: cells next in the list sit next to each other on the sphere.
    const idle = (cell: HiveCell) => cell.app === other && cell.status === 'idle'
    const index = all.indexOf(dancer)
    const nearest = all
      .map((cell, i) => ({ cell, distance: Math.abs(i - index) }))
      .filter(({ cell }) => idle(cell))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 9)
      .map(({ cell }) => cell)
    const recruits = nearest.sort(() => Math.random() - 0.5).slice(0, 3 + Math.floor(Math.random() * 3))
    if (!recruits.length) return
    const cause = `танец ${leader} длиннее: ${(dances.get(leader) ?? 0.5).toFixed(2)} против ${(dances.get(other) ?? 0.5).toFixed(2)} ценности на единицу задержки`
    recruits.forEach((cell) => change(cell.id, { app: leader }))
    // Each recruit makes the leader's dance a little shorter: the floor settles instead of tipping over.
    dances.set(leader, clamp01((dances.get(leader) ?? 0.5) - between(0.06, 0.14)))
    dances.set(other, clamp01((dances.get(other) ?? 0.5) + between(0.04, 0.12)))
    signal('dance', { cellId: dancer.id, detail: leader, cellIds: recruits.map((cell) => cell.id), cause })
    refreshApps()
  }

  const rollout = (stage: 'canary' | 'partial' | 'full') => {
    const catalog = groupCells('catalog')
    const share = stage === 'canary' ? 1 : stage === 'partial' ? Math.ceil(catalog.length / 3) : catalog.length
    catalog.forEach((cell, i) => {
      if (i < share) change(cell.id, { version: 'v2.5', stage })
    })
    const words = { canary: 'тестовый трафик', partial: 'часть трафика', full: 'весь трафик' }
    const causes = {
      canary: 'политика, сухой прогон и второй проверяющий пройдены',
      partial: 'канарейка: за 2,5 с ни одной ошибки, задержка в норме',
      full: 'кворум собран, план принят',
    }
    signal('promoted', { cellId: catalog[0]?.id, detail: words[stage], cause: causes[stage], chain: 'plan' })
  }

  /** The scenario: second of the cycle → what happens. */
  const scenario: [number, () => void][] = [
    ...storageStory.beats,
    [
      0,
      () => {
        // A new cycle: the daughter hive is gone from view and the floor starts mixed again.
        if (cycle === 0) return
        cells.forEach((cell) => change(cell.id, { app: assignApp() }))
        APPS.forEach((name) => dances.set(name, between(0.4, 0.7)))
        swarmMovers = []
        setHive({ swarm: null, breakers: BREAKERS.map((breaker) => ({ ...breaker })) })
        refreshApps()
      },
    ],
    [
      6,
      () => {
        // (3) Tremble: two orders cells wait too long to hand work on.
        demand.set('orders', 0.95)
        trembling = groupCells('orders').slice(2, 4).map((cell) => cell.id)
        startChain('tremble')
        trembling.forEach((id) => {
          const wait = Math.round(between(600, 900))
          change(id, { trembling: true, handoffWaitMs: wait, status: 'active', load: 0.92 })
          signal('tremble', { cellId: id, cause: `ожидание передачи ${wait} мс при пороге ${TREMBLE_LIMIT_MS} мс`, chain: 'tremble' })
        })
      },
    ],
    [
      12,
      () => {
        trembling.forEach((id) => change(id, { trembling: false, handoffWaitMs: 35 }))
        trembling = []
        demand.set('orders', 0.45)
      },
    ],
    [
      14,
      () => {
        // (5) The queen proposes a plan; it goes through four independent checks.
        startChain('plan')
        proposePlan('plan', 'Выкатить catalog v2.5 с кешем выдачи', 'Задержка выдачи каталога выросла на 30% за час', 'catalog v2.5')
      },
    ],
    [16, () => setCheck('policy', 'running')],
    [17.5, () => (setCheck('policy', 'passed'), setCheck('dry-run', 'running'))],
    [20, () => (setCheck('dry-run', 'passed'), setCheck('reviewer', 'running'))],
    [22, () => (setCheck('reviewer', 'passed'), setCheck('canary', 'running'), rollout('canary'))],
    [24.5, () => rollout('partial')],
    [
      27,
      () => {
        approvePlan('plan', 'catalog v2.5', groupCells('catalog'))
        rollout('full')
      },
    ],
    [33, () => setHive({ plan: null })],
    [
      34,
      () => {
        // (9) Hygiene: an analytics cell shows early anomalies and is quarantined.
        const cell = pick(groupCells('analytics').filter((c) => c.status === 'active' || c.status === 'idle'))
        if (!cell) return
        quarantined = cell.id
        change(cell.id, { status: 'quarantine', load: 0, rps: 0, trembling: false })
        startChain('hygiene')
        const errors = between(6, 9).toFixed(1).replace('.', ',')
        const memory = Math.round(between(88, 94))
        signal('quarantine', {
          cellId: cell.id,
          detail: 'рост ошибок и памяти',
          cause: `ошибок ${errors}% и память ${memory}% при норме до 2% и 75%`,
          chain: 'hygiene',
        })
      },
    ],
    [
      38,
      () => {
        if (!quarantined) return
        change(quarantined, { status: 'idle', load: 0.1, respawnedAt: Date.now() })
        signal('respawn', { cellId: quarantined, cause: 'логи сохранены для разбора, сота пересоздана из шаблона', chain: 'hygiene' })
        quarantined = null
      },
    ],
    [42, () => setScriptedThreat(1)],
    [
      44,
      () => {
        startChain('alarm')
        setScriptedThreat(2)
        signal('alarm', { detail: '2', cause: 'аномальных запросов на входе в 6 раз больше обычного', chain: 'alarm' })
      },
    ],
    [50, () => setScriptedThreat(1)],
    [54, () => setScriptedThreat(0)],
    [
      58,
      () => {
        // (10) The queen goes silent; cells keep working on the last approved rules.
        setHive({ queen: { ...hive.queen, state: 'silent' } })
        startChain('queen')
        signal('queen-silent', { cause: `нет пульса ${HEARTBEAT_SECONDS * 3} с, три интервала подряд`, chain: 'queen' })
      },
    ],
    [
      62,
      () =>
        setHive({
          queen: { ...hive.queen, state: 'electing', candidates: QUEENS.filter((q) => q !== hive.queen.leader).slice(0, 3) },
        }),
    ],
    [
      65.5,
      () => {
        const candidates = hive.queen.candidates ?? QUEENS
        const leader = pick(candidates)
        setHive({ queen: { state: 'alive', leader, lastHeartbeatAt: Date.now() } })
        const votes = Math.floor(candidates.length / 2) + 1
        signal('queen-elected', { detail: leader, cause: `большинство резерва: ${votes} из ${candidates.length} голосов`, chain: 'queen' })
      },
    ],
    [
      70,
      () => {
        // (7) Winter: the mantle sleeps, the core keeps working.
        setHive({ mode: 'winter', ladder: 4 })
        startChain('season')
        signal('winter', { cause: 'задержка ядра p99 в 2,4 раза выше цели, лестница дошла до ступени 4', chain: 'season' })
        cells.forEach((cell) => {
          if (cell.tier === 'mantle' && cell.status !== 'offline') change(cell.id, { status: 'asleep', load: 0, rps: 0 })
        })
      },
    ],
    [
      84,
      () => {
        setHive({ mode: 'summer', ladder: 0 })
        signal('spring', { cause: 'SLO ядра держится 14 с, нагрузка ниже порога выхода 60% (вход был на 85%)', chain: 'season' })
        cells.forEach((cell) => {
          if (cell.status === 'asleep') change(cell.id, { status: 'idle', load: 0.1 })
        })
      },
    ],
    [
      86,
      () => {
        // (4) The LLM provider fails: the breaker cuts the path and ai answers from cache.
        const cell = pick(groupCells('ai').filter((c) => c.status === 'active' || c.status === 'idle'))
        setBreaker('llm-provider', 'open')
        // The queen reasons with the same provider: without it she plans from the library of tested templates.
        setHive({ queen: { ...hive.queen, mind: 'library' } })
        startChain('llm')
        signal('breaker-open', { cellId: cell?.id, detail: 'llm-provider', cause: '5 таймаутов подряд по 10 с', chain: 'llm' })
      },
    ],
    [
      88,
      () =>
        // (4) Two plans with close scores compete; the stop signal will silence one of them.
        proposePlan(
          'llm',
          'Включить кеш ответов для ai',
          'Провайдер LLM недоступен, очередь ai растёт',
          'кеш ответов для ai',
          { title: 'Добавить 4 экземпляра ai', state: 'voting' },
        ),
    ],
    [89.5, () => setCheck('policy', 'running')],
    [90.5, () => (setCheck('policy', 'passed'), setCheck('dry-run', 'running'))],
    [
      91.5,
      () => {
        if (!hive.plan?.rival) return
        setHive({ plan: { ...hive.plan, rival: { ...hive.plan.rival, state: 'stopped' } } })
        signal('stop-signal', {
          detail: hive.plan.rival.title,
          cause: `«${hive.plan.title}» первым идёт к кворуму, конкурент отстал`,
          chain: 'llm',
        })
      },
    ],
    [92.5, () => (setCheck('dry-run', 'passed'), setCheck('reviewer', 'running'))],
    [94, () => (setCheck('reviewer', 'passed'), setCheck('canary', 'running'))],
    [96, () => approvePlan('llm', 'кеш ответов для ai', groupCells('ai'))],
    [100, () => (setHive({ plan: null }), setBreaker('llm-provider', 'half-open'))],
    [
      103,
      () => {
        setBreaker('llm-provider', 'closed')
        setHive({ queen: { ...hive.queen, mind: 'model' } })
        signal('breaker-closed', {
          cellId: pick(groupCells('ai'))?.id,
          detail: 'llm-provider',
          cause: 'пробные запросы прошли: 20 из 20 без ошибок',
          chain: 'llm',
        })
      },
    ],
    [
      106,
      () => {
        // (12) One app takes most of the load and crowds its neighbours: the hive proposes a swarm.
        const share = Math.round(((hive.apps.find((app) => app.name === SWARMING_APP)?.instances ?? 0) / cells.size) * 100)
        startChain('swarm')
        proposePlan(
          'swarm',
          `Роение: выделить «${SWARMING_APP}» в отдельный улей`,
          `«${SWARMING_APP}» занимает ${share}% экземпляров и тормозит соседей`,
          `роение «${SWARMING_APP}»`,
          undefined,
          // Moving an app into its own hive cannot be undone: class C, a person confirms.
          [...MACHINE_CHECKS, 'human'],
        )
      },
    ],
    [107, () => setCheck('policy', 'running')],
    [108, () => (setCheck('policy', 'passed'), setCheck('dry-run', 'running'))],
    [109, () => (setCheck('dry-run', 'passed'), setCheck('reviewer', 'running'))],
    [110, () => (setCheck('reviewer', 'passed'), setCheck('canary', 'running'))],
    [111, () => (setCheck('canary', 'passed'), setCheck('human', 'running'))],
    [
      SWARM_START,
      () => {
        approvePlan('swarm', `роение «${SWARMING_APP}»`, [...cells.values()].filter((cell) => cell.app === SWARMING_APP))
        swarmMovers = [...cells.values()].filter((cell) => cell.app === SWARMING_APP).map((cell) => cell.id)
        setHive({ swarm: { app: SWARMING_APP, stage: 'migrating', progress: 0, cells: swarmMovers.length } })
        signal('swarm-started', { detail: SWARMING_APP, cause: `кворум собран, переезжают ${swarmMovers.length} экземпляров`, chain: 'swarm' })
      },
    ],
    [121, () => setHive({ plan: null })],
    [
      SWARM_START + SWARM_SECONDS,
      () => {
        if (!hive.swarm) return
        // Whatever is left moves in one go; the freed instances go back to the remaining app.
        swarmMovers.forEach((id) => change(id, { app: APPS[0] }))
        swarmMovers = []
        setHive({ swarm: { ...hive.swarm, stage: 'settled', progress: 1 } })
        signal('swarm-settled', { detail: SWARMING_APP, cause: 'данные и трафик перенесены полностью', chain: 'swarm' })
        refreshApps()
      },
    ],
  ]

  /** While the swarm moves, its instances leave the shared hive in step with the progress. */
  const migrate = (second: number) => {
    if (hive.swarm?.stage !== 'migrating') return
    const progress = clamp01((second - SWARM_START) / SWARM_SECONDS)
    if (progress - hive.swarm.progress < 0.04) return
    const total = hive.swarm.cells
    const leaving = Math.floor(total * progress) - (total - swarmMovers.length)
    swarmMovers.splice(0, Math.max(0, leaving)).forEach((id) => change(id, { app: APPS[0] }))
    setHive({ swarm: { ...hive.swarm, progress } })
    refreshApps()
  }

  /** Background life: demand drifts per service, cells react by threshold (1). */
  const live = () => {
    demand.forEach((value, group) => {
      const surge = Math.random() < 0.01 ? between(0.2, 0.4) : 0
      demand.set(group, clamp01(value + between(-0.025, 0.025) + surge - (value - 0.45) * 0.03))
    })

    cells.forEach((cell) => {
      if (cell.status === 'quarantine' || cell.status === 'asleep' || cell.trembling) return
      if (cell.status === 'error') {
        if (Math.random() < 0.015) change(cell.id, { status: 'idle', load: 0.1 })
        return
      }
      if (cell.status === 'offline') {
        if (Math.random() < 0.03) change(cell.id, { status: 'idle', load: 0 })
        return
      }
      if (Math.random() < 0.00001) return change(cell.id, { status: 'error' })
      if (Math.random() < 0.000001) return change(cell.id, { status: 'offline', load: 0, rps: 0 })
      if (Math.random() > 0.15) return

      // Every cell of a service sees the same queue (1); cells differ only by their own threshold.
      const queueDepth = demand.get(cell.group) ?? 0.5
      const threshold = cell.threshold ?? 0.5
      const active = queueDepth > threshold
      const load = active ? clamp01(0.45 + (queueDepth - threshold) * 1.4 + between(-0.05, 0.05)) : between(0.04, 0.25)
      change(cell.id, {
        queueDepth,
        load,
        status: active ? 'active' : 'idle',
        rps: Math.round(load * 1200),
        handoffWaitMs: Math.round(8 + load * 60 + between(0, 10)),
      })
    })

    if (hive.mode === 'summer') {
      const average = [...demand.values()].reduce((sum, value) => sum + value, 0) / demand.size
      const ladder = Math.max(0, Math.min(3, Math.floor((average - 0.5) / 0.08))) as LadderStep
      if (ladder !== hive.ladder) setHive({ ladder })
    }
  }

  const snapshot = (): Extract<HiveMessage, { type: 'snapshot' }> => ({
    type: 'snapshot',
    protocol: PROTOCOL_VERSION,
    cells: [...cells.values()].map((cell) => ({ ...cell })),
    hive: structuredClone(hive),
  })

  onMessage(snapshot())

  const scenarioTime = () => (performance.now() - started) / 1000 + offset
  const secondOfCycle = () => scenarioTime() - Math.max(0, cycle) * CYCLE_SECONDS

  const scenarioMessage = (controllable = true): Extract<HiveMessage, { type: 'scenario' }> => ({
    type: 'scenario',
    scenario: { cycleSeconds: CYCLE_SECONDS, second: Math.max(0, secondOfCycle()), chapters: CHAPTERS, controllable },
  })

  /** Back to an ordinary summer day: whatever a chapter left behind is undone. */
  const calm = () => {
    trembling.forEach((id) => change(id, { trembling: false, handoffWaitMs: 35 }))
    trembling = []
    demand.set('orders', 0.45)
    quarantined = null
    cells.forEach((cell) => {
      if (cell.status === 'asleep' || cell.status === 'quarantine') change(cell.id, { status: 'idle', load: 0.1 })
    })
    const swarmed = !!hive.swarm
    swarmMovers = []
    scriptedThreat = 0
    setHive({
      mode: 'summer',
      threat: guardThreat,
      ladder: 0,
      queen: { state: 'alive', leader: hive.queen.leader, lastHeartbeatAt: Date.now() },
      plan: null,
      breakers: BREAKERS.map((breaker) => ({ ...breaker })),
      swarm: null,
    })
    storageStory.reset()
    if (swarmed) {
      cells.forEach((cell) => change(cell.id, { app: assignApp() }))
      refreshApps()
    }
  }

  const jump = (at: number) => {
    const target = Math.min(CYCLE_SECONDS - 1, Math.max(0, at - JUMP_LEAD))
    calm()
    const clock = (performance.now() - started) / 1000
    offset = Math.max(0, cycle) * CYCLE_SECONDS + target - clock
    // Everything before the target counts as played; everything after plays again.
    fired = new Set(scenario.flatMap(([moment], index) => (moment < target ? [index] : [])))
    onMessage(scenarioMessage())
  }

  let lastScenario = -Infinity

  const timer = setInterval(() => {
    const elapsed = (performance.now() - started) / 1000
    const thisCycle = Math.floor(scenarioTime() / CYCLE_SECONDS)
    if (thisCycle !== cycle) {
      cycle = thisCycle
      fired = new Set()
    }
    const second = secondOfCycle()
    scenario.forEach(([at, run], index) => {
      if (second >= at && !fired.has(index)) {
        fired.add(index)
        run()
      }
    })

    if (elapsed - lastDance >= DANCE_SECONDS) {
      lastDance = elapsed
      dance()
    }
    migrate(second)

    if (hive.queen.state === 'alive' && elapsed - lastHeartbeat >= HEARTBEAT_SECONDS) {
      lastHeartbeat = elapsed
      hive.queen.lastHeartbeatAt = Date.now()
      signal('queen-heartbeat', { detail: hive.queen.leader })
    }

    live()

    if (elapsed - lastScenario >= SCENARIO_SECONDS) {
      lastScenario = elapsed
      onMessage(scenarioMessage())
    }

    if (pending.size) {
      onMessage({ type: 'update', cells: [...pending.values()] })
      pending = new Map()
    }
  }, intervalMs)

  const guard = (level: ThreatLevel, cause: string) => {
    const rising = level > guardThreat
    guardThreat = level
    if (rising) startChain('guard')
    showThreat()
    if (rising && level >= hive.threat) signal('alarm', { detail: String(level), cause, chain: 'guard' })
  }

  /**
   * A person's decision (1.5). Approving the queen's plan passes the human check, and the script goes on
   * to apply it. The script cannot branch, so a plan it has already written cannot be rejected: the answer
   * says so. Storage changes waiting for a person are applied or rejected for real.
   */
  const decide = (subject: 'plan' | 'storage', id: string, decision: 'approve' | 'reject'): string | null => {
    if (subject === 'storage') return storageStory.decide(id, decision) ? null : 'изменение уже не ждёт решения'
    if (!hive.plan || hive.plan.id !== id || !hive.plan.checks.some((check) => check.key === 'human' && check.state === 'running')) return 'план уже не ждёт решения'
    if (decision === 'reject') return 'в демо-сценарии этот план записан заранее, отклонить его нельзя'
    setCheck('human', 'passed')
    return null
  }

  return { snapshot, scenario: scenarioMessage, jump, guard, decide, stop: () => clearInterval(timer) }
}
