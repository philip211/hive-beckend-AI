import { Plan } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { describe, expect, it } from 'vitest'
import { adviseStorage, measure, type StatementStat, type StorageSnapshot, type TableStat } from './index.ts'

const checkPlan = compileCheck(Plan, 'plan')
const HOUR = 3600 * 1000
const T0 = Date.parse('2026-12-08T10:00:00Z')

const table = (name: string, extra: Partial<TableStat> = {}): TableStat => ({
  schema: 'menu',
  table: name,
  rows: 1_000,
  bytes: 1_000_000,
  inserts: 0,
  updates: 0,
  deletes: 0,
  partitioned: false,
  indexes: [{ name: `${name}_pkey`, columns: ['id'] }],
  ...extra,
})

const statement = (queryId: string, extra: Partial<StatementStat> = {}): StatementStat => ({
  queryId,
  query: 'select 1',
  schema: 'menu',
  table: 'dishes',
  kind: 'read',
  calls: 0,
  totalMs: 0,
  filters: [],
  seqScan: false,
  ...extra,
})

/** Two snapshots an hour apart: `grow` says what each counter gained over the hour. */
const hour = (statements: StatementStat[], tables: TableStat[], grow: (snapshot: StorageSnapshot) => StorageSnapshot) => {
  const before: StorageSnapshot = { app: 'sushipak', at: T0, statements, tables }
  return [before, grow(structuredClone({ ...before, at: T0 + HOUR }))] as const
}

const advise = (...args: Parameters<typeof hour>) => adviseStorage(...hour(...args))

describe('measure', () => {
  it('turns cumulative counters into rates, and measures from zero after a stats reset', () => {
    const [before, after] = hour([statement('q1', { calls: 1_000, totalMs: 10_000 })], [table('dishes', { inserts: 500 })], (snapshot) => {
      snapshot.statements[0].calls = 1_000 + 3_600
      snapshot.statements[0].totalMs = 10_000 + 7_200
      snapshot.tables[0].inserts = 100 // went down: reset
      return snapshot
    })
    const { statements, tables } = measure(before, after)
    expect(statements[0]).toMatchObject({ perSecond: 1, meanMs: 2 })
    expect(tables[0].writesPerSecond).toBeCloseTo(100 / 3600)
    expect(() => measure(after, before)).toThrow()
  })
})

describe('adviseStorage', () => {
  it('caches a route read 500 times a second over data that changes once a day', () => {
    const proposals = advise(
      [statement('menu', { route: 'GET /menu', table: 'dishes' })],
      [table('dishes')],
      (snapshot) => {
        snapshot.statements[0].calls = 500 * 3600
        snapshot.tables[0].updates = 0
        return snapshot
      },
    )
    expect(proposals).toHaveLength(1)
    const [cache] = proposals
    expect(cache).toMatchObject({ rule: 'cache', risk: 'A', source: 'rule', checks: ['auto-rollback'] })
    expect(cache.plan.ops[0]).toEqual({ op: 'set-cache', target: 'sushipak.menu', params: { route: 'GET /menu', ttlSeconds: 3600 } })
    expect(cache.plan.rollback[0].params.ttlSeconds).toBe(0)
    expect(cache.plan.expected[0]).toMatchObject({ metric: 'route_db_reads_per_s', from: 500, to: 10 })
    expect(checkPlan(cache.plan)).toBeNull()
  })

  it('does not cache a hot route whose data changes every few seconds, or a route it cannot tie to a table', () => {
    const proposals = advise(
      [statement('menu', { route: 'GET /menu' }), statement('stock', { route: 'GET /stock', table: 'unknown' })],
      [table('dishes')],
      (snapshot) => {
        snapshot.statements[0].calls = 500 * 3600
        snapshot.statements[1].calls = 500 * 3600
        snapshot.tables[0].updates = 1_200 // one every 3 s
        return snapshot
      },
    )
    expect(proposals).toEqual([])
  })

  it('proposes an index for a slow whole-table read by a column no index starts with, and prices the writes', () => {
    const orders = table('orders', { schema: 'orders', rows: 2_000_000 })
    const slow = statement('by-date', { schema: 'orders', table: 'orders', seqScan: true, filters: [{ column: 'created_at' }] })
    const proposals = advise([slow], [orders], (snapshot) => {
      snapshot.statements[0].calls = 3_600
      snapshot.statements[0].totalMs = 3_600 * 380
      snapshot.tables[0].inserts = 360_000 // 100 a second
      return snapshot
    })
    expect(proposals).toHaveLength(1)
    const [index] = proposals
    expect(index).toMatchObject({ rule: 'index', risk: 'B', checks: ['hypothetical-index', 'masked-copy', 'traffic-replay'] })
    expect(index.plan.ops[0].params).toMatchObject({ table: 'orders', columns: ['created_at'], concurrently: true })
    expect(index.plan.rollback[0]).toMatchObject({ op: 'drop-index', params: { name: 'orders_created_at_idx' } })
    expect(index.plan.expected).toEqual([
      { metric: 'statement_mean_ms', from: 380, to: 19, withinMin: 30 },
      { metric: 'write_overhead_percent', from: 0, to: 2, withinMin: 30 },
    ])
    expect(index.plan.explanation).toMatch(/оценка правила/)
    expect(checkPlan(index.plan)).toBeNull()
  })

  it('leaves alone a slow read already covered by an index, and a small table', () => {
    const covered = table('orders', { rows: 2_000_000, indexes: [{ name: 'orders_created_at_idx', columns: ['created_at', 'id'] }] })
    const small = table('tags', { rows: 500 })
    const proposals = advise(
      [
        statement('a', { table: 'orders', seqScan: true, filters: [{ column: 'created_at' }] }),
        statement('b', { table: 'tags', seqScan: true, filters: [{ column: 'name' }] }),
      ],
      [covered, small],
      (snapshot) => {
        snapshot.statements.forEach((s) => Object.assign(s, { calls: 100, totalMs: 100 * 500 }))
        return snapshot
      },
    )
    expect(proposals).toEqual([])
  })

  it('partitions a time-ordered table growing by millions a week, as a class C plan for a person', () => {
    const events = table('events', { schema: 'audit', rows: 9_000_000, timeColumn: 'at' })
    const proposals = advise([], [events], (snapshot) => {
      snapshot.tables[0].inserts = 10_000 // 1.68 M a week
      return snapshot
    })
    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({ rule: 'partition', risk: 'C', checks: ['masked-copy', 'traffic-replay', 'client-compat', 'human'] })
    expect(proposals[0].plan.ops[0].params).toEqual({ table: 'events', column: 'at', interval: 'month' })
    expect(proposals[0].plan.rollback[0]).toMatchObject({ op: 'revert-expand', params: { change: 'partition-table' } })
    expect(checkPlan(proposals[0].plan)).toBeNull()
  })

  it('moves a JSONB field filtered on often into its own column, once', () => {
    const filter = { column: 'data', path: ['delivery', 'zone'] }
    const read = (id: string) => statement(id, { schema: 'orders', table: 'orders', filters: [filter] })
    const grow = (snapshot: StorageSnapshot) => {
      snapshot.statements[0].calls = 15 * 3600
      snapshot.statements[1].calls = 10 * 3600
      snapshot.statements[1].totalMs = 10 * 3600 * 40
      return snapshot
    }
    const proposals = advise([read('a'), read('b')], [table('orders', { schema: 'orders' })], grow)
    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({ rule: 'jsonb', risk: 'C', title: 'Колонка delivery_zone из data в orders' })
    expect(proposals[0].plan.explanation).toContain("data->'delivery'->>'zone'")
    expect(proposals[0].plan.rationale[0]).toEqual({ signal: 'jsonb_filter_per_s', value: 25, baseline: 20 })
    expect(checkPlan(proposals[0].plan)).toBeNull()

    const promoted = advise([read('a'), read('b')], [table('orders', { schema: 'orders', promoted: ['delivery.zone'] })], grow)
    expect(promoted).toEqual([])
  })

  it('indexes a JSONB key read as text by a slow whole-table read, and keeps the column advice for when that is not enough', () => {
    const slow = statement('promo', {
      schema: 'orders',
      table: 'orders',
      filters: [{ column: 'details', path: ['promo'], asText: true }],
      seqScan: true,
    })
    const grow = (snapshot: StorageSnapshot) => {
      snapshot.statements[0].calls = 30 * 3600
      snapshot.statements[0].totalMs = 30 * 3600 * 140
      return snapshot
    }
    const orders = (indexes: TableStat['indexes']) => [table('orders', { schema: 'orders', rows: 300_000, indexes })]
    const proposals = advise([slow], orders([{ name: 'orders_pkey', columns: ['id'] }]), grow)
    expect(proposals.map((proposal) => proposal.rule)).toEqual(['index'])
    const [index] = proposals
    expect(index).toMatchObject({ risk: 'B', title: "Индекс orders (details->>'promo')" })
    expect(index.plan.id).toBe('storage-index-sushipak.orders.orders.details.promo')
    expect(index.plan.ops[0]).toEqual({
      op: 'add-index',
      target: 'sushipak.orders',
      params: { table: 'orders', columns: ['details'], path: ['promo'], name: 'orders_details_promo_idx', concurrently: true },
    })
    expect(index.plan.rollback[0]).toEqual({ op: 'drop-index', target: 'sushipak.orders', params: { name: 'orders_details_promo_idx', concurrently: true } })
    expect(index.plan.explanation).toContain('код соты менять не нужно')
    expect(checkPlan(index.plan)).toBeNull()

    // the catalog writes the expression its own way: the index is recognised and not proposed again
    const indexed = advise([slow], orders([{ name: 'orders_details_promo_idx', columns: ["(details ->> 'promo'::text)"] }]), grow)
    expect(indexed.map((proposal) => proposal.rule)).toEqual(['jsonb'])

    // read as JSON, not as text: no index the read would use, only the column advice
    const asJson = advise([{ ...slow, filters: [{ column: 'details', path: ['promo'] }] }], orders([]), grow)
    expect(asJson.map((proposal) => proposal.rule)).toEqual(['jsonb'])
    // a key that would need quoting is not indexed by a rule
    const odd = advise([{ ...slow, filters: [{ column: 'details', path: ['promo code'], asText: true }] }], orders([]), grow)
    expect(odd.map((proposal) => proposal.rule)).toEqual(['jsonb'])
  })

  it('puts the most reversible first and skips plans already waiting for a decision', () => {
    const [before, after] = hour(
      [statement('menu', { route: 'GET /menu' })],
      [table('dishes'), table('events', { rows: 5_000_000, timeColumn: 'at' })],
      (snapshot) => {
        snapshot.statements[0].calls = 300 * 3600
        snapshot.tables[1].inserts = 20_000
        return snapshot
      },
    )
    const all = adviseStorage(before, after)
    expect(all.map((proposal) => proposal.risk)).toEqual(['A', 'C'])
    const waiting = adviseStorage(before, after, { pending: new Set([all[1].plan.id]) })
    expect(waiting.map((proposal) => proposal.rule)).toEqual(['cache'])
  })
})
