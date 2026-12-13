/**
 * The product in one command: hive.stream, the entrance (леток) and the console, already pointed at each other.
 *
 *   npm run console                 the scripted demo hive, console at http://localhost:5173
 *   npm run console -- --live       the live hive from NATS (needs `npm run hive -- up` and the cells)
 *   npm run console -- --port 5188  the console on another port
 *
 * hive.stream lets in only this console's origin and reads hive.config.yaml for the projects. The entrance
 * reads the same file (and rereads it on change), lets this console read its census and shake hands as a
 * check, which is how the connect wizard sees a new app come alive. Stop all with Ctrl+C; if one stops on
 * its own, the others are stopped too, so nothing is left half running.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const args = process.argv.slice(2)
const live = args.includes('--live')
const portAt = args.indexOf('--port')
const port = portAt >= 0 ? Number(args[portAt + 1]) : 5173
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error('usage: npm run console -- [--live] [--port 5173]')
  process.exit(2)
}
const streamPort = Number(process.env.HIVE_PORT ?? 8787)
const entrancePort = Number(process.env.HIVE_ENTRANCE_PORT ?? 8080)
const origins = [`http://localhost:${port}`, `http://127.0.0.1:${port}`].join(',')

const children: ChildProcess[] = []
let stopping = false

const stop = (code: number) => {
  if (stopping) return
  stopping = true
  for (const child of children) if (child.exitCode === null) child.kill()
  process.exitCode = code
}

/** Runs one part with its lines prefixed, so two logs in one terminal stay readable. */
const start = (label: string, command: string, commandArgs: string[], env: Record<string, string>, cwd = root) => {
  const child = spawn(command, commandArgs, { cwd, env: { ...process.env, ...env } })
  const prefix = (chunk: Buffer) =>
    String(chunk)
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => (line.startsWith(label.trim()) ? line : `${label} ${line}`))
      .join('\n')
  child.stdout?.on('data', (chunk: Buffer) => console.log(prefix(chunk)))
  child.stderr?.on('data', (chunk: Buffer) => console.error(prefix(chunk)))
  child.on('exit', (code) => {
    if (!stopping) console.error(`${label} stopped${code ? ` with code ${code}` : ''}; stopping the rest`)
    stop(code ?? 0)
  })
  children.push(child)
}

// All run on this same node, without a shell: nothing to escape, and stopping one process stops it.
start('[stream] ', process.execPath, ['apps/stream/src/main.ts', ...(live ? ['--live'] : [])], {
  HIVE_PORT: String(streamPort),
  HIVE_ALLOWED_ORIGINS: origins,
})
start('[entrance]', process.execPath, ['apps/entrance/src/main.ts'], {
  PORT: String(entrancePort),
  HOST: '127.0.0.1',
  HIVE_CONSOLE_ORIGINS: origins,
  // Local only: the console's own handshake check comes from its origin, so the entrance lets it in.
  HIVE_DEV_ORIGINS: origins,
  // the demo needs no Postgres; the live hive keeps the census there
  HIVE_CENSUS: process.env.HIVE_CENSUS ?? (live ? 'postgres' : 'memory'),
  // collections, sign-in and server functions need the live hive's Postgres and NATS
  HIVE_DATA: process.env.HIVE_DATA ?? (live ? 'postgres' : 'off'),
  HIVE_CALLS: process.env.HIVE_CALLS ?? (live ? 'nats' : 'off'),
})
start('[console]', process.execPath, [join(root, 'node_modules', 'vite', 'bin', 'vite.js'), '--port', String(port), '--strictPort'], {
  VITE_HIVE_STREAM_URL: `ws://127.0.0.1:${streamPort}/hive.stream`,
  VITE_HIVE_ENTRANCE_URL: `http://127.0.0.1:${entrancePort}`,
}, join(root, 'apps', 'dashboard'))
console.log(`Улей: консоль http://localhost:${port}, поток ws://127.0.0.1:${streamPort}/hive.stream, леток http://127.0.0.1:${entrancePort}${live ? ' (живой улей из NATS)' : ' (демо-сценарий)'}. Остановить: Ctrl+C`)

process.on('SIGINT', () => stop(0))
process.on('SIGTERM', () => stop(0))
