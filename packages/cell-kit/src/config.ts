/**
 * Cell settings come from the environment (twelve-factor): the same build runs in dev, staging and
 * production. A missing required setting stops the cell at start, not at the first request.
 */

export type CellConfig = {
  port: number
  /** Queries go through PgBouncer. */
  databaseUrl: string
  /** Migrations need a direct Postgres connection (session advisory lock). */
  migrationDatabaseUrl: string
  nats: { servers: string; user?: string; pass?: string }
}

export const readConfig = (env: NodeJS.ProcessEnv = process.env, defaults: { port?: number } = {}): CellConfig => {
  const required = (name: string) => {
    const value = env[name]
    if (!value) throw new Error(`${name} is not set`)
    return value
  }
  const databaseUrl = required('DATABASE_URL')
  return {
    port: Number(env.PORT ?? defaults.port ?? 0),
    databaseUrl,
    migrationDatabaseUrl: env.MIGRATION_DATABASE_URL || databaseUrl,
    nats: { servers: required('NATS_URL'), user: env.NATS_USER || undefined, pass: env.NATS_PASSWORD || undefined },
  }
}
