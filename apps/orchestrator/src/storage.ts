import { randomBytes } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { IndexTrial, PlannerEstimate } from '@hive/contracts'
import type { Pool, PoolClient, StorageMigration } from '@hive/cell-kit'
import { indexKeyLabel, jsonKeyExpression, normalizeIndexKey, type IndexChange } from '@hive/storage'

/**
 * Index plans on the live hive (ADR-0009, protocol 1.9). The orchestrator reaches a cell's schema with
 * the cell's own role, straight to Postgres (its migration address), so it can do nothing the cell
 * could not do itself.
 *
 * trialIndex is the canary. Inside a transaction that is always rolled back it copies the table into an
 * unlogged table in the cell's own schema, masking what the index does not need, makes a second copy of
 * that, rebuilds the table's own indexes on both and the new index on one, and measures the slow filter
 * and batches of inserts on the two by turns. An uncommitted table is seen by no other session, and nothing of it outlives the rollback.
 * (Temporary tables would be the obvious place, but the app's database grants its roles CONNECT only.)
 *
 * buildIndex applies the plan: CREATE INDEX CONCURRENTLY, which does not lock writes, and an index
 * that did not come out valid is dropped again.
 *
 * askPlanner comes before the copy (1.11): a hypothetical index (HypoPG) that lives only in this
 * session, and the planner's generic plan of the slow filter without it and with it. An index the
 * planner would not take is not worth copying a table for.
 *
 * dropIndex is the plan's rollback, when the quorum found the index did not do what it promised:
 * DROP INDEX CONCURRENTLY, and only of the index the plan built (same name, same table, same columns).
 *
 * An index on a key inside JSONB (1.13) is the same path with an expression for its key,
 * ("details"->>'promo'): the planner, the copy, the build and the rollback all use it as the cell's
 * read writes it. The copy keeps of that document only the key the index is on.
 */

/** A bigger table is sampled down to about this many rows: the trial measures ratios, not the full size. */
const MAX_COPY_ROWS = 1_000_000
const SAMPLES = 15
const INSERT_ROWS = 5_000
const INSERT_RUNS = 5

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
const literal = (text: string) => `'${text.replaceAll("'", "''")}'`

/**
 * The index's keys as SQL: quoted columns, or the one JSONB key read as text, in brackets, as an index
 * key list and a WHERE clause both take it: ("details"->'a'->>'b').
 */
export const keySql = (change: Pick<IndexChange, 'columns' | 'path'>) =>
  change.path
    ? [`(${quote(change.columns[0]!)}${change.path.map((step, i) => `${i === change.path!.length - 1 ? '->>' : '->'}${literal(step)}`).join('')})`]
    : change.columns.map(quote)

/** The keys the catalog should show for the index, in the form normalizeIndexKey brings them to. */
const expectedKeys = (change: IndexChange) => (change.path ? [jsonKeyExpression(change.columns[0]!, change.path)] : change.columns)

/**
 * The JSONB document cut down to the one key an index is on, at the same depth: the copy keeps what the
 * index reads and nothing else of the document.
 */
const onlyPath = (name: string, path: readonly string[]) => {
  const value = `${name}${path.map((step) => `->${literal(step)}`).join('')}`
  return path.reduceRight((inner, step) => `jsonb_build_object(${literal(step)}, ${inner})`, value)
}
const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

type Column = { name: string; type: string; typname: string; category: string }

const COLUMNS = `
  SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, t.typname, t.typcategory AS category
  FROM pg_attribute a
  JOIN pg_class c ON c.oid = a.attrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_type t ON t.oid = a.atttypid
  WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
  ORDER BY a.attnum`

/** The table's own plain indexes, as column lists: the copy gets them too, so a write costs what it costs. */
const OWN_INDEXES = `
  SELECT array_agg(a.attname::text ORDER BY k.ord) AS columns
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  CROSS JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
  WHERE n.nspname = $1 AND c.relname = $2 AND k.ord <= i.indnkeyatts AND i.indexprs IS NULL
  GROUP BY i.indexrelid
  HAVING bool_and(k.attnum > 0)`

/**
 * What the copy keeps of a column. The index's columns, and times (rows are often read in their
 * order), stay as they are; text keeps its length but not its letters, JSON keeps its size, numbers
 * and flags become zero and false, identifiers are replaced, anything else is left empty.
 */
export const maskedColumn = (column: Column, kept: ReadonlySet<string>, keptPaths: ReadonlyMap<string, readonly string[]> = new Map()) => {
  const name = quote(column.name)
  if (kept.has(column.name) || column.category === 'D' || column.category === 'T') return { sql: name, masked: false }
  const as = (expression: string) => ({ sql: `(${expression})::${column.type} AS ${name}`, masked: true })
  const path = keptPaths.get(column.name)
  if (path && (column.typname === 'json' || column.typname === 'jsonb')) {
    return as(`CASE WHEN ${name} IS NULL THEN NULL ELSE ${onlyPath(`${name}::jsonb`, path)} END`)
  }
  if (column.typname === 'json' || column.typname === 'jsonb') return as(`to_jsonb(repeat('x', greatest(octet_length(${name}::text) - 2, 0)))`)
  if (column.typname === 'uuid') return as(`CASE WHEN ${name} IS NULL THEN NULL ELSE gen_random_uuid() END`)
  if (column.category === 'S') return as(`repeat('x', octet_length(${name}))`)
  if (column.category === 'N') return as('0')
  if (column.category === 'B') return as('false')
  return as('NULL')
}

/** The slow filter as the planner sees it: a generic plan with $n for the values, so nothing of the table is read. */
const filterStatement = (change: IndexChange) =>
  `SELECT * FROM ${quote(change.schema)}.${quote(change.table)} WHERE ${keySql(change).map((key, i) => `${key} = $${i + 1}`).join(' AND ')}`

type PlanNode = { 'Total Cost': number; 'Index Name'?: string; Plans?: PlanNode[] }
export const usesIndex = (node: PlanNode, name: string): boolean => node['Index Name'] === name || (node.Plans ?? []).some((child) => usesIndex(child, name))

/**
 * The planner's estimate with a hypothetical index, or null where the database has no HypoPG the
 * cell's role may use. The hypothetical index belongs to this session only, and the connection is
 * thrown away afterwards, so it is gone with it.
 */
export const askPlanner = async (pool: Pool, change: IndexChange): Promise<PlannerEstimate | null> => {
  const client = await pool.connect()
  try {
    const { rows } = await client.query<{ schema: string; usable: boolean }>(
      `SELECT n.nspname AS schema, has_schema_privilege(n.oid, 'USAGE') AS usable
       FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'hypopg'`,
    )
    const hypopg = rows[0]
    if (!hypopg?.usable) return null
    const explain = async () => {
      const { rows: plan } = await client.query(`EXPLAIN (FORMAT JSON, GENERIC_PLAN) ${filterStatement(change)}`)
      return (plan[0] as { 'QUERY PLAN': { Plan: PlanNode }[] })['QUERY PLAN'][0]!.Plan
    }
    const before = await explain()
    const { rows: created } = await client.query<{ indexname: string }>(`SELECT indexname FROM ${quote(hypopg.schema)}.hypopg_create_index($1)`, [
      `CREATE INDEX ON ${quote(change.schema)}.${quote(change.table)} (${keySql(change).join(', ')})`,
    ])
    const after = await explain()
    return { costBefore: before['Total Cost'], costAfter: after['Total Cost'], used: usesIndex(after, created[0]!.indexname) }
  } finally {
    client.release(true)
  }
}

const executionMs = async (client: PoolClient, statement: string) => {
  const { rows } = await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${statement}`)
  const plan = (rows[0] as { 'QUERY PLAN': { 'Execution Time': number }[] })['QUERY PLAN'][0]!
  return plan['Execution Time']
}

export const trialIndex = async (pool: Pool, change: IndexChange): Promise<IndexTrial> => {
  const client = await pool.connect()
  let failed = false
  const name = `hive_trial_${randomBytes(4).toString('hex')}`
  const plainName = `${name}_plain`
  const indexedName = `${name}_indexed`
  const plain = `${quote(change.schema)}.${quote(plainName)}`
  const indexed = `${quote(change.schema)}.${quote(indexedName)}`
  try {
    await client.query('BEGIN')
    await client.query("SET LOCAL statement_timeout = '240s'")
    await client.query("SET LOCAL lock_timeout = '5s'")
    const { rows: columns } = await client.query<Column>(COLUMNS, [change.schema, change.table])
    if (!columns.length) throw new Error(`таблицы ${change.schema}.${change.table} нет`)
    const missing = change.columns.filter((column) => !columns.some((entry) => entry.name === column))
    if (missing.length) throw new Error(`в ${change.table} нет колонок ${missing.join(', ')}`)
    const document = change.path ? columns.find((entry) => entry.name === change.columns[0]) : undefined
    if (document && document.typname !== 'jsonb' && document.typname !== 'json') throw new Error(`${change.columns[0]} в ${change.table} — ${document.type}, а не JSON`)
    // a whole JSON document as a plain key is not what a read by one of its keys uses: the trial would measure a filter nobody runs
    const whole = change.path ? undefined : columns.find((entry) => change.columns.includes(entry.name) && (entry.typname === 'json' || entry.typname === 'jsonb'))
    if (whole) throw new Error(`${whole.name} — документ JSON целиком: индекс строится по ключу внутри него, а не по всему документу`)

    // a JSONB key's document is cut down to that key (maskedColumn); plain columns are kept whole
    const kept = new Set(change.path ? [] : change.columns)
    const keptPaths = new Map(change.path ? [[change.columns[0]!, change.path]] : [])
    const { rows: own } = await client.query<{ columns: string[] }>(OWN_INDEXES, [change.schema, change.table])
    // a column an existing index is on is kept as well: the copy's indexes have to see real values
    for (const index of own) for (const column of index.columns) kept.add(column)
    const select = columns.map((column) => maskedColumn(column, kept, keptPaths))
    const { rows: size } = await client.query<{ rows: number }>(
      'SELECT greatest(c.reltuples, 0)::float8 AS rows FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2',
      [change.schema, change.table],
    )
    const estimate = Number(size[0]?.rows ?? 0)
    const sample = estimate > MAX_COPY_ROWS ? ` TABLESAMPLE SYSTEM (${((100 * MAX_COPY_ROWS) / estimate).toFixed(4)})` : ''
    const copied = await client.query(
      `CREATE UNLOGGED TABLE ${plain} AS SELECT ${select.map((column) => column.sql).join(', ')} FROM ${quote(change.schema)}.${quote(change.table)}${sample}`,
    )
    // the same masked rows twice: one copy stays as the table is, the other gets the new index
    await client.query(`CREATE UNLOGGED TABLE ${indexed} AS SELECT * FROM ${plain}`)
    for (const [table, copy] of [[plainName, plain], [indexedName, indexed]] as const) {
      for (const [i, index] of own.entries()) await client.query(`CREATE INDEX ${quote(`${table}_own_${i}`)} ON ${copy} (${index.columns.map(quote).join(', ')})`)
    }
    const filter = keySql(change)
    const started = performance.now()
    await client.query(`CREATE INDEX ${quote(`${indexedName}_idx`)} ON ${indexed} (${filter.join(', ')})`)
    const buildMs = performance.now() - started
    const { rows: built } = await client.query<{ bytes: string }>('SELECT pg_relation_size($1::regclass) AS bytes', [`${quote(change.schema)}.${quote(`${indexedName}_idx`)}`])
    await client.query(`ANALYZE ${plain}`)
    await client.query(`ANALYZE ${indexed}`)

    const { rows: values } = await client.query<Record<string, string | null>>(
      `SELECT ${filter.map((_, i) => `k${i}::text AS v${i}`).join(', ')}
       FROM (SELECT DISTINCT ${filter.map((key, i) => `${key} AS k${i}`).join(', ')} FROM ${plain} WHERE ${filter[0]} IS NOT NULL) AS d ORDER BY random() LIMIT ${SAMPLES}`,
    )
    const where = (row: Record<string, string | null>) =>
      filter.map((column, i) => (row[`v${i}`] === null ? `${column} IS NULL` : `${column} = ${client.escapeLiteral(row[`v${i}`]!)}`)).join(' AND ')

    // The live hive keeps working while the trial runs, so its load moves under the measurement. The
    // two copies take turns, read for read and batch for batch: a busy moment falls on both alike.
    const before: number[] = []
    const after: number[] = []
    for (const row of values) {
      for (const [copy, times] of [[plain, before], [indexed, after]] as const) {
        const read = `SELECT * FROM ${copy} WHERE ${where(row)}`
        // the first run warms the cache, the second is counted
        await executionMs(client, read)
        times.push(await executionMs(client, read))
      }
    }
    const insertsBefore: number[] = []
    const insertsAfter: number[] = []
    for (let run = 0; run < INSERT_RUNS; run++) {
      for (const [copy, times] of [[plain, insertsBefore], [indexed, insertsAfter]] as const) {
        times.push(await executionMs(client, `INSERT INTO ${copy} SELECT * FROM ${copy} LIMIT ${INSERT_ROWS}`))
      }
    }
    const beforeMs = before.length ? median(before) : 0
    const afterMs = after.length ? median(after) : 0
    const insertBeforeMs = median(insertsBefore)
    const insertAfterMs = median(insertsAfter)

    return {
      copiedRows: copied.rowCount ?? 0,
      samples: values.length,
      beforeMs,
      afterMs,
      insertRows: INSERT_ROWS,
      insertBeforeMs,
      insertAfterMs,
      buildMs,
      indexBytes: Number(built[0]?.bytes ?? 0),
      maskedColumns: select.flatMap((column, i) => (column.masked ? [columns[i]!.name] : [])),
    }
  } catch (error) {
    failed = true
    throw error
  } finally {
    // the copy and its indexes go with the transaction, whatever happened
    await client.query('ROLLBACK').catch(() => undefined)
    client.release(failed || undefined)
  }
}

/** An index of the schema by name: valid or not, its size, the table it is on and its keys (a column's name, or an expression as the catalog writes it). */
const indexState = async (client: PoolClient, change: IndexChange) => {
  const { rows } = await client.query<{ valid: boolean; bytes: string; table: string; columns: string[] }>(
    `SELECT i.indisvalid AS valid, pg_relation_size(c.oid) AS bytes, t.relname AS table,
            array(SELECT coalesce(a.attname::text, pg_get_indexdef(i.indexrelid, k.ord::int, true))
                  FROM unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord)
                  LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum AND k.attnum > 0
                  WHERE k.ord <= i.indnkeyatts ORDER BY k.ord) AS columns
     FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid JOIN pg_class t ON t.oid = i.indrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2`,
    [change.schema, change.name],
  )
  return rows[0] ?? null
}

const kilobytes = (bytes: string | number) => `${Math.max(1, Math.round(Number(bytes) / 1024))} КБ`

/** Builds the index without locking the table's writes; one that did not come out valid is dropped again. */
export const buildIndex = async (pool: Pool, change: IndexChange): Promise<{ applied: boolean; reason: string }> => {
  const client = await pool.connect()
  const index = `${quote(change.schema)}.${quote(change.name)}`
  const where = `${change.schema}.${change.table} (${indexKeyLabel(change)})`
  const state = () => indexState(client, change)
  try {
    // the connection is thrown away afterwards, so these settings never reach anyone else
    await client.query('SET statement_timeout = 0')
    await client.query("SET lock_timeout = '30s'")
    const before = await state()
    if (before?.valid) return { applied: true, reason: `индекс ${change.name} на ${where} уже был построен: ничего не менял` }
    // an invalid leftover of an earlier attempt goes first: IF NOT EXISTS would keep it as it is
    if (before) await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${index}`)
    const started = performance.now()
    await client.query(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${quote(change.name)} ON ${quote(change.schema)}.${quote(change.table)} (${keySql(change).join(', ')})`)
    const seconds = ((performance.now() - started) / 1000).toFixed(1)
    const after = await state()
    if (!after?.valid) {
      await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${index}`)
      return { applied: false, reason: `индекс ${change.name} построился неисправным и удалён: таблица осталась как была` }
    }
    return { applied: true, reason: `индекс ${change.name} на ${where} построен без блокировки за ${seconds} с, ${kilobytes(after.bytes)}` }
  } catch (error) {
    // a failed CONCURRENTLY build leaves an invalid index behind: it must not stay
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${index}`).catch(() => undefined)
    return { applied: false, reason: `индекс ${change.name} не построился (${(error as Error).message}): таблица осталась как была` }
  } finally {
    client.release(true)
  }
}

/**
 * The plan's rollback: drops the index without locking the table. Only the index the plan built goes:
 * one of that name on another table, or on other columns, is somebody else's and stays.
 */
export const dropIndex = async (pool: Pool, change: IndexChange): Promise<{ reverted: boolean; reason: string }> => {
  const client = await pool.connect()
  try {
    await client.query('SET statement_timeout = 0')
    await client.query("SET lock_timeout = '30s'")
    const before = await indexState(client, change)
    if (!before) return { reverted: true, reason: `индекса ${change.name} уже нет: ничего не менял` }
    const same = before.table === change.table && before.columns.map(normalizeIndexKey).join(',') === expectedKeys(change).map(normalizeIndexKey).join(',')
    if (!same) {
      return { reverted: false, reason: `индекс ${change.name} теперь на ${before.table} (${before.columns.join(', ')}), а план строил его на ${change.table} (${indexKeyLabel(change)}): это чужой индекс, не трогал` }
    }
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${quote(change.schema)}.${quote(change.name)}`)
    return { reverted: true, reason: `индекс ${change.name} на ${change.schema}.${change.table} удалён без блокировки таблицы, освобождено ${kilobytes(before.bytes)}` }
  } catch (error) {
    return { reverted: false, reason: `индекс ${change.name} удалить не удалось (${(error as Error).message}): он остался` }
  } finally {
    client.release(true)
  }
}

const migrationId = (planId: string, step: 'add' | 'drop') => `storage_${planId.replace(/[^A-Za-z0-9_]+/g, '_')}_${step}`

/**
 * The built index as a migration of the cell (storage.migrations.json): a fresh database gets it from
 * the cell, the live one already has it. Without CONCURRENTLY: a migration runs in a transaction, and
 * on a fresh database the table is new.
 */
export const indexMigration = (planId: string, change: IndexChange, at: number): StorageMigration => ({
  id: migrationId(planId, 'add'),
  plan: planId,
  at: new Date(at).toISOString(),
  sql: `CREATE INDEX IF NOT EXISTS ${quote(change.name)} ON ${quote(change.table)} (${keySql(change).join(', ')})`,
})

/** The index the hive undid: a database that applied the first migration drops it too. */
export const dropIndexMigration = (planId: string, change: IndexChange, at: number): StorageMigration => ({
  id: migrationId(planId, 'drop'),
  plan: planId,
  at: new Date(at).toISOString(),
  sql: `DROP INDEX IF EXISTS ${quote(change.name)}`,
})
