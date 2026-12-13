import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** A cell the collector reads: its folder, its app (the database, ADR-0004) and how it reaches its schema. */
export type CollectedCell = { cell: string; app: string; url: string }

const setting = (envFile: string, name: string) => new RegExp(`^\\s*${name}\\s*=\\s*(\\S+)\\s*$`, 'm').exec(envFile)?.[1]

/**
 * Where the collector reads a cell from, and the app (its database). The cell's direct address to
 * Postgres (MIGRATION_DATABASE_URL) comes first: through PgBouncer the collector would take one of the
 * few server connections the cell's own requests share, and a slow reading would make them wait. It is
 * the same role either way. Comments and other settings are ignored; a URL without a database gives null.
 */
export const databaseOf = (envFile: string) => {
  const url = setting(envFile, 'MIGRATION_DATABASE_URL') ?? setting(envFile, 'DATABASE_URL')
  if (!url) return null
  try {
    const database = decodeURIComponent(new URL(url).pathname.slice(1))
    return database ? { url, database } : null
  } catch {
    return null
  }
}

/**
 * The cells under cells/, with the credentials they run with. The collector uses exactly those: it
 * sees what the cell sees and nothing more. A deployment would hand it the same secrets it hands
 * the cell, never a wider role.
 */
export const findCells = (root: string): CollectedCell[] => {
  const dir = join(root, 'cells')
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(dir, entry.name, '.env.example')))
    .flatMap((entry) => {
      const found = databaseOf(readFileSync(join(dir, entry.name, '.env.example'), 'utf8'))
      return found ? [{ cell: entry.name, app: found.database, url: found.url }] : []
    })
}
