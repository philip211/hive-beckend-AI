import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { recordStorageMigration, STORAGE_MIGRATIONS_FILE, storageMigrationEntries, storageMigrations } from './storageMigrations.ts'

const dirs: string[] = []
const cellDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'hive-cell-'))
  dirs.push(dir)
  return dir
}
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })))

const add = { id: 'storage_p1_add', plan: 'p1', at: '2026-12-10T08:00:00.000Z', sql: 'CREATE INDEX IF NOT EXISTS "i" ON "orders" ("customer_id")' }

describe('the storage migrations of a cell', () => {
  it('are none until the hive changes something, then come back in order, each once', () => {
    const dir = cellDir()
    expect(storageMigrations(dir)).toEqual([])
    expect(recordStorageMigration(dir, add)).toBe(true)
    expect(recordStorageMigration(dir, add)).toBe(false)
    expect(recordStorageMigration(dir, { ...add, id: 'storage_p1_drop', sql: 'DROP INDEX IF EXISTS "i"' })).toBe(true)
    expect(storageMigrations(dir)).toEqual([
      { id: 'storage_p1_add', sql: add.sql },
      { id: 'storage_p1_drop', sql: 'DROP INDEX IF EXISTS "i"' },
    ])
    expect(storageMigrationEntries(dir)[0]).toEqual(add)
    expect(JSON.parse(readFileSync(join(dir, STORAGE_MIGRATIONS_FILE), 'utf8')).note).toContain('Do not edit by hand')
  })

  it('refuse a file that is not theirs to read: a broken entry or a repeated id stops the cell', () => {
    const dir = cellDir()
    writeFileSync(join(dir, STORAGE_MIGRATIONS_FILE), JSON.stringify({ migrations: [{ id: 'x', sql: '' }] }))
    expect(() => storageMigrations(dir)).toThrow(/у каждой id, sql, plan и at/)
    writeFileSync(join(dir, STORAGE_MIGRATIONS_FILE), JSON.stringify({ migrations: [add, add] }))
    expect(() => storageMigrations(dir)).toThrow(/повторяются/)
  })
})
