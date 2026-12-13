import { describe, expect, it } from 'vitest'
import { Plan, planRisk, type CellManifest, type CellVitals, type QuotaUsage } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { createMind, STALE_AFTER_MS, stepFor } from './mind.ts'

const orders = {
  id: 'letok.orders.v1',
  app: 'letok',
  slo: { p95Ms: 150, errorRate: 0.001 },
  threshold: { min: 0.3, max: 0.8 },
  resources: { cpu: '250m', memory: '256Mi', minInstances: 1, maxInstances: 2 },
} as CellManifest

const vitals = (overrides: Partial<CellVitals> = {}): CellVitals => ({
  cellId: 'letok.orders.v1',
  instance: 'a1',
  state: 'active',
  ts: '2026-12-08T20:00:00.000Z',
  load: { inFlight: 0, capacity: 10 },
  windowMs: 5_000,
  operations: 50,
  busyMs: 1_000,
  queueDepth: 0,
  handoffWaitMs: 0,
  latencyMs: { p50: 20, p95: 60, p99: 90 },
  errorRate: 0,
  eventLoopLagMs: 1,
  memoryMb: 80,
  deniedActions: 0,
  ...overrides,
})

const checkPlan = compileCheck(Plan, 'plan')

/** Feeds one vector per reading, 5 s apart, and collects what the queen says. */
const readings = (mind: ReturnType<typeof createMind>, vectors: Partial<CellVitals>[], start = 0) =>
  vectors.flatMap((overrides, index) => {
    const now = start + index * 5_000
    mind.vitals(vitals(overrides), now)
    return mind.tick(now)
  })

describe('the homeostasis ladder', () => {
  it('maps the distance from the SLO to the cheapest reaction', () => {
    expect([0.5, 0.85, 1.2, 2, 3].map(stepFor)).toEqual([0, 1, 2, 3, 4])
  })

  it('climbs after two slow readings and comes down only after three good ones', () => {
    const mind = createMind()
    mind.register(orders)
    const slow = { latencyMs: { p50: 100, p95: 200, p99: 300 } }
    const good = { latencyMs: { p50: 20, p95: 60, p99: 90 } }
    // one slow reading is not enough
    expect(readings(mind, [slow])).toEqual([])
    const climbed = readings(mind, [slow], 5_000)
    expect(climbed).toEqual([
      {
        kind: 'ladder',
        step: 2,
        app: 'letok',
        apps: { letok: 2 },
        reason: 'letok: orders вышла за SLO: нужны ещё экземпляры (p95 200 мс при SLO 150 мс)',
        worst: { cellId: 'letok.orders.v1', ratio: 1.33 },
      },
    ])
    expect(readings(mind, [good, good], 10_000)).toEqual([])
    expect(readings(mind, [good], 20_000)).toMatchObject([{ kind: 'ladder', step: 0, app: 'letok', apps: {}, reason: 'letok: все соты укладываются в SLO' }])
  })

  it('keeps a ladder per project: a slow neighbour climbs alone, and the hive shows the highest step', () => {
    const mind = createMind()
    const shop = { ...orders, id: 'shop.cart.v1', app: 'shop' } as CellManifest
    mind.register(orders)
    mind.register(shop)
    const outputs = [0, 5_000, 10_000].flatMap((now) => {
      mind.vitals(vitals({ latencyMs: { p50: 20, p95: 60, p99: 90 } }), now)
      mind.vitals(vitals({ cellId: 'shop.cart.v1', latencyMs: { p50: 300, p95: 500, p99: 900 } }), now)
      return mind.tick(now).filter((output) => output.kind === 'ladder')
    })
    expect(outputs).toEqual([expect.objectContaining({ step: 4, app: 'shop', apps: { shop: 4 } })])
    expect(mind.step()).toBe(4)
    expect(mind.steps()).toEqual({ shop: 4 })
  })

  it('thirty projects, one noisy: only the noisy one leaves step 0', () => {
    const mind = createMind()
    const apps = Array.from({ length: 30 }, (_, index) => `app${String(index).padStart(2, '0')}`)
    for (const app of apps) mind.register({ ...orders, id: `${app}.orders.v1`, app } as CellManifest)
    const outputs = [0, 5_000, 10_000, 15_000].flatMap((now) => {
      for (const app of apps) {
        const p95 = app === 'app07' ? 300 : 60
        mind.vitals(vitals({ cellId: `${app}.orders.v1`, latencyMs: { p50: p95 / 2, p95, p99: p95 * 2 } }), now)
      }
      return mind.tick(now).filter((output) => output.kind === 'ladder')
    })
    expect(outputs.map((output) => output.kind === 'ladder' && output.app)).toEqual(['app07'])
    expect(mind.steps()).toEqual({ app07: 3 })
  })

  it('ignores cells it has no manifest for, and silent ones', () => {
    const mind = createMind()
    expect(readings(mind, [{ latencyMs: { p50: 900, p95: 900, p99: 900 } }, { latencyMs: { p50: 900, p95: 900, p99: 900 } }])).toEqual([])
    mind.register(orders)
    mind.vitals(vitals({ latencyMs: { p50: 900, p95: 900, p99: 900 } }), 0)
    expect([...mind.tick(STALE_AFTER_MS + 1), ...mind.tick(STALE_AFTER_MS + 5_001)]).toEqual([])
  })
})

describe('capacity plans', () => {
  const busy = { load: { inFlight: 9, capacity: 10 } }

  it('proposes one more instance after three readings over the threshold, with its rollback', () => {
    const mind = createMind({ newId: () => 'plan-1' })
    mind.register(orders)
    expect(readings(mind, [busy, busy])).toEqual([])
    const [output] = readings(mind, [busy], 10_000)
    expect(output?.kind).toBe('plan')
    if (output?.kind !== 'plan') return
    const { plan } = output
    expect(checkPlan(plan)).toBeNull()
    expect(planRisk(plan)).toBe('A')
    expect(plan).toMatchObject({
      id: 'plan-1',
      kind: 'capacity',
      target: { app: 'letok', cell: 'letok.orders.v1' },
      ops: [{ op: 'scale-instances', target: 'letok.orders.v1', params: { from: 1, to: 2 } }],
      rollback: [{ op: 'scale-instances', target: 'letok.orders.v1', params: { from: 2, to: 1 } }],
      // the demand the forecast was written for goes with it
      rationale: [{ signal: 'load', value: 0.9, baseline: 0.8 }, { signal: 'rate', value: 10, baseline: 10 }],
      expected: [{ metric: 'load', from: 0.9, to: 0.45, withinMin: 5 }],
    })
    expect(plan.explanation).toBe('orders держит нагрузку 90% при пороге 80% уже 3 замера подряд: добавить экземпляр, 1 → 2. Откат — вернуть 1.')
  })

  it('does not repeat a plan while it is open, and a dip resets the count', () => {
    const mind = createMind()
    mind.register(orders)
    expect(readings(mind, [busy, busy, busy, busy, busy]).filter((output) => output.kind === 'plan')).toHaveLength(1)
    expect(mind.openPlans()).toBe(1)

    const fresh = createMind()
    fresh.register(orders)
    expect(readings(fresh, [busy, busy, { load: { inFlight: 1, capacity: 10 }, busyMs: 0 }, busy, busy])).toEqual([])
  })

  it('reads short requests from the window: busy time counts, not just what is in flight', () => {
    const mind = createMind()
    mind.register(orders)
    // nothing in flight at the report, but the window was 85% busy
    const window = { load: { inFlight: 0, capacity: 1 }, busyMs: 4_250 }
    expect(readings(mind, [window, window, window]).map((output) => output.kind)).toEqual(['plan'])
  })

  it('stops at the manifest: no plan past maxInstances', () => {
    const mind = createMind()
    mind.register(orders)
    const full = [0, 1, 2].flatMap((index) => {
      const now = index * 5_000
      mind.vitals(vitals({ ...busy, instance: 'a1' }), now)
      mind.vitals(vitals({ ...busy, instance: 'a2' }), now)
      return mind.tick(now)
    })
    expect(full.filter((output) => output.kind === 'plan')).toEqual([])
  })

  it('proposes removing an instance after six quiet readings, never below minInstances', () => {
    const mind = createMind({ newId: () => 'p-down' })
    mind.register(orders)
    const quiet = { load: { inFlight: 0, capacity: 10 }, busyMs: 0, operations: 0 }
    const outputs = [0, 1, 2, 3, 4, 5].flatMap((index) => {
      const now = index * 5_000
      mind.vitals(vitals({ ...quiet, instance: 'a1' }), now)
      mind.vitals(vitals({ ...quiet, instance: 'a2' }), now)
      return mind.tick(now)
    })
    const plans = outputs.flatMap((output) => (output.kind === 'plan' ? [output.plan] : []))
    expect(plans).toHaveLength(1)
    expect(plans[0]!.ops).toEqual([{ op: 'scale-instances', target: 'letok.orders.v1', params: { from: 2, to: 1 } }])
    expect(plans[0]!.rollback[0]!.params).toEqual({ from: 1, to: 2 })
    expect(plans[0]!.explanation).toContain('снять экземпляр, 2 → 1')
    expect(checkPlan(plans[0])).toBeNull()

    // one instance is the floor: a quiet cell of one gets no plan
    const single = createMind()
    single.register(orders)
    expect(readings(single, Array(8).fill(quiet)).filter((output) => output.kind === 'plan')).toEqual([])
  })

  it('frees the cell once its plan is decided, and starts the count over', () => {
    const mind = createMind({ newId: () => 'p1' })
    mind.register(orders)
    readings(mind, [busy, busy, busy])
    expect(mind.openPlans()).toBe(1)
    mind.settled('p1')
    expect(mind.openPlans()).toBe(0)
    // the count starts over: two more busy readings are not enough
    expect(readings(mind, [busy, busy], 15_000).filter((output) => output.kind === 'plan')).toEqual([])
    expect(readings(mind, [busy], 25_000).filter((output) => output.kind === 'plan')).toHaveLength(1)
  })

  it('does not plan over an earlier queen’s open plan, until it settles', () => {
    const first = createMind({ newId: () => 'p1' })
    first.register(orders)
    const [output] = readings(first, [busy, busy, busy]).filter((entry) => entry.kind === 'plan')
    const next = createMind({ newId: () => 'p2' })
    next.register(orders)
    next.proposed((output as Extract<typeof output, { kind: 'plan' }>).plan, 0)
    expect(readings(next, [busy, busy, busy, busy]).filter((entry) => entry.kind === 'plan')).toEqual([])
    next.settled('p1')
    expect(readings(next, [busy, busy, busy], 30_000).filter((entry) => entry.kind === 'plan')).toHaveLength(1)
  })

  it('does not count a draining instance: it no longer serves', () => {
    const mind = createMind()
    mind.register(orders)
    const outputs = [0, 1, 2].flatMap((index) => {
      const now = index * 5_000
      mind.vitals(vitals({ ...busy, instance: 'a1' }), now)
      mind.vitals(vitals({ instance: 'a2', state: 'draining' }), now)
      return mind.tick(now)
    })
    const plan = outputs.find((output) => output.kind === 'plan')
    expect(plan?.kind === 'plan' && plan.plan.ops[0]!.params).toEqual({ from: 1, to: 2 })
  })
})

describe('a front that turns requests away to keep the SLO', () => {
  /** The front's report every 5 s: `shed` requests of orders turned away, out of 2 000 asked. */
  const report = (shed: number): QuotaUsage => ({
    app: 'letok',
    windowMs: 5_000,
    admitted: 2_000,
    refused: 0,
    shed,
    shedBy: shed ? { 'letok.orders.v1': shed } : {},
    rpsApp: 2_000,
    ts: '2026-12-08T20:00:00.000Z',
  })
  /** Readings with the p95 inside the SLO and the load low, as a shedding front keeps them, and the report beside each. */
  const pressed = (mind: ReturnType<typeof createMind>, count: number, shed: number, start = 0) =>
    Array.from({ length: count }, (_, index) => index).flatMap((index) => {
      const now = start + index * 5_000
      mind.usage(report(shed), now)
      mind.vitals(vitals({ busyMs: 1_000, latencyMs: { p50: 20, p95: 120, p99: 140 } }), now)
      return mind.tick(now)
    })

  it('puts the project on step 2 although its p95 is inside the SLO, and says why', () => {
    const mind = createMind()
    mind.register(orders)
    const said = pressed(mind, 2, 500)
    expect(said.find((output) => output.kind === 'ladder')).toMatchObject({
      step: 2,
      app: 'letok',
      reason: 'letok: orders отказывает 100 запросам в секунду, чтобы держать SLO: нужны ещё экземпляры',
    })
  })

  it('adds an instance on shedding alone, forecasting what the new one takes off', () => {
    const mind = createMind({ newId: () => 'shed-plan' })
    mind.register(orders)
    const plans = pressed(mind, 3, 500).filter((output) => output.kind === 'plan')
    expect(plans).toHaveLength(1)
    const plan = (plans[0] as { plan: Plan }).plan
    expect(checkPlan(plan)).toBeNull()
    expect(plan.ops[0]).toMatchObject({ op: 'scale-instances', params: { from: 1, to: 2 } })
    expect(plan.explanation).toBe('orders отказывает 100 запросам в секунду, чтобы держать p95 150 мс, уже 3 замера подряд: добавить экземпляр, 1 → 2. Откат — вернуть 1.')
    // the instance serves 10 a second now: one more takes about that much off the 100 turned away
    expect(plan.expected).toEqual([{ metric: 'shed_per_s', from: 100, to: 90, withinMin: 5 }])
    expect(plan.rationale).toContainEqual({ signal: 'shed_per_s', value: 100, baseline: 1 })
    expect(plan.rationale).toContainEqual({ signal: 'demand_per_s', value: 400, baseline: 400 })
  })

  it('never shrinks a cell that is turning requests away, however idle it looks, and forgets a stale report', () => {
    const mind = createMind()
    mind.register({ ...orders, resources: { ...orders.resources, minInstances: 1, maxInstances: 2 } })
    const quiet = (now: number, shed: number) => {
      mind.usage(report(shed), now)
      mind.vitals(vitals({ instance: 'a1', busyMs: 0, operations: 0 }), now)
      mind.vitals(vitals({ instance: 'a2', busyMs: 0, operations: 0 }), now)
      return mind.tick(now)
    }
    const shedding = Array.from({ length: 8 }, (_, index) => quiet(index * 5_000, 50)).flat()
    expect(shedding.filter((output) => output.kind === 'plan')).toEqual([])
    // the last report is older than STALE_AFTER_MS: it no longer counts
    mind.vitals(vitals({ instance: 'a1', busyMs: 0, operations: 0 }), 60_000 + STALE_AFTER_MS)
    expect(mind.tick(60_000 + STALE_AFTER_MS).some((output) => output.kind === 'ladder' && output.step === 2)).toBe(false)
  })
})
