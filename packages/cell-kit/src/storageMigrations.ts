import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Migration } from './db.ts'

/**
 * What the live hive changed in a cell's storage, as migrations of the cell (ADR-0009). The
 * orchestrator builds an index on the live table without locking it; a fresh database (a new
 * machine, a test, a restore into an empty volume) must get the same index, so the orchestrator also
 * writes it here, and the cell applies this file after its own migrations.
 *
 * On the live database such a migration finds its change already made (IF NOT EXISTS, IF EXISTS) and
 * only records itself. An index the hive undid gets a second migration that drops it: entries are
 * never taken out, so a database that applied the first one is brought to the same end.
 *
 * The file sits next to the cell's package.json, outside src: writing it does not roll the cell's
 * instances (the orchestrator watches src), and the next start applies it.
 */

export const STORAGE_MIGRATIONS_FILE = 'storage.migrations.json'

export type StorageMigration = Migration & {
  /** The plan that made the change. */
  plan: string
  /** When the orchestrator wrote it, ISO 8601. */
  at: string
}

type StorageMigrationsFile = { note: string; migrations: StorageMigration[] }

const NOTE =
  'Written by the hive orchestrator: what the live hive changed in this cell\'s storage (ADR-0009). The cell applies these after its own migrations. Do not edit by hand; commit it with the cell.'

const isEntry = (value: unknown): value is StorageMigration => {
  const entry = value as Record<string, unknown>
  return !!entry && ['id', 'sql', 'plan', 'at'].every((key) => typeof entry[key] === 'string' && (entry[key] as string).length > 0)
}

const readFile = (cellDir: string): StorageMigrationsFile => {
  const path = join(cellDir, STORAGE_MIGRATIONS_FILE)
  if (!existsSync(path)) return { note: NOTE, migrations: [] }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as { migrations?: unknown }
  if (!Array.isArray(parsed.migrations) || !parsed.migrations.every(isEntry)) {
    throw new Error(`${path}: ожидался объект с migrations, у каждой id, sql, plan и at`)
  }
  const ids = parsed.migrations.map((entry) => entry.id)
  if (new Set(ids).size !== ids.length) throw new Error(`${path}: id миграций повторяются`)
  return { note: NOTE, migrations: parsed.migrations }
}

/** The cell's storage migrations, oldest first; none when the hive has changed nothing yet. */
export const storageMigrations = (cellDir: string): Migration[] => readFile(cellDir).migrations.map(({ id, sql }) => ({ id, sql }))

/** Every entry, with the plan and the time: for the orchestrator and for people. */
export const storageMigrationEntries = (cellDir: string): StorageMigration[] => readFile(cellDir).migrations

/**
 * Appends a migration; false when one with this id is there already (a plan applied twice writes
 * once). The file is replaced whole, through a temporary file, so a cell never reads half of it.
 */
export const recordStorageMigration = (cellDir: string, migration: StorageMigration) => {
  const file = readFile(cellDir)
  if (file.migrations.some((entry) => entry.id === migration.id)) return false
  const path = join(cellDir, STORAGE_MIGRATIONS_FILE)
  const next = `${path}.${process.pid}.tmp`
  writeFileSync(next, `${JSON.stringify({ note: NOTE, migrations: [...file.migrations, migration] }, null, 2)}\n`)
  renameSync(next, path)
  return true
}
