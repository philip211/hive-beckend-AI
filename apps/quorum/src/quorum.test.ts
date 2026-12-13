import { describe, expect, it } from 'vitest'
import type { CellManifest, CellVitals, Plan, QuotaUsage } from '@hive/contracts'
import { checksFor, createQuorum, createTrust, forecastCameTrue, TRACK_RECORD } from './quorum.ts'

const T0 = Date.parse('2026-12-08T20:00:00.000Z')
const at = (ms: number) => new Date(T0 + ms).toISOString()

const orders = {
  id: 'letok.orders.v1',
  app: 'letok',
  slo: { p95Ms: 150, errorRate: 0.001 },
  threshold: { min: 0.3, max: 0.8 },
  resources: { cpu: '250m', memory: '256Mi', minInstances: 1, maxInstances: 3 },
} as CellManifest

const vitals = (overrides: Partial<CellVitals> = {}): CellVitals => ({
  cellId: 'letok.orders.v1',
  instance: 'a1',
  state: 'active',
  ts: at(0),
  load: { inFlight: 9, capacity: 10 },
  queueDepth: 0,
  handoffWaitMs: 0,
  latencyMs: { p50: 20, p95: 60, p99: 90 },
  errorRate: 0,
  eventLoopLagMs: 1,
  memoryMb: 80,
  deniedActions: 0,
  ...overrides,
})

const plan = (from = 1, to = 2, overrides: Partial<Plan> = {}): Plan => ({
  id: 'p1',
  createdAt: at(0),
  expiresAt: at(15 * 60_000),
  kind: 'capacity',
  target: { app: 'letok', cell: 'letok.orders.v1' },
  ops: [{ op: 'scale-instances', target: 'letok.orders.v1', params: { from, to } }],
  rationale: [{ signal: 'load', value: 0.9, baseline: 0.8 }],
  expected: [{ metric: 'load', from: 0.9, to: 0.45, withinMin: 5 }],
  risk: 'A',
  rollback: [{ op: 'scale-instances', target: 'letok.orders.v1', params: { from: to, to: from } }],
  explanation: 'orders: добавить экземпляр',
  ...overrides,
})

const ready = () => {
  const quorum = createQuorum()
  quorum.register(orders)
  return quorum
}

describe('which checks a plan needs', () => {
  it('grows with the class', () => {
    expect(checksFor('A')).toEqual(['policy', 'dry-run', 'reviewer'])
    expect(checksFor('B')).toEqual(['policy', 'dry-run', 'reviewer', 'canary'])
    expect(checksFor('C')).toEqual(['policy', 'dry-run', 'reviewer', 'canary', 'human'])
  })
})

describe('earned autonomy', () => {
  it('follows the real class of the plan, not the one the queen claims', () => {
    const trust = createTrust({ startAt: 'A', minAccuracy: 0.8 })
    expect(trust.classOf(plan()).risk).toBe('A')
    expect(trust.classOf(plan(1, 2, { ops: [{ op: 'add-index', target: 'orders', params: {} }] })).risk).toBe('B')
    expect(trust.classOf(plan(1, 2, { risk: 'C' })).risk).toBe('C')
  })

  it('holds every plan at startAt until enough forecasts are checked, and says so', () => {
    const trust = createTrust({ startAt: 'B', minAccuracy: 0.8 })
    expect(trust.classOf(plan())).toEqual({ risk: 'B', why: expect.stringContaining(`проверено прогнозов 0 из ${TRACK_RECORD}`) })
    for (let k = 0; k < TRACK_RECORD - 1; k += 1) trust.record(`p${k}`, true)
    expect(trust.classOf(plan()).risk).toBe('B')
    trust.record('p-last', true)
    expect(trust.classOf(plan())).toEqual({ risk: 'A' })
  })

  it('makes a plan one class stricter while forecasts come true less often than the threshold', () => {
    const trust = createTrust({ startAt: 'B', minAccuracy: 0.8 })
    for (let k = 0; k < 5; k += 1) trust.record(`p${k}`, k < 3)
    expect(trust.classOf(plan())).toEqual({ risk: 'B', why: expect.stringContaining('60%') })
    expect(trust.classOf(plan(1, 2, { risk: 'B' })).risk).toBe('C')
    // the same plan checked twice counts once, with its latest result
    trust.record('p3', true)
    trust.record('p4', true)
    expect(trust.classOf(plan()).risk).toBe('A')
    expect(trust.summary()).toEqual({ checked: 5, cameTrue: 5 })
  })

  it('names the class in the policy vote', () => {
    const quorum = createQuorum({ startAt: 'C', minAccuracy: 0.8 })
    quorum.register(orders)
    expect(quorum.vote('policy', plan(), T0)?.reason).toMatch(/^класс C \(доверие к матке ещё зарабатывается/)
  })
})

describe('a forecast', () => {
  it('came true near the promised value, never stricter than 0.1', () => {
    expect(forecastCameTrue({ from: 0.9, to: 0.45 }, 0.6)).toBe(true)
    expect(forecastCameTrue({ from: 0.9, to: 0.45 }, 0.85)).toBe(false)
    expect(forecastCameTrue({ from: 0.1, to: 0.2 }, 0.12)).toBe(true)
  })

  it('is measured on the instances that serve when it is due', () => {
    const quorum = ready()
    quorum.vitals(vitals({ load: { inFlight: 5, capacity: 10 } }), T0)
    quorum.vitals(vitals({ instance: 'a2', load: { inFlight: 4, capacity: 10 } }), T0)
    expect(quorum.verify(plan(), T0)).toMatchObject({ metric: 'load', expected: 0.45, actual: 0.45, cameTrue: true })
    expect(quorum.verify(plan(), T0 + 60_000)).toBeNull()
  })

  it('is not counted once the demand it was written for has fallen by more than half', () => {
    const quorum = ready()
    const written = plan(1, 2, { rationale: [{ signal: 'load', value: 0.9, baseline: 0.8 }, { signal: 'rate', value: 100, baseline: 100 }] })
    const reading = (operations: number) => vitals({ load: { inFlight: 0, capacity: 10 }, windowMs: 5_000, operations })
    quorum.vitals(reading(100), T0)
    expect(quorum.verify(written, T0)).toEqual({ unverifiable: 'спрос упал с 100 до 20 оп/с: прогноз писался не для этого' })
    quorum.vitals(reading(400), T0)
    expect(quorum.verify(written, T0)).toMatchObject({ cameTrue: false, actual: 0 })
  })
})

describe('policy', () => {
  it('passes a well-formed capacity plan inside the manifest', () => {
    expect(ready().vote('policy', plan(), T0)).toMatchObject({ check: 'policy', passed: true })
  })

  it.each([
    ['expired', plan(1, 2, { expiresAt: at(-1) }), 'истёк'],
    ['another kind', plan(1, 2, { kind: 'schema' }), 'строить индексы и включать кэш, а это план «schema»'],
    ['past maxInstances', plan(3, 4), 'вне границ манифеста'],
    ['below one instance', plan(1, 0), 'вне границ манифеста'],
    ['a jump of two', plan(1, 3), 'один экземпляр'],
    ['a rollback that is not the inverse', plan(1, 2, { rollback: [{ op: 'scale-instances', target: 'letok.orders.v1', params: { from: 2, to: 3 } }] }), 'точной обратной'],
    ['another cell than the target', plan(1, 2, { target: { app: 'letok', cell: 'letok.receipts.v1' } }), 'заявлен для'],
  ])('rejects %s', (_, candidate, reason) => {
    const vote = ready().vote('policy', candidate, T0)
    expect(vote?.passed).toBe(false)
    expect(vote?.reason).toContain(reason)
  })

  it('rejects a cell it has no manifest for', () => {
    expect(createQuorum().vote('policy', plan(), T0)?.reason).toContain('не зарегистрирована')
  })

  it('never runs a later check on a plan policy refuses', () => {
    expect(ready().vote('dry-run', plan(3, 4), T0)).toMatchObject({ check: 'dry-run', passed: false })
  })
})

describe('dry run', () => {
  it('passes when the plan still describes the hive, with the forecast', () => {
    const quorum = ready()
    quorum.vitals(vitals(), T0)
    const vote = quorum.vote('dry-run', plan(), T0)
    expect(vote).toMatchObject({ passed: true })
    expect(vote?.reason).toBe('orders: 1 → 2 экз., нагрузка 90% → около 45%')
  })

  it('rejects a plan written for another number of instances', () => {
    const quorum = ready()
    quorum.vitals(vitals({ instance: 'a1' }), T0)
    quorum.vitals(vitals({ instance: 'a2' }), T0)
    expect(quorum.vote('dry-run', plan(1, 2), T0)?.reason).toContain('сейчас у orders 2')
  })

  it('waits until every instance has had time to report after a start, and leaves out the canary the plan already runs', () => {
    const quorum = createQuorum(undefined, { warmupMs: 7_000 })
    quorum.register(orders)
    quorum.vitals(vitals(), T0)
    expect(quorum.vote('dry-run', plan(2, 3), T0)).toBeNull()
    quorum.vitals(vitals({ instance: 'a2' }), T0 + 5_000)
    quorum.vitals(vitals({ instance: 'canary' }), T0 + 5_000)
    expect(quorum.vote('dry-run', plan(2, 3), T0 + 7_000)?.passed).toBe(false)
    expect(quorum.vote('dry-run', plan(2, 3), T0 + 7_000, 'canary')?.passed).toBe(true)
  })

  it('does not count draining or silent instances', () => {
    const quorum = ready()
    quorum.vitals(vitals({ instance: 'a1' }), T0)
    quorum.vitals(vitals({ instance: 'a2', state: 'draining' }), T0)
    quorum.vitals(vitals({ instance: 'a3' }), T0 - 20_000)
    expect(quorum.vote('dry-run', plan(1, 2), T0)?.passed).toBe(true)
  })

  it('refuses to remove an instance if the rest would go over the threshold', () => {
    const quorum = ready()
    quorum.vitals(vitals({ instance: 'a1', load: { inFlight: 5, capacity: 10 } }), T0)
    quorum.vitals(vitals({ instance: 'a2', load: { inFlight: 5, capacity: 10 } }), T0)
    expect(quorum.vote('dry-run', plan(2, 1), T0)?.reason).toContain('станет 100%')
  })
})

describe('the reviewer', () => {
  it('waits for a reading taken after the plan was written', () => {
    const quorum = ready()
    quorum.vitals(vitals({ ts: at(0) }), T0)
    expect(quorum.vote('reviewer', plan(), T0 + 1_000)).toBeNull()
    quorum.vitals(vitals({ ts: at(5_000) }), T0 + 5_000)
    expect(quorum.vote('reviewer', plan(), T0 + 5_000)).toMatchObject({ passed: true, reason: 'свежий замер подтверждает: orders 90%, порог 80%' })
  })

  it('rejects a plan whose load is gone by the second reading', () => {
    const quorum = ready()
    quorum.vitals(vitals({ ts: at(5_000), load: { inFlight: 2, capacity: 10 } }), T0 + 5_000)
    expect(quorum.vote('reviewer', plan(), T0 + 5_000)).toMatchObject({ passed: false })
  })

  it('confirms a removal only on a quiet reading', () => {
    const quorum = ready()
    const quiet = { load: { inFlight: 0, capacity: 10 }, ts: at(5_000) }
    quorum.vitals(vitals({ ...quiet, instance: 'a1' }), T0 + 5_000)
    quorum.vitals(vitals({ ...quiet, instance: 'a2' }), T0 + 5_000)
    expect(quorum.vote('reviewer', plan(2, 1), T0 + 5_000)).toMatchObject({ passed: true })
  })
})

describe('the canary', () => {
  /** Vectors every 5 s over a minute from `from`, per instance. */
  const feed = (quorum: ReturnType<typeof createQuorum>, from: number, instances: Record<string, Partial<CellVitals>>) => {
    for (let t = from; t < from + 60_000; t += 5_000) {
      for (const [instance, fields] of Object.entries(instances)) quorum.vitals(vitals({ instance, ts: at(t - T0), ...fields }), t)
    }
  }

  it('is left to the process: the pure vote waits', () => {
    expect(ready().vote('canary', plan(), T0)).toBeNull()
    expect(ready().vote('human', plan(), T0)).toBeNull()
  })

  it('passes a new instance that answers like the others', () => {
    const quorum = ready()
    feed(quorum, T0, { a1: { operations: 80 }, c1: { operations: 20, latencyMs: { p50: 22, p95: 70, p99: 95 } } })
    const vote = quorum.judgeCanary(plan(), { instance: 'c1', startedAt: T0 }, T0 + 60_000)
    expect(vote).toMatchObject({ check: 'canary', passed: true })
    expect(vote.reason).toContain('240 операций')
  })

  it.each([
    ['errors', { errorRate: 0.1 }, 'ошибок 10%'],
    ['a slow p95', { latencyMs: { p50: 200, p95: 400, p99: 500 }, operations: 10 }, 'медленнее'],
    ['denied actions', { deniedActions: 2 }, 'выйти за манифест'],
    ['a quarantine', { state: 'quarantine' as const }, 'quarantine'],
  ])('fails a new instance with %s', (_, fields, reason) => {
    const quorum = ready()
    feed(quorum, T0, { a1: { operations: 80 }, c1: fields })
    const vote = quorum.judgeCanary(plan(), { instance: 'c1', startedAt: T0 }, T0 + 60_000)
    expect(vote.passed).toBe(false)
    expect(vote.reason).toContain(reason)
  })

  it('fails a canary that never reported', () => {
    const quorum = ready()
    feed(quorum, T0, { a1: {} })
    expect(quorum.judgeCanary(plan(), { instance: 'c1', startedAt: T0 }, T0 + 60_000).reason).toContain('замеров 0')
  })

  it('removing an instance: passes while the others hold the load, fails when they go over the threshold', () => {
    const quiet = ready()
    feed(quiet, T0, { a1: { load: { inFlight: 2, capacity: 10 } }, a2: { load: { inFlight: 0, capacity: 10 } } })
    expect(quiet.judgeCanary(plan(2, 1), { instance: 'a2', startedAt: T0 }, T0 + 60_000)).toMatchObject({ passed: true })
    const busy = ready()
    feed(busy, T0, { a1: { load: { inFlight: 9, capacity: 10 } } })
    expect(busy.judgeCanary(plan(2, 1), { instance: 'a2', startedAt: T0 }, T0 + 60_000).reason).toContain('выше порога')
  })

  it('fails a new instance outside the SLO even when it is within twice its neighbours', () => {
    const quorum = ready()
    feed(quorum, T0, { a1: { operations: 80, latencyMs: { p50: 40, p95: 100, p99: 130 } }, c1: { operations: 20, latencyMs: { p50: 90, p95: 180, p99: 220 } } })
    const vote = quorum.judgeCanary(plan(), { instance: 'c1', startedAt: T0 }, T0 + 60_000)
    expect(vote.passed).toBe(false)
    expect(vote.reason).toContain('вышла за SLO: p95 180 мс при обещанных 150 мс')
  })

  it('removing an instance: fails when the others leave the SLO they kept before', () => {
    const quorum = ready()
    feed(quorum, T0 - 60_000, { a1: { load: { inFlight: 2, capacity: 10 } } })
    feed(quorum, T0, { a1: { load: { inFlight: 5, capacity: 10 }, latencyMs: { p50: 90, p95: 200, p99: 260 } } })
    const vote = quorum.judgeCanary(plan(2, 1), { instance: 'a2', startedAt: T0 }, T0 + 60_000)
    expect(vote.passed).toBe(false)
    expect(vote.reason).toContain('вышла за SLO')
  })
})

describe('quota plans', () => {
  const PATH = 'apps.letok.quotas.rpsApp'
  const quotaPlan = (from = 100, to = 120, overrides: Partial<Plan> = {}): Plan => ({
    id: 'q1',
    createdAt: at(0),
    expiresAt: at(15 * 60_000),
    kind: 'thresholds',
    target: { app: 'letok' },
    ops: [{ op: 'tune-thresholds', target: PATH, params: { from, to } }],
    rationale: [
      { signal: 'refused_share', value: 0.2, baseline: 0.01 },
      { signal: 'rate', value: 125, baseline: from },
    ],
    expected: [{ metric: 'refused_share', from: 0.2, to: 0.04, withinMin: 5 }],
    risk: 'B',
    rollback: [{ op: 'tune-thresholds', target: PATH, params: { from: to, to: from } }],
    explanation: 'letok упирается в rpsApp',
    ...overrides,
  })
  const usage = (ms: number, overrides: Partial<QuotaUsage> = {}): QuotaUsage => ({
    app: 'letok',
    windowMs: 5_000,
    admitted: 500,
    refused: 125,
    rpsApp: 100,
    ts: at(ms),
    ...overrides,
  })
  const quorumWith = (inFile: number | null = 100, maxChangePerPlan = 0.2) => {
    const quorum = createQuorum(undefined, { quotaConfig: () => ({ maxChangePerPlan, quotaOf: () => inFile }) })
    quorum.register(orders)
    return quorum
  }
  /** Vectors of orders every 5 s over a minute from `from`. */
  const feed = (quorum: ReturnType<typeof createQuorum>, from: number, fields: Partial<CellVitals> = {}) => {
    for (let t = from; t < from + 60_000; t += 5_000) quorum.vitals(vitals({ ts: at(t - T0), operations: 50, ...fields }), t)
  }

  describe('policy', () => {
    it('passes a raise within maxChangePerPlan', () => {
      expect(quorumWith().vote('policy', quotaPlan(), T0)).toMatchObject({ passed: true, reason: expect.stringContaining(`${PATH} 100 → 120`) })
    })

    it('refuses a step larger than maxChangePerPlan', () => {
      expect(quorumWith().vote('policy', quotaPlan(100, 130), T0)?.reason).toContain('maxChangePerPlan позволяет 20%')
    })

    it('refuses to lower a quota: that is a person’s call', () => {
      expect(quorumWith().vote('policy', quotaPlan(100, 90), T0)?.reason).toContain('квоту снижает человек')
    })

    it('refuses a path the queen may not tune and an inexact rollback', () => {
      const storage = quotaPlan(100, 120, {
        ops: [{ op: 'tune-thresholds', target: 'apps.letok.quotas.storageGb', params: { from: 100, to: 120 } }],
      })
      expect(quorumWith().vote('policy', storage, T0)?.passed).toBe(false)
      const sloppy = quotaPlan(100, 120, { rollback: [{ op: 'tune-thresholds', target: PATH, params: { from: 120, to: 90 } }] })
      expect(quorumWith().vote('policy', sloppy, T0)?.reason).toContain('откат')
    })

    it('refuses while hive.config.yaml is unread', () => {
      const quorum = createQuorum()
      expect(quorum.vote('policy', quotaPlan(), T0)?.reason).toContain('не прочитан')
    })
  })

  describe('dry run', () => {
    it('fails when the file no longer holds from', () => {
      expect(quorumWith(110).vote('dry-run', quotaPlan(), T0)?.reason).toContain('файл уже не тот')
    })

    it('waits for the fronts, then checks that they hold from', () => {
      const quorum = quorumWith()
      expect(quorum.vote('dry-run', quotaPlan(), T0)).toBeNull()
      quorum.usage(usage(1_000, { rpsApp: 80 }), T0 + 1_000)
      expect(quorum.vote('dry-run', quotaPlan(), T0 + 1_000)?.reason).toContain('фронты держат rpsApp 80')
      quorum.usage(usage(2_000), T0 + 2_000)
      expect(quorum.vote('dry-run', quotaPlan(), T0 + 2_000)).toMatchObject({ passed: true, reason: expect.stringContaining('спрос 125') })
    })

    it('voted on again with its trial running: the file and the fronts hold to, the canary judges the pressure', () => {
      const quorum = quorumWith(120)
      quorum.usage(usage(40_000, { admitted: 400, refused: 0, rpsApp: 120 }), T0 + 40_000)
      expect(quorum.vote('dry-run', quotaPlan(), T0 + 40_000)?.passed).toBe(false)
      expect(quorum.vote('dry-run', quotaPlan(), T0 + 40_000, undefined, T0 + 30_000)).toMatchObject({ passed: true, reason: expect.stringContaining('проба идёт') })
      expect(quorum.vote('reviewer', quotaPlan(), T0 + 40_000)?.passed).toBe(false)
      expect(quorum.vote('reviewer', quotaPlan(), T0 + 40_000, undefined, T0 + 30_000)).toMatchObject({ passed: true, reason: expect.stringContaining('её судит канарейка') })
    })
  })

  describe('reviewer', () => {
    it('waits for a report written after the plan', () => {
      const quorum = quorumWith()
      quorum.usage(usage(-1_000), T0 - 1_000)
      expect(quorum.vote('reviewer', quotaPlan(), T0)).toBeNull()
    })

    it('passes while the fresh report still shows pressure, fails once it does not', () => {
      const pressed = quorumWith()
      pressed.usage(usage(5_000), T0 + 5_000)
      expect(pressed.vote('reviewer', quotaPlan(), T0 + 5_000)).toMatchObject({ passed: true, reason: expect.stringContaining('отказано 20%') })
      const quiet = quorumWith()
      quiet.usage(usage(5_000, { admitted: 200, refused: 0 }), T0 + 5_000)
      expect(quiet.vote('reviewer', quotaPlan(), T0 + 5_000)).toMatchObject({ passed: false, reason: expect.stringContaining('не подтверждает') })
    })
  })

  describe('the trial', () => {
    const run = { instance: `config:${PATH}`, startedAt: T0 }

    it('passes while the app keeps its SLO under the new quota', () => {
      const quorum = quorumWith()
      feed(quorum, T0 - 60_000)
      feed(quorum, T0)
      for (let t = 5_000; t <= 60_000; t += 5_000) quorum.usage(usage(t, { admitted: 600, refused: 0, rpsApp: 120 }), T0 + t)
      const vote = quorum.judgeCanary(quotaPlan(), run, T0 + 60_000)
      expect(vote).toMatchObject({ check: 'canary', passed: true })
      expect(vote.reason).toContain('держат SLO')
    })

    it('fails when a cell inside its SLO before leaves it under the new quota', () => {
      const quorum = quorumWith()
      feed(quorum, T0 - 60_000)
      feed(quorum, T0, { latencyMs: { p50: 90, p95: 210, p99: 300 } })
      const vote = quorum.judgeCanary(quotaPlan(), run, T0 + 60_000)
      expect(vote.passed).toBe(false)
      expect(vote.reason).toContain('с квотой 120 orders вышла за SLO: p95 210 мс')
    })

    it('fails on errors past the SLO only when enough operations failed', () => {
      const many = quorumWith()
      feed(many, T0 - 60_000)
      feed(many, T0, { errorRate: 0.05, operations: 50 })
      expect(many.judgeCanary(quotaPlan(), run, T0 + 60_000).reason).toContain('ошибок 5.00%')
      const few = quorumWith()
      feed(few, T0 - 60_000)
      feed(few, T0, { errorRate: 0.01, operations: 2 })
      expect(few.judgeCanary(quotaPlan(), run, T0 + 60_000).passed).toBe(true)
    })

    it('does not blame the quota for a cell that was already outside its SLO', () => {
      const quorum = quorumWith()
      const slow = { latencyMs: { p50: 90, p95: 210, p99: 300 } }
      feed(quorum, T0 - 60_000, slow)
      feed(quorum, T0, slow)
      expect(quorum.judgeCanary(quotaPlan(), run, T0 + 60_000).passed).toBe(true)
    })

    it('fails when the app said nothing during the window', () => {
      expect(quorumWith().judgeCanary(quotaPlan(), run, T0 + 60_000).reason).toContain('судить не по чему')
    })
  })

  describe('verification', () => {
    it('checks the refused share of the last minute against the forecast', () => {
      const quorum = quorumWith()
      for (let t = 65_000; t <= 120_000; t += 5_000) quorum.usage(usage(t, { admitted: 600, refused: 10, rpsApp: 120 }), T0 + t)
      const verdict = quorum.verify(quotaPlan(), T0 + 120_000, T0 + 60_000)
      expect(verdict).toMatchObject({ metric: 'refused_share', cameTrue: true })
    })

    it('says the forecast is unverifiable when the demand fell by half', () => {
      const quorum = quorumWith()
      quorum.usage(usage(70_000, { admitted: 200, refused: 0, rpsApp: 120 }), T0 + 70_000)
      expect(quorum.verify(quotaPlan(), T0 + 70_000, T0 + 60_000)).toMatchObject({ unverifiable: expect.stringContaining('спрос letok упал') })
    })
  })
})

describe('a front that turns requests away to keep the SLO', () => {
  const report = (shed: number, admitted = 2_000): QuotaUsage => ({
    app: 'letok',
    windowMs: 5_000,
    admitted,
    refused: 0,
    shed,
    shedBy: shed ? { 'letok.orders.v1': shed } : {},
    rpsApp: 2_000,
    ts: at(0),
  })
  const shedPlan = plan(1, 2, {
    rationale: [
      { signal: 'load', value: 0.3, baseline: 0.8 },
      { signal: 'shed_per_s', value: 100, baseline: 1 },
      { signal: 'demand_per_s', value: 400, baseline: 400 },
    ],
    expected: [{ metric: 'shed_per_s', from: 100, to: 60, withinMin: 5 }],
  })
  const idle = { load: { inFlight: 2, capacity: 10 } }

  it('takes what the front turned away as the reading that confirms adding an instance at a low load', () => {
    const quorum = ready()
    quorum.vitals(vitals({ ...idle, ts: at(5_000) }), T0 + 5_000)
    expect(quorum.vote('reviewer', shedPlan, T0 + 5_000)).toMatchObject({ passed: false })
    quorum.usage(report(500), T0 + 5_000)
    expect(quorum.vote('reviewer', shedPlan, T0 + 5_000)).toMatchObject({
      passed: true,
      reason: 'свежий замер подтверждает: фронт orders отказывает 100 запросам в секунду, чтобы держать SLO, при нагрузке 20%',
    })
  })

  it('waits for the front’s next report when the plan was written on shedding and the instances reported first', () => {
    const quorum = ready()
    quorum.usage(report(500), T0 - 2_000)
    quorum.vitals(vitals({ ...idle, ts: at(2_000) }), T0 + 2_000)
    expect(quorum.vote('reviewer', shedPlan, T0 + 2_000)).toBeNull()
    quorum.usage(report(500), T0 + 3_000)
    expect(quorum.vote('reviewer', shedPlan, T0 + 3_000)).toMatchObject({ passed: true })
  })

  it('judges a quiet fresh report of refusals with the reports just before the plan', () => {
    const quorum = ready()
    quorum.usage(report(245), T0 - 9_000)
    quorum.usage(report(305), T0 - 4_000)
    quorum.vitals(vitals({ ...idle, ts: at(1_000) }), T0 + 1_000)
    quorum.usage(report(10), T0 + 1_000)
    expect(quorum.vote('reviewer', shedPlan, T0 + 1_000)).toMatchObject({ passed: true, reason: expect.stringContaining('отказывает 37 запросам в секунду') })
  })

  it('refuses to take an instance from a cell whose front is turning requests away', () => {
    const quorum = ready()
    quorum.vitals(vitals({ instance: 'a1', ...idle }), T0)
    quorum.vitals(vitals({ instance: 'a2', ...idle }), T0)
    quorum.usage(report(50), T0)
    expect(quorum.vote('dry-run', plan(2, 1), T0)?.reason).toBe('фронт orders отказывает 10 запросам в секунду, чтобы держать SLO: снимать экземпляр нельзя')
  })

  it('checks the forecast in what the front turns away, and skips it when the demand left', () => {
    const quorum = ready()
    quorum.vitals(vitals(idle), T0 + 300_000)
    for (let k = 0; k < 6; k++) quorum.usage(report(350), T0 + 250_000 + k * 5_000)
    expect(quorum.verify(shedPlan, T0 + 300_000)).toMatchObject({ metric: 'shed_per_s', actual: 70, cameTrue: true })
    const gone = ready()
    gone.vitals(vitals(idle), T0 + 300_000)
    for (let k = 0; k < 6; k++) gone.usage(report(0, 500), T0 + 250_000 + k * 5_000)
    expect(gone.verify(shedPlan, T0 + 300_000)).toEqual({ unverifiable: 'спрос letok упал с 400 до 100 запросов/с: прогноз писался не для этого' })
  })
})
