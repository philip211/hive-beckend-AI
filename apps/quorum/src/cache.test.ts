import { describe, expect, it } from 'vitest'
import type { CellManifest, CellVitals, StorageSnapshot } from '@hive/contracts'
import { adviseStorage, liveCachePlan } from '@hive/storage'
import { createQuorum } from './quorum.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-10T10:00:00Z')

const orders = {
  id: 'letok.orders.v1',
  app: 'letok',
  slo: { p95Ms: 150, errorRate: 0.001 },
  threshold: { min: 0.3, max: 0.8 },
  resources: { cpu: '250m', memory: '256Mi', minInstances: 1, maxInstances: 3 },
} as CellManifest

/** An order read by its id: `calls` so far, and `inserts` into its table so far. */
const byId = (at: number, calls: number, inserts = 0): StorageSnapshot => ({
  app: 'letok',
  at,
  statements: [
    { queryId: '43', query: 'SELECT id FROM orders WHERE id = $1', schema: 'orders', table: 'orders', kind: 'read', route: 'GET /orders/:id', calls, totalMs: calls * 0.2, filters: [{ column: 'id' }], seqScan: false },
  ],
  tables: [{ schema: 'orders', table: 'orders', rows: 200_000, bytes: 1, inserts, updates: 0, deletes: 0, partitioned: false, indexes: [{ name: 'orders_pkey', columns: ['id'] }] }],
})

/** Written at T0 + 10 min from 300 reads a second of a table nobody writes. */
const plan = liveCachePlan(adviseStorage(byId(T0, 0), byId(T0 + 10 * MIN, 180_000)).find((entry) => entry.rule === 'cache')!, T0 + 10 * MIN)
const NOW = T0 + 10 * MIN

const vitals = (at: number, fields: Partial<CellVitals> = {}): CellVitals => ({
  cellId: 'letok.orders.v1',
  instance: 'a1',
  state: 'active',
  ts: new Date(at).toISOString(),
  load: { inFlight: 2, capacity: 10 },
  queueDepth: 0,
  handoffWaitMs: 0,
  latencyMs: { p50: 5, p95: 20, p99: 40 },
  errorRate: 0,
  eventLoopLagMs: 1,
  memoryMb: 80,
  deniedActions: 0,
  operations: 1_000,
  ...fields,
})

const ready = () => {
  const quorum = createQuorum({ startAt: 'A', minAccuracy: 0 })
  quorum.register(orders)
  return quorum
}

describe('the quorum on a cache plan', () => {
  it('passes policy for a registered cell, at the class trust gives it', () => {
    expect(ready().vote('policy', plan, NOW)).toMatchObject({ passed: true, reason: expect.stringMatching(/^класс A: set-cache из каталога, GET \/orders\/:id в letok\.orders на 3600 с/) })
    expect(createQuorum().vote('policy', plan, NOW)).toMatchObject({ passed: false, reason: expect.stringContaining('не зарегистрирована') })
  })

  it('dry-runs on two snapshots: the route must read the database', () => {
    const quorum = ready()
    expect(quorum.vote('dry-run', plan, NOW)).toBeNull()
    quorum.snapshot(byId(NOW - MIN, 170_000))
    quorum.snapshot(byId(NOW, 188_000))
    expect(quorum.vote('dry-run', plan, NOW)).toMatchObject({ passed: true, reason: expect.stringContaining('читает базу 300 раз в секунду') })
  })

  it('reviews with a snapshot after the plan: still hot, still hardly written', () => {
    const review = (calls: number, inserts: number) => {
      const quorum = ready()
      quorum.snapshot(byId(NOW, 180_000))
      expect(quorum.vote('reviewer', plan, NOW)).toBeNull()
      quorum.snapshot(byId(NOW + MIN, 180_000 + calls, inserts))
      return quorum.vote('reviewer', plan, NOW + MIN)!
    }
    expect(review(18_000, 0)).toMatchObject({ passed: true })
    expect(review(3_000, 0).reason).toContain('при пороге 200')
    expect(review(18_000, 60).reason).toContain('кэш отдавал бы устаревшее')
  })

  it('judges the canary by the cell’s SLO with the cache on', () => {
    const run = { instance: 'front:letok.orders', startedAt: NOW }
    const fed = (during: Partial<CellVitals>) => {
      const quorum = ready()
      for (let t = NOW - MIN; t < NOW; t += 5_000) quorum.vitals(vitals(t), t)
      for (let t = NOW; t < NOW + MIN; t += 5_000) quorum.vitals(vitals(t, during), t)
      return quorum.judgeCanary(plan, run, NOW + MIN)
    }
    expect(fed({})).toMatchObject({ check: 'canary', passed: true, reason: expect.stringContaining('с кэшем GET /orders/:id orders держит SLO') })
    expect(fed({ latencyMs: { p50: 90, p95: 240, p99: 300 } })).toMatchObject({ passed: false, reason: expect.stringContaining('вышла за SLO') })
  })

  it('checks the forecast on the route’s database reads, and asks to turn off a cache that does not take them', () => {
    const after = (calls: number) => {
      const quorum = ready()
      const on = NOW + 2 * MIN
      quorum.snapshot(byId(on + 10_000, 200_000))
      quorum.snapshot(byId(on + 5 * MIN, 200_000 + calls))
      const result = quorum.verify(plan, on + 5 * MIN, on)
      if (!result || !('cameTrue' in result)) throw new Error('no verdict')
      return result
    }
    // 1.6 reads a second reach the database: the cache answers nearly everything
    const working = after(468)
    expect(working).toMatchObject({ metric: 'route_db_reads_per_s', cameTrue: true })
    expect(working.revert).toBeUndefined()
    // 290 of 300 still reach it: every request asks for something new
    const useless = after(84_825)
    expect(useless.cameTrue).toBe(false)
    expect(useless.revert).toContain('запросы почти не повторяются')
    // half of them left: not the forecast, but worth keeping
    expect(after(42_000).revert).toBeUndefined()
  })
})
