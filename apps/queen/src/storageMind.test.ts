import type { StorageSnapshot } from '@hive/contracts'
import { ruleIdOf } from '@hive/storage'
import { describe, expect, it } from 'vitest'
import { createStorageMind } from './storageMind.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T10:00:00Z')

/** A customer's orders read slowly by a filter no index starts with; `growth` adds to the partition rule's table. */
const orders = (at: number, calls: number, inserts = 0): StorageSnapshot => ({
  app: 'letok',
  at,
  statements: [
    { queryId: '42', query: 'SELECT id FROM orders WHERE customer_id = $1', schema: 'orders', table: 'orders', kind: 'read', calls, totalMs: calls * 150, filters: [{ column: 'customer_id' }], seqScan: true },
  ],
  tables: [{ schema: 'orders', table: 'orders', rows: 200_000, bytes: 1, inserts, updates: 0, deletes: 0, partitioned: false, timeColumn: 'created_at', indexes: [{ name: 'orders_pkey', columns: ['id'] }] }],
})

describe('the queen reading storage', () => {
  it('proposes an index once the window is long enough, and nothing for what the hive cannot apply', () => {
    const mind = createStorageMind()
    expect(mind.snapshot(orders(T0, 0), T0, true)).toEqual([])
    const plans = mind.snapshot(orders(T0 + 6 * MIN, 3_000, 5_000_000), T0 + 6 * MIN, true)
    // the table also grows fast enough to partition, but that stays advice
    expect(plans).toHaveLength(1)
    expect(plans[0]).toMatchObject({ kind: 'storage', target: { app: 'letok', cell: 'orders' } })
    expect(plans[0]!.ops[0]!.op).toBe('add-index')
  })

  it('stays silent as a reserve and on replayed history, but keeps the window for a takeover', () => {
    const mind = createStorageMind()
    mind.snapshot(orders(T0, 0), T0, false)
    expect(mind.snapshot(orders(T0 + 6 * MIN, 3_000), T0 + 6 * MIN, false)).toEqual([])
    // history: the same pair, read a day later, is not news
    expect(createStorageMind().snapshot(orders(T0 + 6 * MIN, 3_000), T0 + 24 * 60 * MIN, true)).toEqual([])
    expect(mind.snapshot(orders(T0 + 7 * MIN, 3_500), T0 + 7 * MIN, true)).toHaveLength(1)
  })

  it('holds a finding while its plan is open, and lets it rest after the plan settles', () => {
    const mind = createStorageMind({ cooldownMs: 30 * MIN })
    mind.snapshot(orders(T0, 0), T0, true)
    const [plan] = mind.snapshot(orders(T0 + 6 * MIN, 3_000), T0 + 6 * MIN, true)
    expect(mind.snapshot(orders(T0 + 7 * MIN, 3_500), T0 + 7 * MIN, true)).toEqual([])
    mind.settled(plan!.id, T0 + 8 * MIN)
    expect(mind.snapshot(orders(T0 + 20 * MIN, 9_000), T0 + 20 * MIN, true)).toEqual([])
    const [again] = mind.snapshot(orders(T0 + 40 * MIN, 19_000), T0 + 40 * MIN, true)
    expect(again!.id).not.toBe(plan!.id)
    expect(ruleIdOf(again!.id)).toBe(ruleIdOf(plan!.id))
  })

  it('does not bring back an index the hive built and undid: the finding waits a week', () => {
    const mind = createStorageMind({ cooldownMs: 30 * MIN, revertedMs: 7 * 24 * 60 * MIN })
    mind.snapshot(orders(T0, 0), T0, true)
    const [plan] = mind.snapshot(orders(T0 + 6 * MIN, 3_000), T0 + 6 * MIN, true)
    mind.settled(plan!.id, T0 + 8 * MIN)
    mind.reverted(plan!.id, T0 + 20 * MIN)
    expect(mind.snapshot(orders(T0 + 60 * MIN, 19_000), T0 + 60 * MIN, true)).toEqual([])
    // a queen that learns of it from the bus holds it too, by the rule's id
    const next = createStorageMind({ revertedMs: 7 * 24 * 60 * MIN })
    next.reverted(plan!.id, T0 + 20 * MIN)
    next.snapshot(orders(T0 + 50 * MIN, 0), T0 + 50 * MIN, true)
    expect(next.snapshot(orders(T0 + 60 * MIN, 19_000), T0 + 60 * MIN, true)).toEqual([])
    const week = T0 + 20 * MIN + 7 * 24 * 60 * MIN
    next.snapshot(orders(week, 0), week, true)
    expect(next.snapshot(orders(week + 10 * MIN, 9_000), week + 10 * MIN, true)).toHaveLength(1)
  })

  it('takes the slow-read threshold from the config: 150 ms reads are not slow where 200 ms is', () => {
    const strict = createStorageMind()
    strict.snapshot(orders(T0, 0), T0, true, { slowMs: 200 })
    expect(strict.snapshot(orders(T0 + 6 * MIN, 3_000), T0 + 6 * MIN, true, { slowMs: 200 })).toEqual([])
    expect(strict.snapshot(orders(T0 + 7 * MIN, 3_500), T0 + 7 * MIN, true, { slowMs: 100 })).toHaveLength(1)
  })

  it('proposes a cache for a hot route over a quiet table, and holds it while the cache is on', () => {
    const byId = (at: number, calls: number): StorageSnapshot => ({
      app: 'letok',
      at,
      statements: [
        { queryId: '43', query: 'SELECT id FROM orders WHERE id = $1', schema: 'orders', table: 'orders', kind: 'read', route: 'GET /orders/:id', calls, totalMs: calls * 0.2, filters: [{ column: 'id' }], seqScan: false },
      ],
      tables: [{ schema: 'orders', table: 'orders', rows: 200_000, bytes: 1, inserts: 0, updates: 0, deletes: 0, partitioned: false, indexes: [{ name: 'orders_pkey', columns: ['id'] }] }],
    })
    const mind = createStorageMind({ cooldownMs: 30 * MIN, revertedMs: 7 * 24 * 60 * MIN })
    mind.snapshot(byId(T0, 0), T0, true)
    const [plan] = mind.snapshot(byId(T0 + 6 * MIN, 108_000), T0 + 6 * MIN, true)
    expect(plan!.ops[0]).toMatchObject({ op: 'set-cache', params: { route: 'GET /orders/:id', ttlSeconds: 3600 } })
    mind.settled(plan!.id, T0 + 8 * MIN)
    mind.applied(plan!.id)
    // misses of a route with many keys can still look hot: the cache that is on is not proposed again
    mind.snapshot(byId(T0 + 50 * MIN, 1_000_000), T0 + 50 * MIN, true)
    expect(mind.snapshot(byId(T0 + 60 * MIN, 1_200_000), T0 + 60 * MIN, true)).toEqual([])
    mind.reverted(plan!.id, T0 + 61 * MIN)
    expect(mind.snapshot(byId(T0 + 70 * MIN, 1_400_000), T0 + 70 * MIN, true)).toEqual([])
  })

  it('learns an earlier queen’s open plan from the bus', () => {
    const first = createStorageMind()
    first.snapshot(orders(T0, 0), T0, true)
    const [plan] = first.snapshot(orders(T0 + 6 * MIN, 3_000), T0 + 6 * MIN, true)
    const next = createStorageMind()
    next.proposed(plan!)
    next.snapshot(orders(T0, 0), T0, true)
    expect(next.snapshot(orders(T0 + 7 * MIN, 3_500), T0 + 7 * MIN, true)).toEqual([])
  })
})
