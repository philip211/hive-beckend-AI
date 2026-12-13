import { createRecorder, HISTORY_MIGRATIONS, openHistory } from '@hive/analytics'
import { createPool, migrate } from '@hive/cell-kit'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildAppsReport } from './apps.ts'
import { createHiveServer, STREAM_PATH } from './hiveServer.ts'
import { natsSource } from './natsSource.ts'

/**
 * Starts hive.stream. Settings come from the environment:
 * HIVE_PORT (8787), HIVE_HOST (127.0.0.1), HIVE_CELLS (812),
 * HIVE_ALLOWED_ORIGINS (comma-separated; empty allows any origin),
 * HIVE_CONTROL (on / off; dashboards may jump the scenario; on by default only on loopback),
 * HIVE_MAX_CLIENTS (200), HIVE_MAX_PER_IP (20),
 * HIVE_CONFIG (hive.config.yaml at the repository root): the apps GET /apps lists, read on every request.
 *
 * HIVE_SOURCE (or --live) picks the hive: `simulation` (default, the scripted demo) or `nats`, the live hive
 * from the bus. The live source reads NATS_URL (127.0.0.1:4222) and logs in as NATS_USER /
 * NATS_PASSWORD (hive-stream / hive-stream-dev locally: a read-only user generated with the cells').
 *
 * With the live hive, the «Что изменилось» history lives in Postgres (HIVE_HISTORY=postgres, the
 * default; memory keeps it in memory): database hive_system, schema analytics, role hive-stream.
 * HIVE_HISTORY_URL is where it is read and written (through PgBouncer, 127.0.0.1:6432), and
 * HIVE_HISTORY_MIGRATE_URL where its tables are created (Postgres directly, 127.0.0.1:5532: a
 * migration holds a session lock, which PgBouncer's transaction mode does not keep). Without
 * Postgres the stream still starts, with the history in memory. The simulation never writes there.
 */
const port = Number(process.env.HIVE_PORT ?? 8787)
const host = process.env.HIVE_HOST ?? '127.0.0.1'
const cells = Number(process.env.HIVE_CELLS ?? 812)
const allowedOrigins = (process.env.HIVE_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean)

const control = process.env.HIVE_CONTROL ? process.env.HIVE_CONTROL === 'on' : undefined
const maxClients = Number(process.env.HIVE_MAX_CLIENTS ?? 200)
const maxPerIp = Number(process.env.HIVE_MAX_PER_IP ?? 20)

const live = process.env.HIVE_SOURCE === 'nats' || process.argv.includes('--live')

const log = (line: string) => console.log(`[hive] ${new Date().toISOString().slice(11, 19)} ${line}`)

const source = live
  ? await natsSource({
      servers: process.env.NATS_URL ?? '127.0.0.1:4222',
      user: process.env.NATS_USER ?? 'hive-stream',
      pass: process.env.NATS_PASSWORD ?? 'hive-stream-dev',
      log,
    })
  : undefined

const HISTORY_URL = process.env.HIVE_HISTORY_URL ?? 'postgres://hive-stream:hive-stream-dev@127.0.0.1:6432/hive_system'
const HISTORY_MIGRATE_URL = process.env.HIVE_HISTORY_MIGRATE_URL ?? 'postgres://hive-stream:hive-stream-dev@127.0.0.1:5532/hive_system'

const openLiveHistory = async () => {
  const direct = createPool(HISTORY_MIGRATE_URL, { max: 1, application: 'hive-stream-migrate' })
  try {
    const applied = await migrate(direct, HISTORY_MIGRATIONS)
    if (applied.length) log(`history: created ${applied.join(', ')}`)
  } finally {
    await direct.end()
  }
  const pool = createPool(HISTORY_URL, { max: 2, application: 'hive-stream' })
  try {
    const history = await openHistory({ db: pool, log })
    const oldest = history.store.oldest()
    log(`history in Postgres: ${history.store.groups().length} groups since ${oldest === null ? 'now' : new Date(oldest).toISOString()}, ${history.events.length} events`)
    return { history, pool }
  } catch (error) {
    await pool.end()
    throw error
  }
}

const opened =
  live && process.env.HIVE_HISTORY !== 'memory'
    ? await openLiveHistory().catch((error: Error) => {
        log(`history: Postgres is not reachable (${error.message}); the history stays in memory until the next start`)
        return undefined
      })
    : undefined
const recorder = opened ? createRecorder({ store: opened.history.store, events: opened.history.events, eventLog: opened.history.eventLog }) : undefined
const history = () => ({ store: opened ? ('postgres' as const) : ('memory' as const), queued: opened?.history.queued() ?? 0 })

const configPath = process.env.HIVE_CONFIG ?? join(import.meta.dirname, '..', '..', '..', 'hive.config.yaml')
const readConfig = () => {
  try {
    return readFileSync(configPath, 'utf8')
  } catch {
    return null
  }
}
const apps = () => buildAppsReport(readConfig(), configPath, process.env)

const server = await createHiveServer({ port, host, cells, allowedOrigins, control, maxClients, maxPerIp, log, source, apps, recorder, history })
log(`hive.stream on ws://${host}:${server.port}${STREAM_PATH} ${live ? 'with the live hive from NATS' : `with ${cells} simulated cells`}`)

const shutdown = async () => {
  log('shutting down')
  await server.close()
  // What the last seconds recorded is written before the stream goes.
  await opened?.history.close().catch(() => undefined)
  await opened?.pool.end().catch(() => undefined)
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
