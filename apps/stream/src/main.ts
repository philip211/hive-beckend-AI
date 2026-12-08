import { createHiveServer, STREAM_PATH } from './hiveServer.ts'

/**
 * Starts hive.stream. Settings come from the environment:
 * HIVE_PORT (8787), HIVE_HOST (127.0.0.1), HIVE_CELLS (812),
 * HIVE_ALLOWED_ORIGINS (comma-separated; empty allows any origin),
 * HIVE_CONTROL (on / off; dashboards may jump the scenario; on by default only on loopback),
 * HIVE_MAX_CLIENTS (200), HIVE_MAX_PER_IP (20).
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

const log = (line: string) => console.log(`[hive] ${new Date().toISOString().slice(11, 19)} ${line}`)

const server = await createHiveServer({ port, host, cells, allowedOrigins, control, maxClients, maxPerIp, log })
log(`hive.stream on ws://${host}:${server.port}${STREAM_PATH} with ${cells} cells`)

const shutdown = async () => {
  log('shutting down')
  await server.close()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
