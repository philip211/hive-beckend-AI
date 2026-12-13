import type { Filter, StatementStat, StorageSnapshot, TableIndex, TableStat } from './snapshot.ts'

/**
 * The storage collector (ADR-0009): reads how a cell uses its schema, with the cell's own role and
 * nothing more. pg_stat_statements shows a role only its own statements, pg_stat_user_tables and the
 * catalog show its tables, and EXPLAIN (GENERIC_PLAN) runs as the cell in a read-only transaction, so
 * collecting never needs a right the cell does not already have. Statements are explained, never run.
 *
 * Needs Postgres 16+ (GENERIC_PLAN) and pg_stat_statements in shared_preload_libraries, created in the
 * app's database in schema hive_stats, which every cell of the app may use (infra/postgres/system.sql).
 */

/** What the collector needs from a database client; pg's PoolClient fits it. */
export type Client = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>; release: (error?: Error | boolean) => void }
/** pg's Pool fits it: every explain runs on one connection, in its own read-only transaction. */
export type Connectable = { connect: () => Promise<Client> }

export type CollectOptions = {
  /** Most expensive statements first, at most this many. */
  maxStatements?: number
  /** A timestamp column whose order follows the rows' order this closely is the table's time column. */
  minTimeCorrelation?: number
  /** Planning one statement may take this long. */
  explainTimeoutMs?: number
}

const IDENT = /[A-Za-z_][A-Za-z0-9_$]*/g

const WHO = 'SELECT current_schema() AS schema'

const TABLES = `
SELECT c.relname AS "table", c.relkind = 'p' AS partitioned,
  greatest(coalesce(s.n_live_tup, 0), c.reltuples, 0)::float8 AS rows,
  pg_total_relation_size(c.oid)::float8 AS bytes,
  coalesce(s.n_tup_ins, 0)::float8 AS inserts, coalesce(s.n_tup_upd, 0)::float8 AS updates, coalesce(s.n_tup_del, 0)::float8 AS deletes
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND NOT c.relispartition AND c.relname <> 'schema_migrations'`

/** Index columns in order; an expression index names its expression. */
const INDEXES = `
SELECT t.relname AS "table", i.relname AS name,
  array(
    SELECT coalesce(a.attname::text, pg_get_indexdef(x.indexrelid, k.n::int, true))
    FROM unnest(x.indkey::int2[]) WITH ORDINALITY AS k(attnum, n)
    LEFT JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum AND k.attnum > 0
    WHERE k.n <= x.indnkeyatts
    ORDER BY k.n
  ) AS columns
FROM pg_index x
JOIN pg_class i ON i.oid = x.indexrelid
JOIN pg_class t ON t.oid = x.indrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE n.nspname = current_schema()`

const COLUMNS = `
SELECT c.relname AS "table", a.attname AS "column", format_type(a.atttypid, a.atttypmod) AS type
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`

/**
 * The text each session of the role ran last, by query id. pg_stat_statements keeps a statement with
 * its constants replaced by $n, a JSONB key too (details->>$2); a session's own text still has it
 * (details->>'promo'). A role sees the text of its own sessions only.
 */
const ACTIVITY = `
SELECT query_id::text AS query_id, query FROM pg_stat_activity
WHERE usename = current_user AND pid <> pg_backend_pid() AND query_id IS NOT NULL AND query <> ''`

/** A JSONB key the normalised text no longer names: details->>$2, data #> $1. */
const KEY_AS_PARAMETER = /(->>?|#>>?)\s*\$\d+/

/** Visible only for columns the role may read: the cell's own. */
const CORRELATION = `SELECT tablename AS "table", attname AS "column", correlation::float8 AS correlation FROM pg_stats WHERE schemaname = current_schema() AND correlation IS NOT NULL`

const STATEMENTS = `
SELECT queryid::text AS query_id, query, calls::float8 AS calls, total_exec_time::float8 AS total_ms
FROM hive_stats.pg_stat_statements
WHERE userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
  AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND toplevel AND queryid IS NOT NULL
ORDER BY total_exec_time DESC
LIMIT $1`

/** The hive's own queries and the catalog's: not the cell's workload. */
const NOT_WORKLOAD = /\b(pg_catalog|pg_stat\w*|pg_class|pg_namespace|pg_attribute|pg_index|pg_roles|pg_database|hive_stats|information_schema|schema_migrations)\b/i

/** read, write, or null for anything that is not a plain statement on tables. */
export const kindOf = (query: string): StatementStat['kind'] | null => {
  const text = query.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').trim()
  const first = /^\(?\s*(\w+)/.exec(text)?.[1]?.toLowerCase()
  if (first === 'insert' || first === 'update' || first === 'delete' || first === 'merge') return 'write'
  if (first === 'select' || first === 'with' || first === 'table') {
    if (/\b(insert|update|delete|merge)\b/i.test(text) || /\bfor\s+(no\s+key\s+)?update\b/i.test(text)) return 'write'
    return 'read'
  }
  return null
}

/** A cell may name the route a statement serves in a comment: \/* route: GET \/orders *\/. */
export const routeOf = (query: string) => /\/\*\s*route\s*[:=]\s*([^*]+?)\s*\*\//i.exec(query)?.[1]

/** One statement only: a text that holds more is not explained at all. */
const single = (query: string) => !query.replace(/'(?:[^']|'')*'/g, "''").replace(/;\s*$/, '').includes(';')

/**
 * The columns an expression from a plan filters on. `known` is the table's columns, so functions,
 * types and keywords are not mistaken for them. A JSONB key path (data -> 'a' ->> 'b') is one filter
 * with its path, and the column is not also counted as a plain filter.
 */
export const filtersOf = (expression: string, known: ReadonlySet<string>): Filter[] => {
  const filters: Filter[] = []
  const seen = new Set<string>()
  const add = (filter: Filter) => {
    const key = `${filter.column}:${filter.path?.join('.') ?? ''}`
    if (seen.has(key)) return
    seen.add(key)
    filters.push(filter)
  }
  const casts = expression.replace(/::[a-z_ ]+(\[\])?/gi, '')
  const json = /\b([A-Za-z_][A-Za-z0-9_]*)\b((?:\s*\)?\s*->>?\s*'(?:[^']|'')*')+)/g
  const rest = casts.replace(json, (match, column: string, chain: string) => {
    if (!known.has(column)) return match
    const path = [...chain.matchAll(/'((?:[^']|'')*)'/g)].map((step) => step[1]!.replace(/''/g, "'"))
    // the last arrow says how the key is read: ->> as text, which an index on the same expression serves
    const arrows = [...chain.matchAll(/->>?/g)]
    add({ column, path, ...(arrows.at(-1)?.[0] === '->>' ? { asText: true } : {}) })
    return ' '
  })
  // a JSONB column read by a key the text does not name (->> $1), or by a JSON operator (@>, ?): not a
  // filter on the column's whole value, and no key to put an index on either
  const unnamed = rest.replace(/\b([A-Za-z_][A-Za-z0-9_]*)\b(?:\s*\)?\s*(?:->>?|#>>?)\s*\$\d+)+/g, (match, column: string) => (known.has(column) ? ' ' : match))
  const jsonOperand = new Set([...unnamed.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b\s*\)?\s*(?:@>|<@|\?\||\?&|\?)/g)].map((match) => match[1]!))
  const plain = unnamed.replace(/'(?:[^']|'')*'/g, ' ').replace(/\$\d+/g, ' ')
  for (const [word] of plain.matchAll(IDENT)) if (known.has(word) && !jsonOperand.has(word)) add({ column: word })
  return filters
}

type PlanNode = {
  'Node Type'?: string
  'Relation Name'?: string
  Schema?: string
  Filter?: string
  'Index Cond'?: string
  'Recheck Cond'?: string
  Plans?: PlanNode[]
}

const walk = (node: PlanNode, visit: (node: PlanNode) => void) => {
  visit(node)
  for (const child of node.Plans ?? []) walk(child, visit)
}

/**
 * What a generic plan says about a statement: the table it works on in the cell's schema (the table a
 * write changes, or the first one a read scans), the columns it filters by and whether it reads the
 * whole table. null when the plan touches no table of the schema.
 */
export const readPlan = (plan: PlanNode, schema: string, kind: StatementStat['kind'], columns: ReadonlyMap<string, ReadonlySet<string>>) => {
  const nodes: PlanNode[] = []
  walk(plan, (node) => node['Relation Name'] && (node.Schema ?? schema) === schema && nodes.push(node))
  const modify = kind === 'write' ? nodes.find((node) => node['Node Type'] === 'ModifyTable') : undefined
  const table = (modify ?? nodes[0])?.['Relation Name']
  if (!table) return null
  const known = columns.get(table) ?? new Set<string>()
  const scans = nodes.filter((node) => node['Relation Name'] === table && node['Node Type'] !== 'ModifyTable')
  const filters = new Map<string, Filter>()
  for (const scan of scans) {
    for (const expression of [scan.Filter, scan['Index Cond'], scan['Recheck Cond']]) {
      if (!expression) continue
      for (const filter of filtersOf(expression, known)) filters.set(`${filter.column}:${filter.path?.join('.') ?? ''}`, filter)
    }
  }
  return { table, filters: [...filters.values()], seqScan: scans.some((node) => node['Node Type'] === 'Seq Scan') }
}

const TIME_TYPE = /^timestamp|^date$/

/**
 * One cell's part of its app's snapshot: its tables and its statements. Statements whose plan cannot
 * be built (a dropped table, a timeout) are left out of this snapshot; the next one tries again.
 */
export const collectCell = async (pool: Connectable, { maxStatements = 200, minTimeCorrelation = 0.9, explainTimeoutMs = 2_000 }: CollectOptions = {}) => {
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    const schema = String((await client.query(WHO)).rows[0]?.schema ?? '')
    if (!schema) throw new Error('the role has no schema of its own (search_path)')
    const [tables, indexes, columnRows, correlations, statementRows, activity] = [
      (await client.query(TABLES)).rows,
      (await client.query(INDEXES)).rows,
      (await client.query(COLUMNS)).rows,
      (await client.query(CORRELATION)).rows,
      (await client.query(STATEMENTS, [maxStatements])).rows,
      (await client.query(ACTIVITY)).rows,
    ]
    const sessionText = new Map<string, string>()
    for (const row of activity) sessionText.set(String(row.query_id), String(row.query))

    const columns = new Map<string, Set<string>>()
    const types = new Map<string, string>()
    for (const row of columnRows) {
      columns.set(row.table, (columns.get(row.table) ?? new Set()).add(row.column))
      types.set(`${row.table}.${row.column}`, String(row.type))
    }
    const indexesOf = new Map<string, TableIndex[]>()
    for (const row of indexes) indexesOf.set(row.table, [...(indexesOf.get(row.table) ?? []), { name: row.name, columns: (row.columns as string[]).filter(Boolean) }])
    const timeColumns = new Map<string, { column: string; correlation: number }>()
    for (const row of correlations) {
      if (!TIME_TYPE.test(types.get(`${row.table}.${row.column}`) ?? '') || row.correlation < minTimeCorrelation) continue
      const best = timeColumns.get(row.table)
      if (!best || row.correlation > best.correlation) timeColumns.set(row.table, { column: row.column, correlation: row.correlation })
    }

    const tableStats: TableStat[] = tables.map((row) => ({
      schema,
      table: row.table,
      rows: Math.round(Number(row.rows)),
      bytes: Number(row.bytes),
      inserts: Number(row.inserts),
      updates: Number(row.updates),
      deletes: Number(row.deletes),
      partitioned: Boolean(row.partitioned),
      ...(timeColumns.has(row.table) ? { timeColumn: timeColumns.get(row.table)!.column } : {}),
      indexes: indexesOf.get(row.table) ?? [],
    }))

    const statements: StatementStat[] = []
    for (const row of statementRows) {
      const query = String(row.query)
      const kind = kindOf(query)
      if (!kind || NOT_WORKLOAD.test(query) || !single(query)) continue
      // the plan of a session's own text, when the normalised one lost a JSONB key: the key is what an index is on
      const own = KEY_AS_PARAMETER.test(query) ? sessionText.get(String(row.query_id)) : undefined
      const explained = own && single(own) && kindOf(own) === kind && !NOT_WORKLOAD.test(own) ? own : query
      let plan: PlanNode | undefined
      try {
        await client.query('BEGIN READ ONLY')
        await client.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.round(explainTimeoutMs))}`)
        const result = await client.query(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${explained}`)
        const cell = result.rows[0]?.['QUERY PLAN']
        plan = (typeof cell === 'string' ? JSON.parse(cell) : cell)?.[0]?.Plan
      } catch {
        plan = undefined
      } finally {
        await client.query('ROLLBACK')
      }
      const read = plan ? readPlan(plan, schema, kind, columns) : null
      if (!read) continue
      const route = routeOf(query)
      statements.push({
        queryId: String(row.query_id),
        query: query.slice(0, 4000),
        schema,
        table: read.table,
        kind,
        ...(route ? { route } : {}),
        calls: Number(row.calls),
        totalMs: Number(row.total_ms),
        filters: read.filters,
        seqScan: read.seqScan,
      })
    }
    return { schema, tables: tableStats, statements }
  } catch (error) {
    broken = error as Error
    throw error
  } finally {
    client.release(broken)
  }
}

/** The snapshot of an app's database from its cells' parts. */
export const snapshotOf = (app: string, at: number, parts: { tables: TableStat[]; statements: StatementStat[] }[]): StorageSnapshot => ({
  app,
  at,
  statements: parts.flatMap((part) => part.statements).slice(0, 500),
  tables: parts.flatMap((part) => part.tables).slice(0, 500),
})
