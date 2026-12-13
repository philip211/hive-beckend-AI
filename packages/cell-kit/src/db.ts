import pg from 'pg'
import type { Pool, PoolClient } from 'pg'
import { countRows, requestContext } from './pollen.ts'

/**
 * Postgres access for a cell. Connections go through PgBouncer in transaction mode, so a cell
 * never relies on session state between transactions: no session SET, no LISTEN, no named
 * prepared statements, no advisory locks held across transactions.
 */

export type { Pool, PoolClient }

/**
 * A connection the pooler or the database drops (PgBouncer's query_wait_timeout under load, a
 * restart) is reported as an `error` event, and an event nobody hears ends the whole Node process.
 * Every pool and every client it opens is heard: the query that used the connection fails on its own
 * and reaches its caller, and the broken client is destroyed on release (see `release`).
 */
export const createPool = (connectionString: string, { max = 10, application = 'hive-cell' } = {}) => {
  const pool = new pg.Pool({ connectionString, max, application_name: application, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 5_000 })
  const heard = () => {}
  pool.on('error', heard)
  pool.on('connect', (client) => {
    client.on('error', heard)
    countRowsOf(client)
  })
  return pool
}

/**
 * Pollen (ADR-0010): rows each query gave back are added to the request being answered, if any. The
 * request is taken when the query is sent, not when it answers: pg's callbacks lose the async context.
 */
const countRowsOf = (client: pg.PoolClient) => {
  if (typeof client.query !== 'function') return
  const query = client.query.bind(client) as (...args: unknown[]) => unknown
  ;(client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
    const context = requestContext.getStore()
    if (!context) return query(...args)
    const last = args[args.length - 1]
    if (typeof last === 'function') {
      args[args.length - 1] = (error: unknown, result: unknown) => {
        if (!error) countRows(context, result)
        ;(last as (error: unknown, result: unknown) => void)(error, result)
      }
      return query(...args)
    }
    const answer = query(...args)
    if (answer && typeof (answer as Promise<unknown>).then === 'function') (answer as Promise<unknown>).then((result) => countRows(context, result), () => undefined)
    return answer
  }
}

/** Gives a client back; after a failure it is destroyed, since its connection may be the thing that failed. */
export const release = (client: PoolClient, failed: boolean) => client.release(failed || undefined)

/** Runs work in one transaction: committed if it returns, rolled back if it throws. */
export const withTransaction = async <Result>(pool: Pool, work: (client: PoolClient) => Promise<Result>): Promise<Result> => {
  const client = await pool.connect()
  let failed = false
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    failed = true
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    release(client, failed)
  }
}

export type Migration = { id: string; sql: string }

const LOCK = "SELECT pg_advisory_lock(hashtext('hive-migrations:' || current_schema()))"

/**
 * Applies migrations that have not run yet, each in its own transaction, in the order given.
 * Migrations follow expand then contract: add the new column or table and write to both, move
 * readers over, and only in a later release drop the old one, so two versions of a cell can run
 * side by side during a rollout.
 *
 * Runs on a direct connection, not through PgBouncer: the advisory lock below lives for the session.
 * Tables land in the role's search_path, which is the cell's own schema (ADR-0004); the lock and
 * the schema_migrations table are per schema, so cells of one app migrate independently.
 */
export const migrate = async (pool: Pool, migrations: Migration[]) => {
  const client = await pool.connect()
  try {
    // The role's statement limit (system.sql) is for requests: waiting for another instance's lock and
    // a long migration are not stuck, so this session lifts it, and gives it back before release.
    await client.query('SET statement_timeout = 0')
    await client.query('SET idle_in_transaction_session_timeout = 0')
    await client.query(LOCK)
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    const { rows } = await client.query<{ id: string }>('SELECT id FROM schema_migrations')
    const applied = new Set(rows.map((row) => row.id))
    const pending = migrations.filter((migration) => !applied.has(migration.id))
    for (const migration of pending) {
      await client.query('BEGIN')
      try {
        await client.query(migration.sql)
        await client.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id])
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK')
        throw new Error(`migration ${migration.id} failed: ${(error as Error).message}`, { cause: error })
      }
    }
    return pending.map((migration) => migration.id)
  } finally {
    await client.query(LOCK.replace('pg_advisory_lock', 'pg_advisory_unlock')).catch(() => undefined)
    await client.query('RESET statement_timeout').catch(() => undefined)
    await client.query('RESET idle_in_transaction_session_timeout').catch(() => undefined)
    client.release()
  }
}
