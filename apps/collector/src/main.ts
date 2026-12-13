import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { StorageSnapshotReported } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { connectBus, createPool, publishEvent } from '@hive/cell-kit'
import { collectCell, snapshotOf } from '@hive/storage'
import { findCells } from './cells.ts'

/**
 * The storage collector on the live hive (ADR-0009). Every HIVE_STORAGE_EVERY_MS (a minute by
 * default) it reads each cell's schema with that cell's own role: its statements from
 * pg_stat_statements, explained as generic plans in a read-only transaction, and its tables from
 * pg_stat_user_tables and the catalog. The cells of one app make one snapshot, published on
 * hive.sys.storage.snapshot.<app>; hive.stream compares snapshots and advises.
 *
 * It never writes to a database and never runs a cell's statement, only plans it.
 * NATS_URL (127.0.0.1:4222), NATS_USER / NATS_PASSWORD (hive-collector / hive-collector-dev locally).
 */

const instance = randomBytes(3).toString('hex')
const source = `cell://_system/collector/${instance}`
const log = (line: string) => console.log(`[collector] ${new Date().toISOString().slice(11, 19)} ${line}`)
const root = join(import.meta.dirname, '..', '..', '..')
const EVERY_MS = Number(process.env.HIVE_STORAGE_EVERY_MS ?? 60_000)
const checkSnapshot = compileCheck(StorageSnapshotReported.schema, 'storage snapshot')

const cells = findCells(root)
if (!cells.length) {
  log('no cells with a DATABASE_URL under cells/: nothing to collect')
  process.exit(0)
}
const pools = new Map(cells.map((cell) => [cell.cell, createPool(cell.url, { max: 1, application: 'hive-collector' })]))
const apps = [...new Set(cells.map((cell) => cell.app))]

const nc = await connectBus({
  servers: process.env.NATS_URL ?? '127.0.0.1:4222',
  name: `hive-collector-${instance}`,
  user: process.env.NATS_USER ?? 'hive-collector',
  pass: process.env.NATS_PASSWORD ?? 'hive-collector-dev',
})
log(`connected to NATS; source ${source}; reading ${cells.map((cell) => `${cell.app}/${cell.cell}`).join(', ')} every ${Math.round(EVERY_MS / 1000)} s`)

/** The last problem of each cell, so a lasting one is logged once and its end is said too. */
const problems = new Map<string, string>()

const collect = async () => {
  for (const app of apps) {
    const parts = []
    for (const cell of cells.filter((entry) => entry.app === app)) {
      try {
        parts.push(await collectCell(pools.get(cell.cell)!))
        if (problems.delete(cell.cell)) log(`${app}/${cell.cell}: readable again`)
      } catch (error) {
        const problem = (error as Error).message
        if (problems.get(cell.cell) !== problem) log(`${app}/${cell.cell}: not collected: ${problem}`)
        problems.set(cell.cell, problem)
      }
    }
    if (!parts.length) continue
    const snapshot = snapshotOf(app, Date.now(), parts)
    const event = StorageSnapshotReported.create(snapshot, { source, subject: `storage:${app}` })
    const problem = checkSnapshot(event)
    if (problem) {
      log(`${app}: the snapshot breaks its contract, not published: ${problem}`)
      continue
    }
    try {
      await publishEvent(nc, StorageSnapshotReported, event)
      log(`${app}: ${snapshot.tables.length} tables, ${snapshot.statements.length} statements`)
    } catch (error) {
      log(`${app}: snapshot not published: ${(error as Error).message}`)
    }
  }
}

let running = false
const tick = async () => {
  if (running) return
  running = true
  try {
    await collect()
  } finally {
    running = false
  }
}
await tick()
const timer = setInterval(() => void tick(), EVERY_MS)

const stop = async () => {
  clearInterval(timer)
  await nc.drain().catch(() => {})
  await Promise.all([...pools.values()].map((pool) => pool.end().catch(() => {})))
  process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
