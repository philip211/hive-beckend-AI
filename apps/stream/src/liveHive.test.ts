import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import type { CellEvent, CellManifest, CellVitals, HiveMessage, HiveSignal, Plan } from '@hive/contracts'
import { checkMessage } from '@hive/contracts/validate'
import { createHiveServer, STREAM_PATH, type HiveServer } from './hiveServer.ts'
import { createLiveHive, DECIDED_PLAN_SHOWN_MS, FORGET_AFTER_MS, OFFLINE_AFTER_MS, sphereCellOf, type LiveHive } from './liveHive.ts'

const orders: CellManifest = {
  apiVersion: 'hive/v1',
  kind: 'Cell',
  id: 'letok.orders.v1',
  template: { name: 'node-cell', version: '0.1.0', digest: `sha256:${'a'.repeat(64)}` },
  app: 'letok',
  role: 'logic',
  class: 'core',
  provides: [],
  consumes: [],
  emits: [{ subject: 'app.letok.orders.created.v1', schema: 'letok.orders.created@1' }],
  data: { tables: [{ name: 'orders', access: 'rw' }], personalData: true },
  egress: [],
  resources: { cpu: '100m', memory: '128Mi', maxInstances: 4, minInstances: 1 },
  slo: { p95Ms: 300, errorRate: 0.01 },
  threshold: { min: 0.2, max: 0.9 },
}

const vitals = (overrides: Partial<CellVitals> = {}): CellVitals => ({
  cellId: 'letok.orders.v1',
  instance: 'a1b2c3d4',
  state: 'active',
  ts: '2026-12-08T12:00:00.000Z',
  load: { inFlight: 3, capacity: 10 },
  queueDepth: 4,
  handoffWaitMs: 40,
  latencyMs: { p50: 12, p95: 40, p99: 80 },
  errorRate: 0,
  eventLoopLagMs: 2,
  memoryMb: 90,
  deniedActions: 0,
  ...overrides,
})

describe('a cell on the sphere from its signal vector', () => {
  it('takes every field from the vector and the manifest, and invents none', () => {
    const cell = sphereCellOf(vitals(), orders)
    expect(cell).toMatchObject({
      id: 'letok.orders.v1/a1b2c3d4',
      name: 'orders-a1b2c3',
      group: 'orders',
      app: 'letok',
      status: 'active',
      load: 0.3,
      tier: 'core',
      brood: true,
      handoffWaitMs: 40,
      trembling: false,
      version: 'v1',
      stage: 'full',
    })
    // this vector has no window, so no rate; and no 0–1 queue, so the sphere shows none
    expect(cell.rps).toBeUndefined()
    expect(cell.threshold).toBeUndefined()
    expect(cell.queueDepth).toBeUndefined()
  })

  it('waits for work when nothing is in flight, fails past its SLO, trembles past the handoff limit', () => {
    expect(sphereCellOf(vitals({ load: { inFlight: 0, capacity: 10 } }), orders).status).toBe('idle')
    expect(sphereCellOf(vitals({ errorRate: 0.05 }), orders).status).toBe('error')
    expect(sphereCellOf(vitals({ handoffWaitMs: 400 }), orders).trembling).toBe(true)
    expect(sphereCellOf(vitals({ state: 'quarantine' }), orders).status).toBe('quarantine')
    expect(sphereCellOf(vitals({ state: 'canary' }), orders)).toMatchObject({ status: 'idle', stage: 'canary' })
  })

  it('counts a cell that handled short requests in the window as working, with their rate and busy share', () => {
    const quick = vitals({ load: { inFlight: 0, capacity: 10 }, windowMs: 5_000, operations: 75, busyMs: 600 })
    expect(sphereCellOf(quick, orders)).toMatchObject({ status: 'active', rps: 15, load: 0.012 })
    expect(sphereCellOf(vitals({ load: { inFlight: 0, capacity: 10 }, windowMs: 5_000, operations: 0, busyMs: 0 }), orders)).toMatchObject({ status: 'idle', rps: 0, load: 0 })
  })

  it('falls back to the cell id when the manifest is not known yet', () => {
    expect(sphereCellOf(vitals(), undefined)).toMatchObject({ group: 'orders', app: 'letok', tier: 'mantle', brood: false })
  })
})

describe('the live hive', () => {
  const start = Date.parse('2026-12-08T12:00:00.000Z')
  let messages: HiveMessage[]
  let hive: LiveHive
  const fresh = () => {
    messages = []
    hive = createLiveHive((message) => messages.push(message), start)
  }

  it('adds a cell on its first vector and sends only what changed afterwards', () => {
    fresh()
    hive.vitals(vitals(), start)
    expect(messages.map((message) => message.type)).toEqual(['update', 'hive'])
    messages = []
    hive.vitals(vitals(), start + 5_000)
    expect(messages).toEqual([])
    hive.vitals(vitals({ load: { inFlight: 8, capacity: 10 } }), start + 10_000)
    expect(messages).toEqual([{ type: 'update', cells: [{ id: 'letok.orders.v1/a1b2c3d4', load: 0.8 }] }])
  })

  it('redraws known instances when their manifest registers', () => {
    fresh()
    hive.vitals(vitals(), start)
    messages = []
    hive.register(orders, start)
    expect(messages).toEqual([{ type: 'update', cells: [{ id: 'letok.orders.v1/a1b2c3d4', tier: 'core', brood: true, version: 'v1' }] }])
  })

  it('marks a silent cell offline, then forgets it', () => {
    fresh()
    hive.vitals(vitals(), start)
    messages = []
    hive.sweep(start + OFFLINE_AFTER_MS + 1)
    expect(messages).toEqual([{ type: 'update', cells: [{ id: 'letok.orders.v1/a1b2c3d4', status: 'offline', load: 0 }] }])
    messages = []
    hive.sweep(start + FORGET_AFTER_MS + 1)
    expect(messages[0]).toEqual({ type: 'remove', ids: ['letok.orders.v1/a1b2c3d4'] })
    expect(hive.size()).toBe(0)
  })

  it('sends nothing that breaks the published stream contract', () => {
    fresh()
    hive.register(orders, start)
    hive.vitals(vitals(), start)
    hive.vitals(vitals({ instance: 'ffff0000', handoffWaitMs: 900 }), start)
    hive.sweep(start + OFFLINE_AFTER_MS + 1)
    for (const message of [hive.snapshot(), ...messages]) expect(checkMessage(JSON.parse(JSON.stringify(message)))).toBeNull()
    expect(hive.snapshot().hive?.queen.state).toBe('silent')
    expect(hive.snapshot().hive?.apps).toEqual([{ name: 'letok', instances: 2, dance: 0 }])
  })
})

describe('the event feed of a live instance', () => {
  const id = 'letok.orders.v1/a1b2c3d4'
  const start = Date.parse('2026-12-08T12:00:00.000Z')

  it('prints the CloudEvents it received, oldest first, and says they came from the bus', () => {
    const hive = createLiveHive(() => {}, start)
    const envelope = { id: '0193a1b2-0000-7000-8000-000000000001', type: 'hive.sys.cell.vitals', data: vitals() }
    hive.register(orders, start, { instance: 'a1b2c3d4', envelope: { id: 'reg-1' } })
    hive.vitals(vitals(), start, envelope)
    const seen: CellEvent[] = []
    hive.watch(id, (events) => seen.push(...events))
    expect(seen.map((event) => [event.kind, event.origin])).toEqual([
      ['lifecycle', 'bus'],
      ['lifecycle', 'stream'],
      ['vitals', 'bus'],
    ])
    expect(seen[0].summary).toContain('letok.orders.v1')
    expect(seen[2]).toMatchObject({ id: envelope.id, envelope })
    expect(seen[2].summary).toBe('в работе 3 из 10  очередь 4  ожидание 40 мс  p95 40 мс  ошибки 0,0%  цикл 2 мс  память 90 МБ')
  })

  it('adds what the stream concluded: a change of status, silence, leaving', () => {
    const hive = createLiveHive(() => {}, start)
    hive.register(orders, start)
    hive.vitals(vitals(), start)
    const seen: CellEvent[] = []
    hive.watch(id, (events) => seen.push(...events))
    seen.length = 0
    hive.vitals(vitals({ errorRate: 0.2 }), start + 5_000)
    hive.sweep(start + 5_000 + OFFLINE_AFTER_MS + 1)
    hive.sweep(start + 5_000 + FORGET_AFTER_MS + 1)
    expect(seen.map((event) => event.kind)).toEqual(['error', 'vitals', 'lifecycle', 'lifecycle'])
    expect(seen.map((event) => event.summary)).toEqual([
      'ошибки 20% выше SLO',
      expect.stringContaining('ошибки 20,0%'),
      'молчит 15 с: считаем недоступной',
      'молчит больше минуты: ушла из улья',
    ])
  })
})

describe('hive.stream with a live source', () => {
  let server: HiveServer | null = null
  afterEach(async () => {
    await server?.close()
    server = null
  })

  it('greets a dashboard with the live cells and no scenario, and refuses jumps', async () => {
    let live: LiveHive | null = null
    server = await createHiveServer({
      port: 0,
      source: (broadcast) => {
        live = createLiveHive(broadcast)
        live.vitals(vitals())
        return { snapshot: live.snapshot, scenario: () => null, stop: () => undefined }
      },
    })
    const frames = await new Promise<HiveMessage[]>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server!.port}${STREAM_PATH}`)
      const received: HiveMessage[] = []
      socket.on('message', (data) => {
        received.push(JSON.parse(String(data)) as HiveMessage)
        if (received.length === 1) {
          socket.send(JSON.stringify({ type: 'jump', at: 10 }))
          live!.vitals(vitals({ load: { inFlight: 9, capacity: 10 } }))
        }
        if (received.length === 2) {
          socket.close()
          resolve(received)
        }
      })
      socket.on('error', reject)
    })
    expect(frames[0]).toMatchObject({ type: 'snapshot', cells: [{ id: 'letok.orders.v1/a1b2c3d4' }] })
    expect(frames[1]).toEqual({ type: 'update', cells: [{ id: 'letok.orders.v1/a1b2c3d4', load: 0.9 }] })
    expect(frames.some((frame) => frame.type === 'scenario')).toBe(false)
  })
})

describe('the queen on the live hive', () => {
  const start = Date.UTC(2026, 11, 8, 20)
  const plan = (overrides: Partial<Plan> = {}): Plan => ({
    id: 'plan-1',
    createdAt: new Date(start).toISOString(),
    expiresAt: new Date(start + 15 * 60_000).toISOString(),
    kind: 'capacity',
    target: { app: 'letok', cell: 'letok.orders.v1' },
    ops: [{ op: 'scale-instances', target: 'letok.orders.v1', params: { from: 1, to: 2 } }],
    rationale: [{ signal: 'load', value: 0.9, baseline: 0.8 }],
    expected: [{ metric: 'load', from: 0.9, to: 0.45, withinMin: 5 }],
    risk: 'A',
    rollback: [{ op: 'scale-instances', target: 'letok.orders.v1', params: { from: 2, to: 1 } }],
    explanation: 'orders держит нагрузку 90% при пороге 80% уже 3 замера подряд: добавить экземпляр, 1 → 2. Откат — вернуть 1.',
    ...overrides,
  })

  it('is silent until she beats, then alive; an election is a signal; silence comes back after 15 s', () => {
    const messages: HiveMessage[] = []
    const hive = createLiveHive((message) => messages.push(message), start)
    expect(hive.snapshot().hive!.queen).toMatchObject({ state: 'silent', leader: 'ещё нет' })
    hive.queenBeat({ leader: 'a1b2c3', term: 4 }, start, start)
    expect(hive.snapshot().hive!.queen).toEqual({ state: 'alive', leader: 'a1b2c3', lastHeartbeatAt: start, mind: 'library' })
    const kinds = messages.flatMap((message) => (message.type === 'signal' ? [message.signal.kind] : []))
    expect(kinds).toEqual(['queen-elected', 'queen-heartbeat'])
    hive.sweep(start + 14_000)
    expect(hive.snapshot().hive!.queen.state).toBe('alive')
    hive.sweep(start + 16_000)
    expect(hive.snapshot().hive!.queen.state).toBe('silent')
    expect(messages.at(-1)).toMatchObject({ type: 'signal', signal: { kind: 'queen-silent', cause: 'нет сердцебиения 16 с' } })
  })

  it('does not wake on a stale beat replayed after a restart', () => {
    const hive = createLiveHive(() => {}, start)
    hive.queenBeat({ leader: 'a1b2c3', term: 4 }, start - 40_000, start)
    expect(hive.snapshot().hive!.queen.state).toBe('silent')
  })

  it('shows who comes to a project and the versions its contract breaks, from the entrance', () => {
    const messages: unknown[] = []
    const hive = createLiveHive((message) => void messages.push(message), start)
    const report = {
      app: 'letok',
      windowMs: 10_000,
      hellos: 7,
      resumed: 3,
      refused: { origin_denied: 2 },
      active: 4,
      sessions: 40,
      contract: 'c'.repeat(64),
      versions: [
        { platform: 'telegram' as const, sdkVersion: '0.3.0', appVersion: '1.3', contractHash: 'o'.repeat(64), sessions: 12, active: 1, lastSeen: new Date(start).toISOString(), status: 'breaks' as const, breaks: ['поле rating убрано'] },
        { platform: 'web' as const, sdkVersion: '0.3.0', appVersion: '1.4', contractHash: 'c'.repeat(64), sessions: 28, active: 3, lastSeen: new Date(start).toISOString(), status: 'current' as const, breaks: [] },
      ],
      ts: new Date(start).toISOString(),
    }
    hive.clients(report)
    expect(hive.snapshot().hive!.clients).toEqual({
      letok: { active: 4, sessions: 40, hellos: 7, refused: 2, versions: 2, broken: [{ platform: 'telegram', appVersion: '1.3', sessions: 12, breaks: ['поле rating убрано'] }] },
    })
    expect(checkMessage(hive.snapshot())).toBeNull()
    const sent = messages.length
    hive.clients(report)
    expect(messages).toHaveLength(sent)
  })

  it('shows her ladder and her plan, voting from its first check, and drops it once it expires', () => {
    const hive = createLiveHive(() => {}, start)
    hive.homeostasis({ step: 2 })
    hive.planProposed(plan(), start)
    const { ladder, plan: shown } = hive.snapshot().hive!
    expect(ladder).toBe(2)
    expect(shown).toMatchObject({
      id: 'plan-1',
      title: 'orders: добавить экземпляр, 1 → 2',
      status: 'voting',
      checks: [
        { key: 'policy', state: 'running' },
        { key: 'dry-run', state: 'pending' },
        { key: 'reviewer', state: 'pending' },
      ],
    })
    // what the dashboard receives still speaks the protocol
    expect(checkMessage(hive.snapshot())).toBeNull()
    hive.sweep(start + 15 * 60_000 + 1)
    expect(hive.snapshot().hive!.plan).toBeNull()
  })

  it('follows the quorum vote by vote, then the orchestrator, and lets the plan go two minutes later', () => {
    const signals: string[] = []
    const hive = createLiveHive((message) => void (message.type === 'signal' && signals.push(`${message.signal.kind}: ${message.signal.detail ?? ''}`)), start)
    hive.planProposed(plan(), start)
    hive.planVoted({ planId: 'plan-1', check: 'policy', passed: true, reason: 'класс A: scale-instances из каталога' })
    let shown = hive.snapshot().hive!.plan!
    expect(shown.checks.map((check) => check.state)).toEqual(['passed', 'running', 'pending'])
    expect(shown.reason).toMatch(/Класс A: scale-instances из каталога\.$/)
    hive.planVoted({ planId: 'plan-1', check: 'dry-run', passed: true, reason: 'orders: 1 → 2 экз.' })
    hive.planVoted({ planId: 'plan-1', check: 'reviewer', passed: true, reason: 'свежий замер подтверждает' })
    hive.planDecided('plan-1', true, start + 6_000)
    shown = hive.snapshot().hive!.plan!
    expect(shown.status).toBe('approved')
    expect(shown.checks.every((check) => check.state === 'passed')).toBe(true)
    hive.planApplied({ planId: 'plan-1', rolledBack: false, reason: 'orders: 1 → 2, экземпляр ab12cd принимает запросы' }, start + 8_000)
    expect(hive.snapshot().hive!.plan!.reason).toContain('Orders: 1 → 2, экземпляр ab12cd принимает запросы.')
    expect(signals).toEqual([
      'plan-proposed: orders: добавить экземпляр, 1 → 2',
      'plan-approved: orders: добавить экземпляр, 1 → 2',
      'plan-applied: orders: добавить экземпляр, 1 → 2',
    ])
    expect(checkMessage(hive.snapshot())).toBeNull()
    hive.sweep(start + 8_000 + DECIDED_PLAN_SHOWN_MS - 1)
    expect(hive.snapshot().hive!.plan).not.toBeNull()
    hive.sweep(start + 8_000 + DECIDED_PLAN_SHOWN_MS)
    expect(hive.snapshot().hive!.plan).toBeNull()
  })

  it('sends only signals the protocol accepts, and a plan keeps one trace from proposal to application', () => {
    const messages: HiveMessage[] = []
    const hive = createLiveHive((message) => void messages.push(message), start)
    hive.queenBeat({ leader: 'a1b2c3', term: 4 }, start, start)
    hive.planProposed(plan(), start)
    hive.planDecided('plan-1', true, start + 1_000)
    hive.planApplied({ planId: 'plan-1', rolledBack: false, reason: 'orders: 1 → 2' }, start + 2_000)
    hive.sweep(start + 60_000)
    const signals = messages.filter((message) => message.type === 'signal')
    expect(signals.length).toBeGreaterThan(4)
    for (const message of signals) expect(checkMessage(message)).toBeNull()
    const traces = new Set(signals.flatMap((message) => (message.type === 'signal' && message.signal.kind.startsWith('plan') ? [message.signal.traceId] : [])))
    expect(traces.size).toBe(1)
  })

  it('stops at the failed check, and a rollback is not reported as applied', () => {
    const signals: string[] = []
    const hive = createLiveHive((message) => void (message.type === 'signal' && signals.push(message.signal.kind)), start)
    hive.planProposed(plan(), start)
    hive.planVoted({ planId: 'plan-1', check: 'policy', passed: true, reason: 'ok' })
    hive.planVoted({ planId: 'plan-1', check: 'dry-run', passed: false, reason: 'план рассчитан на 1 экз., а сейчас 2' })
    expect(hive.snapshot().hive!.plan!.checks.map((check) => check.state)).toEqual(['passed', 'failed', 'pending'])
    hive.planDecided('plan-1', false, start + 2_000, 'план рассчитан на 1 экз., а сейчас 2')
    expect(hive.snapshot().hive!.plan!.status).toBe('rejected')

    hive.planProposed(plan({ id: 'plan-2' }), start + 3_000)
    hive.planDecided('plan-2', true, start + 4_000)
    hive.planApplied({ planId: 'plan-2', rolledBack: true, reason: 'новый экземпляр не стал готов за 30 с: откат' }, start + 40_000)
    expect(signals).toEqual(['plan-proposed', 'plan-rejected', 'plan-proposed', 'plan-approved', 'plan-rejected'])
    expect(hive.snapshot().hive!.plan!.reason).toContain('Новый экземпляр не стал готов за 30 с: откат.')
  })

  it('takes the checks from the quorum, shows the canary, and waits for a person only at the human check', () => {
    const messages: HiveMessage[] = []
    const hive = createLiveHive((message) => void messages.push(message), start)
    hive.planProposed(plan(), start)
    expect(hive.snapshot().hive!.plan!.checks.map((check) => check.key)).toEqual(['policy', 'dry-run', 'reviewer'])
    // earned autonomy: the quorum treats this class A plan as C
    hive.planVoted({ planId: 'plan-1', check: 'policy', passed: true, reason: 'класс C', checks: ['policy', 'dry-run', 'reviewer', 'canary', 'human'] })
    hive.planVoted({ planId: 'plan-1', check: 'dry-run', passed: true, reason: 'ok' })
    hive.planVoted({ planId: 'plan-1', check: 'reviewer', passed: true, reason: 'ok' })
    expect(hive.snapshot().hive!.plan!.checks.map((check) => `${check.key}:${check.state}`)).toEqual(['policy:passed', 'dry-run:passed', 'reviewer:passed', 'canary:running', 'human:pending'])
    hive.planCanary({ planId: 'plan-1', started: true, reason: 'orders#i2 готов и получает 20% запросов' })
    expect(hive.snapshot().hive!.plan!.reason).toContain('Канарейка: orders#i2 готов и получает 20% запросов.')
    expect(hive.waitsForPerson('plan-1')).toBe(false)
    hive.planVoted({ planId: 'plan-1', check: 'canary', passed: true, reason: 'канарейка в порядке' })
    expect(hive.waitsForPerson('plan-1')).toBe(true)
    expect(hive.waitsForPerson('plan-2')).toBe(false)
    hive.forecastChecked({ planId: 'plan-1', cameTrue: false, reason: 'orders: вышло 85%' }, start + 1_000)
    const last = messages.at(-1)!
    expect(last).toMatchObject({ type: 'signal', signal: { kind: 'forecast-checked', detail: 'orders: вышло 85%' } })
    expect(checkMessage(last)).toBeNull()
  })

  it('shows the plan that waits for a person, even when another cell plans after it', () => {
    const hive = createLiveHive(() => {}, start)
    const full = ['policy', 'dry-run', 'reviewer', 'canary', 'human'] as const
    hive.planProposed(plan(), start)
    for (const check of full.slice(0, 4)) hive.planVoted({ planId: 'plan-1', check, passed: true, reason: 'ok', ...(check === 'policy' ? { checks: [...full] } : {}) })
    hive.planProposed(plan({ id: 'plan-2', target: { app: 'letok', cell: 'letok.receipts.v1' } }), start + 1_000)
    hive.planVoted({ planId: 'plan-2', check: 'policy', passed: true, reason: 'ok', checks: [...full] })
    expect(hive.snapshot().hive!.plan!.id).toBe('plan-1')
    expect(hive.waitsForPerson('plan-1')).toBe(true)
    hive.planDecided('plan-1', true, start + 2_000)
    expect(hive.snapshot().hive!.plan!.id).toBe('plan-2')
  })

  it('gives a plan replayed after a restart the same signals, so the history records them once', () => {
    const run = () => {
      const signals: HiveSignal[] = []
      const hive = createLiveHive((message) => void (message.type === 'signal' && signals.push(message.signal)), start)
      hive.planProposed(plan(), start + 30_000)
      hive.planDecided('plan-1', true, start + 1_000)
      hive.planApplied({ planId: 'plan-1', rolledBack: false }, start + 2_000)
      return signals
    }
    const before = run()
    expect(before.map((signal) => signal.at)).toEqual([start, start + 1_000, start + 2_000])
    expect(new Set(before.map((signal) => signal.id)).size).toBe(3)
    expect(run()).toEqual(before)
  })

  it('skips an expired plan replayed from the audit stream, and records a verdict on the current one', () => {
    const hive = createLiveHive(() => {}, start)
    hive.planProposed(plan({ expiresAt: new Date(start - 1).toISOString() }), start)
    expect(hive.snapshot().hive!.plan).toBeNull()
    hive.planProposed(plan(), start)
    hive.planDecided('other', true, start)
    expect(hive.snapshot().hive!.plan?.status).toBe('voting')
    hive.planDecided('plan-1', false, start)
    expect(hive.snapshot().hive!.plan?.status).toBe('rejected')
  })
})
