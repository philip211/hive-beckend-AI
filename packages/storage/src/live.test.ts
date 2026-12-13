import { Plan } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { describe, expect, it } from 'vitest'
import {
  adviseStorage,
  cacheChangeOf,
  createSnapshotHistory,
  filterRate,
  indexChangeOf,
  INDEX_CHECK_NOTE,
  LIVE_CACHE_NOTE,
  LIVE_INDEX_NOTE,
  liveCachePlan,
  liveIndexPlan,
  livePlanId,
  liveRuleOf,
  indexKeyLabel,
  indexStartsWith,
  normalizeIndexKey,
  routeRate,
  ruleIdOf,
  type StorageSnapshot,
} from './index.ts'

const checkPlan = compileCheck(Plan, 'plan')
const MIN = 60_000
const T0 = Date.parse('2026-12-09T10:00:00Z')

/** The orders schema as the collector reads it: a customer's orders read by a filter no index starts with. */
const orders = (at: number, calls: number, totalMs: number, indexes = [{ name: 'orders_pkey', columns: ['id'] }]): StorageSnapshot => ({
  app: 'letok',
  at,
  statements: [
    {
      queryId: '42',
      query: '/* route: GET /orders */ SELECT id FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50',
      schema: 'orders',
      table: 'orders',
      kind: 'read',
      route: 'GET /orders',
      calls,
      totalMs,
      filters: [{ column: 'customer_id' }],
      seqScan: true,
    },
  ],
  tables: [{ schema: 'orders', table: 'orders', rows: 200_000, bytes: 50_000_000, inserts: 0, updates: 0, deletes: 0, partitioned: false, timeColumn: 'created_at', indexes }],
})

const proposal = () => adviseStorage(orders(T0, 0, 0), orders(T0 + 10 * MIN, 6_000, 6_000 * 150)).find((entry) => entry.rule === 'index')!

describe('the snapshot history', () => {
  it('pairs the newest snapshot with the oldest one 5 to 60 minutes older, and ignores a replay', () => {
    const history = createSnapshotHistory()
    expect(history.add(orders(T0, 0, 0))).toBe(true)
    expect(history.add(orders(T0 + 2 * MIN, 1, 1))).toBe(true)
    expect(history.window('letok')).toBeNull()
    expect(history.add(orders(T0 + MIN, 1, 1))).toBe(false)
    history.add(orders(T0 + 6 * MIN, 2, 2))
    expect(history.window('letok')?.previous.at).toBe(T0)
    history.add(orders(T0 + 70 * MIN, 3, 3))
    // every older snapshot is more than an hour back now: nothing to compare with
    expect(history.window('letok')).toBeNull()
    history.add(orders(T0 + 76 * MIN, 4, 4))
    expect(history.window('letok')?.previous.at).toBe(T0 + 70 * MIN)
    expect(history.latest('letok')?.at).toBe(T0 + 76 * MIN)
    expect(history.of('mafia')).toEqual([])
  })
})

describe('index plans on the live hive', () => {
  it('give each proposal its own id, its live checks in words and a forecast due in ten minutes', () => {
    const plan = liveIndexPlan(proposal(), T0 + 10 * MIN)
    expect(checkPlan(plan)).toBeNull()
    expect(plan.id).toBe(livePlanId('storage-index-letok.orders.orders.customer_id', T0 + 10 * MIN))
    expect(ruleIdOf(plan.id)).toBe('storage-index-letok.orders.orders.customer_id')
    expect(plan.explanation).toContain(LIVE_INDEX_NOTE)
    expect(plan.explanation).not.toContain(INDEX_CHECK_NOTE)
    expect(plan.expected.every((entry) => entry.withinMin === 10)).toBe(true)
    expect(indexChangeOf(plan)).toEqual({ app: 'letok', schema: 'orders', table: 'orders', columns: ['customer_id'], name: 'orders_customer_id_idx' })
  })

  it('refuse what the orchestrator could not build safely', () => {
    const plan = liveIndexPlan(proposal(), T0)
    const op = plan.ops[0]!
    const changed = (ops: Plan['ops'], rollback = plan.rollback) => indexChangeOf({ ...plan, ops, rollback })
    expect(changed([{ ...op, params: { ...op.params, name: 'idx"; DROP TABLE orders; --' } }])).toHaveProperty('problem')
    expect(changed([{ ...op, params: { ...op.params, concurrently: false } }])).toHaveProperty('problem')
    expect(changed([{ ...op, params: { ...op.params, columns: ['a', 'b', 'c'] } }])).toHaveProperty('problem')
    expect(changed([{ ...op, target: 'letok.receipts' }])).toHaveProperty('problem')
    expect(changed(plan.ops, [{ ...plan.rollback[0]!, params: { name: 'other_idx', concurrently: true } }])).toHaveProperty('problem')
    expect(indexChangeOf({ ...plan, kind: 'capacity' })).toHaveProperty('problem')
  })

  it('measure the reads by one column between two snapshots', () => {
    expect(filterRate(orders(T0, 100, 1_000), orders(T0 + MIN, 400, 61_000), { schema: 'orders', table: 'orders', column: 'customer_id' })).toEqual({
      calls: 300,
      meanMs: 200,
      seqScan: true,
      seqShare: 1,
    })
    expect(filterRate(orders(T0, 100, 1_000), orders(T0 + MIN, 100, 1_000), { schema: 'orders', table: 'orders', column: 'id' }).calls).toBe(0)
  })
})

/** Orders read by a promo code kept inside the JSONB document `details`, as text. */
const byPromo = (at: number, calls: number, totalMs: number): StorageSnapshot => {
  const snapshot = orders(at, calls, totalMs)
  snapshot.statements[0] = {
    ...snapshot.statements[0]!,
    queryId: '44',
    query: "/* route: GET /orders */ SELECT id FROM orders WHERE details->>'promo' = $1 ORDER BY created_at DESC LIMIT 50",
    filters: [{ column: 'details', path: ['promo'], asText: true }],
  }
  return snapshot
}

describe('index plans on a JSONB key', () => {
  const promoProposal = () => adviseStorage(byPromo(T0, 0, 0), byPromo(T0 + 10 * MIN, 6_000, 6_000 * 150)).find((entry) => entry.rule === 'index')!

  it('carry the key path, and the live hive takes them', () => {
    const plan = liveIndexPlan(promoProposal(), T0 + 10 * MIN)
    expect(checkPlan(plan)).toBeNull()
    expect(indexChangeOf(plan)).toEqual({ app: 'letok', schema: 'orders', table: 'orders', columns: ['details'], path: ['promo'], name: 'orders_details_promo_idx' })
    expect(indexKeyLabel({ columns: ['details'], path: ['a', 'b'] })).toBe("details->'a'->>'b'")
    expect(indexKeyLabel({ columns: ['customer_id', 'created_at'] })).toBe('customer_id, created_at')
  })

  it('refuse a path that would need quoting, a deep one, or one on two columns', () => {
    const plan = liveIndexPlan(promoProposal(), T0)
    const op = plan.ops[0]!
    const withParams = (params: Record<string, unknown>) => indexChangeOf({ ...plan, ops: [{ ...op, params: { ...op.params, ...params } }] })
    expect(withParams({ path: ["promo'); DROP TABLE orders; --"] })).toHaveProperty('problem')
    expect(withParams({ path: ['a', 'b', 'c', 'd'] })).toHaveProperty('problem')
    expect(withParams({ path: [] })).toHaveProperty('problem')
    expect(withParams({ columns: ['details', 'id'] })).toHaveProperty('problem')
  })

  it('compare an index key the way the catalog writes it', () => {
    expect(normalizeIndexKey("((details -> 'a'::text) ->> 'b'::text)")).toBe("details->'a'->>'b'")
    expect(indexStartsWith(["(details ->> 'promo'::text)"], { columns: ['details'], path: ['promo'] })).toBe(true)
    expect(indexStartsWith(['details'], { columns: ['details'], path: ['promo'] })).toBe(false)
    expect(indexStartsWith(['customer_id', 'created_at'], { columns: ['customer_id'] })).toBe(true)
  })

  it('measure the reads by that key only: not by the column itself, not by the key read as JSON', () => {
    const range = { schema: 'orders', table: 'orders', column: 'details' }
    expect(filterRate(byPromo(T0, 100, 1_000), byPromo(T0 + MIN, 400, 61_000), { ...range, path: ['promo'] })).toMatchObject({ calls: 300, meanMs: 200, seqScan: true })
    expect(filterRate(byPromo(T0, 100, 1_000), byPromo(T0 + MIN, 400, 61_000), range).calls).toBe(0)
    const asJson = (snapshot: StorageSnapshot) => ({ ...snapshot, statements: snapshot.statements.map((entry) => ({ ...entry, filters: [{ column: 'details', path: ['promo'] }] })) })
    expect(filterRate(asJson(byPromo(T0, 100, 1_000)), asJson(byPromo(T0 + MIN, 400, 61_000)), { ...range, path: ['promo'] }).calls).toBe(0)
  })
})

/** An order read by its id, hundreds of times a second, from a table nobody writes: what a cache is for. */
const byId = (at: number, calls: number, inserts = 0): StorageSnapshot => ({
  app: 'letok',
  at,
  statements: [
    {
      queryId: '43',
      query: '/* route: GET /orders/:id */ SELECT id FROM orders WHERE id = $1',
      schema: 'orders',
      table: 'orders',
      kind: 'read',
      route: 'GET /orders/:id',
      calls,
      totalMs: calls * 0.2,
      filters: [{ column: 'id' }],
      seqScan: false,
    },
  ],
  tables: [{ schema: 'orders', table: 'orders', rows: 200_000, bytes: 50_000_000, inserts, updates: 0, deletes: 0, partitioned: false, timeColumn: 'created_at', indexes: [{ name: 'orders_pkey', columns: ['id'] }] }],
})
const cacheProposal = () => adviseStorage(byId(T0, 0), byId(T0 + 10 * MIN, 180_000)).find((entry) => entry.rule === 'cache')!

describe('cache plans on the live hive', () => {
  it('give each proposal its own id, the front’s terms in words and a forecast due in five minutes', () => {
    const plan = liveCachePlan(cacheProposal(), T0 + 10 * MIN)
    expect(checkPlan(plan)).toBeNull()
    expect(ruleIdOf(plan.id)).toBe('storage-cache-letok.orders.GET /orders/:id')
    expect(plan.explanation.endsWith(LIVE_CACHE_NOTE)).toBe(true)
    expect(plan.expected).toEqual([{ metric: 'route_db_reads_per_s', from: 300, to: 6, withinMin: 5 }])
    expect(cacheChangeOf(plan)).toEqual({ app: 'letok', schema: 'orders', route: 'GET /orders/:id', ttlSeconds: 3600 })
    expect(liveRuleOf(plan)).toBe('cache')
    expect(liveRuleOf(liveIndexPlan(proposal(), T0))).toBe('index')
  })

  it('refuse a route that is not a plain GET, a time out of bounds, a rollback that is not the exact off', () => {
    const plan = liveCachePlan(cacheProposal(), T0)
    const op = plan.ops[0]!
    const changed = (ops: Plan['ops'], rollback = plan.rollback) => cacheChangeOf({ ...plan, ops, rollback })
    expect(changed([{ ...op, params: { ...op.params, route: 'POST /orders' } }], [{ ...plan.rollback[0]!, params: { route: 'POST /orders', ttlSeconds: 0 } }])).toHaveProperty('problem')
    expect(changed([{ ...op, params: { ...op.params, route: 'GET /orders/*' } }])).toHaveProperty('problem')
    expect(changed([{ ...op, params: { ...op.params, ttlSeconds: 7200 } }])).toHaveProperty('problem')
    expect(changed([{ ...op, params: { ...op.params, ttlSeconds: 1.5 } }])).toHaveProperty('problem')
    expect(changed(plan.ops, [{ ...plan.rollback[0]!, params: { route: 'GET /orders/:id', ttlSeconds: 60 } }])).toHaveProperty('problem')
    expect(cacheChangeOf(liveIndexPlan(proposal(), T0))).toHaveProperty('problem')
  })

  it('measure a route’s database reads and the writes under it', () => {
    expect(routeRate(byId(T0, 0), byId(T0 + MIN, 6_000, 60), { schema: 'orders', route: 'GET /orders/:id' })).toEqual({ readsPerSecond: 100, writesPerSecond: 1, statements: 1 })
    expect(routeRate(byId(T0, 0), byId(T0 + MIN, 6_000), { schema: 'orders', route: 'GET /orders' }).statements).toBe(0)
  })
})
