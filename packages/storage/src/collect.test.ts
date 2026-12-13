import { describe, expect, it } from 'vitest'
import { collectCell, filtersOf, kindOf, readPlan, routeOf, snapshotOf, type Client } from './collect.ts'
import { adviseStorage } from './advise.ts'

const orderColumns = new Set(['id', 'customer_id', 'total_minor', 'currency', 'items', 'created_at'])

describe('reading statements', () => {
  it('tells reads from writes and skips what is not a statement on tables', () => {
    expect(kindOf('SELECT id FROM orders WHERE id = $1')).toBe('read')
    expect(kindOf('/* route: GET /orders */ select * from orders')).toBe('read')
    expect(kindOf('WITH moved AS (DELETE FROM outbox RETURNING id) SELECT count(*) FROM moved')).toBe('write')
    expect(kindOf('SELECT id FROM outbox WHERE sent_at IS NULL FOR UPDATE SKIP LOCKED')).toBe('write')
    expect(kindOf('INSERT INTO orders (id) VALUES ($1)')).toBe('write')
    expect(kindOf('BEGIN')).toBeNull()
    expect(kindOf('SET search_path = orders')).toBeNull()
    expect(routeOf('/* route: GET /catalog */ SELECT * FROM items')).toBe('GET /catalog')
    expect(routeOf('SELECT 1')).toBeUndefined()
  })

  it('finds the columns of a filter, a JSONB key path as one filter of its own', () => {
    expect(filtersOf('(customer_id = $1)', orderColumns)).toEqual([{ column: 'customer_id' }])
    expect(filtersOf("(((items -> 'delivery'::text) ->> 'zone'::text) = $1)", orderColumns)).toEqual([{ column: 'items', path: ['delivery', 'zone'], asText: true }])
    // read as JSON (->), not as text: an index on the text expression would not serve it
    expect(filtersOf("((items -> 'delivery'::text) = $1)", orderColumns)).toEqual([{ column: 'items', path: ['delivery'] }])
    expect(filtersOf('((created_at >= $1) AND (created_at < $2) AND (lower((currency)::text) = $3))', orderColumns)).toEqual([{ column: 'created_at' }, { column: 'currency' }])
    // a string that happens to name a column is not a filter on it
    expect(filtersOf("(status = 'currency'::text)", orderColumns)).toEqual([])
    // a key the text does not name (pg_stat_statements made it $2), or a JSON operator: not a filter on the whole column
    expect(filtersOf('((items ->> $2) = $1)', orderColumns)).toEqual([])
    expect(filtersOf('((items @> $1) AND (customer_id = $2))', orderColumns)).toEqual([{ column: 'customer_id' }])
  })

  it('reads the table, the filters and a whole-table scan from a generic plan', () => {
    const columns = new Map([['orders', orderColumns]])
    const seq = { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Schema: 'orders', Filter: '(customer_id = $1)' }
    expect(readPlan({ 'Node Type': 'Limit', Plans: [seq] }, 'orders', 'read', columns)).toEqual({ table: 'orders', filters: [{ column: 'customer_id' }], seqScan: true })
    const byId = { 'Node Type': 'Index Scan', 'Relation Name': 'orders', Schema: 'orders', 'Index Cond': '(id = $1)' }
    expect(readPlan(byId, 'orders', 'read', columns)).toEqual({ table: 'orders', filters: [{ column: 'id' }], seqScan: false })
    const insert = { 'Node Type': 'ModifyTable', 'Relation Name': 'orders', Schema: 'orders', Plans: [{ 'Node Type': 'Result' }] }
    expect(readPlan(insert, 'orders', 'write', columns)).toEqual({ table: 'orders', filters: [], seqScan: false })
    expect(readPlan({ 'Node Type': 'Result' }, 'orders', 'read', columns)).toBeNull()
    // another schema's table is not this cell's
    expect(readPlan({ ...seq, Schema: 'receipts' }, 'orders', 'read', columns)).toBeNull()
  })
})

/** Answers the collector's queries the way Postgres would for the orders cell. */
const fakeCell = ({ explainFails = false } = {}) => {
  const asked: string[] = []
  let released: unknown = 'not yet'
  const client: Client = {
    query: async (text, values) => {
      asked.push(text.trim().split('\n')[0]!)
      if (text.includes('current_schema() AS schema')) return { rows: [{ schema: 'orders' }] }
      if (text.includes('pg_total_relation_size'))
        return { rows: [{ table: 'orders', partitioned: false, rows: 150_000, bytes: 5e7, inserts: 150_000, updates: 0, deletes: 0 }] }
      if (text.includes('FROM pg_index')) return { rows: [{ table: 'orders', name: 'orders_pkey', columns: ['id'] }] }
      if (text.includes('format_type')) return { rows: [...orderColumns].map((column) => ({ table: 'orders', column, type: column === 'created_at' ? 'timestamp with time zone' : 'text' })) }
      if (text.includes('FROM pg_stats'))
        return { rows: [{ table: 'orders', column: 'created_at', correlation: 0.99 }, { table: 'orders', column: 'id', correlation: 0.01 }] }
      if (text.includes('pg_stat_statements')) {
        expect(values).toEqual([200])
        return {
          rows: [
            { query_id: '1', query: 'INSERT INTO orders (id, customer_id) VALUES ($1, $2)', calls: 150_000, total_ms: 300_000 },
            { query_id: '2', query: 'SELECT id FROM orders WHERE customer_id = $1', calls: 900, total_ms: 180_000 },
            { query_id: '3', query: 'SELECT relname FROM pg_class', calls: 5, total_ms: 1 },
            { query_id: '4', query: 'SELECT 1; DROP TABLE orders', calls: 1, total_ms: 1 },
          ],
        }
      }
      if (text.startsWith('EXPLAIN')) {
        if (explainFails) throw new Error('canceling statement due to statement timeout')
        const plan = text.includes('INSERT')
          ? { 'Node Type': 'ModifyTable', 'Relation Name': 'orders', Schema: 'orders' }
          : { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Schema: 'orders', Filter: '(customer_id = $1)' }
        return { rows: [{ 'QUERY PLAN': [{ Plan: plan }] }] }
      }
      return { rows: [] }
    },
    release: (error) => (released = error),
  }
  return { pool: { connect: async () => client }, asked, released: () => released }
}

describe('collecting a cell', () => {
  it('reads its tables and explains its own statements in read-only transactions, never the catalog’s or a double one', async () => {
    const cell = fakeCell()
    const part = await collectCell(cell.pool)
    expect(part.schema).toBe('orders')
    expect(part.tables).toEqual([
      { schema: 'orders', table: 'orders', rows: 150_000, bytes: 5e7, inserts: 150_000, updates: 0, deletes: 0, partitioned: false, timeColumn: 'created_at', indexes: [{ name: 'orders_pkey', columns: ['id'] }] },
    ])
    expect(part.statements.map((statement) => [statement.queryId, statement.kind, statement.table, statement.seqScan, statement.filters])).toEqual([
      ['1', 'write', 'orders', false, []],
      ['2', 'read', 'orders', true, [{ column: 'customer_id' }]],
    ])
    const explains = cell.asked.filter((text) => text.startsWith('EXPLAIN'))
    expect(explains).toHaveLength(2)
    expect(cell.asked.filter((text) => text === 'BEGIN READ ONLY')).toHaveLength(2)
    expect(cell.asked.filter((text) => text === 'ROLLBACK')).toHaveLength(2)
    expect(cell.released()).toBeUndefined()
  })

  it('leaves out a statement whose plan cannot be built, and still rolls back', async () => {
    const cell = fakeCell({ explainFails: true })
    const part = await collectCell(cell.pool)
    expect(part.statements).toEqual([])
    expect(cell.asked.filter((text) => text === 'ROLLBACK')).toHaveLength(2)
  })

  it('makes a snapshot the advisor reads: a fast-growing table with a time column is worth partitions', async () => {
    const before = snapshotOf('letok', 0, [await collectCell(fakeCell().pool)])
    const after = structuredClone({ ...before, at: 3600_000 })
    after.tables[0]!.inserts += 360_000 // 100 a second
    const proposals = adviseStorage(before, after)
    expect(proposals.map((proposal) => proposal.rule)).toContain('partition')
    expect(proposals.find((proposal) => proposal.rule === 'partition')?.plan.target).toEqual({ app: 'letok', cell: 'orders' })
  })
})

describe('a JSONB key pg_stat_statements replaced with a parameter', () => {
  /** The orders cell with one read by a promo code inside `items`; `sessions` is what pg_stat_activity shows. */
  const cell = (sessions: { query_id: string; query: string }[]) => {
    const explained: string[] = []
    const client: Client = {
      query: async (text) => {
        if (text.includes('current_schema() AS schema')) return { rows: [{ schema: 'orders' }] }
        if (text.includes('pg_total_relation_size')) return { rows: [{ table: 'orders', partitioned: false, rows: 300_000, bytes: 1, inserts: 0, updates: 0, deletes: 0 }] }
        if (text.includes('format_type')) return { rows: [...orderColumns].map((column) => ({ table: 'orders', column, type: 'text' })) }
        if (text.includes('pg_stat_activity')) return { rows: sessions }
        if (text.includes('pg_stat_statements')) return { rows: [{ query_id: '7', query: "SELECT id FROM orders WHERE items->>$2 = $1", calls: 100, total_ms: 20_000 }] }
        if (text.startsWith('EXPLAIN')) {
          explained.push(text)
          const key = text.includes("'promo'") ? "'promo'::text" : '$2'
          return { rows: [{ 'QUERY PLAN': [{ Plan: { 'Node Type': 'Seq Scan', 'Relation Name': 'orders', Schema: 'orders', Filter: `((items ->> ${key}) = $1)` } }] }] }
        }
        return { rows: [] }
      },
      release: () => undefined,
    }
    return { pool: { connect: async () => client }, explained }
  }

  it('explains the text a session of the cell ran, which still names the key', async () => {
    const sessions = [{ query_id: '7', query: "SELECT id FROM orders WHERE items->>'promo' = $1" }]
    const { pool, explained } = cell(sessions)
    const part = await collectCell(pool)
    expect(part.statements[0]).toMatchObject({ queryId: '7', query: 'SELECT id FROM orders WHERE items->>$2 = $1', filters: [{ column: 'items', path: ['promo'], asText: true }], seqScan: true })
    expect(explained[0]).toContain("items->>'promo'")
  })

  it('without such a session, leaves the key out rather than take the whole column for the filter', async () => {
    const part = await collectCell(cell([{ query_id: '8', query: "SELECT id FROM orders WHERE items->>'other' = $1" }]).pool)
    expect(part.statements[0]).toMatchObject({ queryId: '7', filters: [], seqScan: true })
  })
})
