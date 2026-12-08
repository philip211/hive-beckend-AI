import pg from 'pg'
import type { Pool, PoolClient } from 'pg'

/**
 * Postgres access for a cell. Connections go through PgBouncer in transaction mode, so a cell
 * never relies on session state between transactions: no session SET, no LISTEN, no named
 * prepared statements, no advisory locks held across transactions.
 */

export type { Pool, PoolClient }

export const createPool = (connectionString: string, { max = 10, application = 'hive-cell' } = {}) =>
  new pg.Pool({ connectionString, max, application_name: application, idleTimeoutMillis: 10_000, connectionTimeoutMillis: 5_000 })

/** Runs work in one transaction: committed if it returns, rolled back if it throws. */
export const withTransaction = async <Result>(pool: Pool, work: (client: PoolClient) => Promise<Result>): Promise<Result> => {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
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
    client.release()
  }
}
