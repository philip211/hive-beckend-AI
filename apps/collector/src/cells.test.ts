import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { databaseOf, findCells } from './cells.ts'

describe('finding cells to collect', () => {
  it('reads the cell’s direct address first, its PgBouncer one otherwise, and the database is the app', () => {
    expect(
      databaseOf('DATABASE_URL=postgres://letok-orders:x@127.0.0.1:6432/letok\nMIGRATION_DATABASE_URL=postgres://letok-orders:x@127.0.0.1:5532/letok'),
    ).toEqual({ url: 'postgres://letok-orders:x@127.0.0.1:5532/letok', database: 'letok' })
    expect(databaseOf('# through PgBouncer\nDATABASE_URL=postgres://letok-orders:x@127.0.0.1:6432/letok\nPORT=7101')).toEqual({
      url: 'postgres://letok-orders:x@127.0.0.1:6432/letok',
      database: 'letok',
    })
    expect(databaseOf('DATABASE_URL=postgres://a:b@h:5432/')).toBeNull()
    expect(databaseOf('DATABASE_URL=not a url')).toBeNull()
  })

  it('takes every cell folder with a database, and skips the others', () => {
    const root = mkdtempSync(join(tmpdir(), 'hive-collector-'))
    try {
      for (const [cell, env] of [
        ['orders', 'DATABASE_URL=postgres://letok-orders:x@127.0.0.1:6432/letok'],
        ['echo', 'PORT=7200'],
      ]) {
        mkdirSync(join(root, 'cells', cell!), { recursive: true })
        writeFileSync(join(root, 'cells', cell!, '.env.example'), env!)
      }
      mkdirSync(join(root, 'cells', 'draft'))
      expect(findCells(root)).toEqual([{ cell: 'orders', app: 'letok', url: 'postgres://letok-orders:x@127.0.0.1:6432/letok' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
