import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { closeSync, existsSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { SUPERVISOR_HEADER } from '@hive/cell-kit'
import type { Instance, Runner } from './pool.ts'
import type { Registered, Registry } from './registry.ts'
import { followLog, logFileOf, openLog } from './logs.ts'

/**
 * Runs one instance of a cell as a child process: `node src/main.ts` in the cell's folder, with the
 * cell's own .env.example (and .env if present) and a free port of its own. The orchestrator's own
 * bus credentials are not passed on: a cell connects as its own user.
 *
 * Stopping goes through IPC (`shutdown`), so the cell drains as it would on SIGTERM; on Windows a
 * signal would kill it outright. A cell that does not exit in time is killed.
 *
 * An instance outlives its orchestrator (ADR-0010, restart without a gap): it is started detached, so
 * the orchestrator's end does not take it along, with a token of its own (HIVE_SUPERVISOR_TOKEN) written
 * in the registry. When the orchestrator is gone the instance keeps serving and waits to be adopted
 * (cell-kit); the next orchestrator adopts it (adoptRunning) and drives it over HTTP instead of IPC.
 * A stop of the orchestrator itself (SIGINT, SIGTERM) still drains every instance: that is the hive
 * stopping, not restarting.
 *
 * The instance's stdout and stderr go to a file (logs.ts), which the orchestrator follows into its own
 * terminal; the next orchestrator follows the same file, so an adopted instance is heard again.
 */

const STOP_TIMEOUT_MS = 20_000
/** The orchestrator's own bus login; a cell takes its own from its env files. */
const OWN_BUS_SETTINGS = ['NATS_USER', 'NATS_PASSWORD']

/** A port nobody listens on now: the system picks it, the instance takes it a moment later. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })

const isReady = async (port: number) => {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health/ready`, { signal: AbortSignal.timeout(1_000) })
    return response.ok
  } catch {
    return false
  }
}

/** Where the lines an instance writes end up in the orchestrator's terminal. */
const toTerminal = (text: string) => void process.stdout.write(text)

export const processRunner = (cell: { id?: string; name: string; dir: string; heapMb?: number }, registry?: Registry, logDir?: string): Runner => async () => {
  const id = randomBytes(3).toString('hex')
  const port = await freePort()
  const token = randomBytes(24).toString('base64url')
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), HIVE_INSTANCE: id, HIVE_SUPERVISOR_TOKEN: token }
  for (const setting of OWN_BUS_SETTINGS) delete env[setting]
  const envFiles = ['--env-file=.env.example', ...(existsSync(join(cell.dir, '.env')) ? ['--env-file=.env'] : [])]
  // the manifest's resources.memory, as the ceiling of the instance's heap (quota.ts)
  const heap = cell.heapMb ? [`--max-old-space-size=${cell.heapMb}`] : []
  // without a folder for logs (tests), the lines go nowhere rather than to a pipe the instance would outlive
  const log = logDir ? logFileOf(logDir, cell.name, id) : undefined
  const fd = log && logDir ? openLog(log, logDir) : 'ignore'
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(process.execPath, [...heap, ...envFiles, 'src/main.ts'], { cwd: cell.dir, env, stdio: ['ignore', fd, fd, 'ipc'], detached: true, windowsHide: true })
  } finally {
    // the instance has its own copy of the file now
    if (typeof fd === 'number') closeSync(fd)
  }
  if (registry && cell.id && child.pid) registry.add(cell.id, { id, pid: child.pid, port, token, startedAt: new Date().toISOString(), ...(log ? { log } : {}) })
  const following = log ? followLog(log, `[${cell.name}#${id}]`, toTerminal) : undefined

  let gone = false
  const exited = new Promise<void>((resolve) => {
    child.once('exit', () => {
      gone = true
      following?.stop()
      if (registry && cell.id) registry.remove(cell.id, id)
      resolve()
    })
  })

  return {
    id,
    port,
    exited,
    ...(registry && cell.id ? { mark: (trial: 'canary' | 'held' | null) => registry.mark(cell.id!, id, trial) } : {}),
    ready: async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs
      while (!gone && Date.now() < deadline) {
        if (await isReady(port)) return true
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      return false
    },
    stop: async () => {
      if (gone) return
      if (child.connected) child.send('shutdown')
      else child.kill()
      const timer = setTimeout(() => child.kill(), STOP_TIMEOUT_MS)
      await exited
      clearTimeout(timer)
    },
  }
}

/** Ends a process outright; one already gone is no error. */
const kill = (pid: number) => {
  try {
    process.kill(pid)
  } catch {
    // gone already
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: there is a process, only not one this user may signal
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** POST to an instance's supervisor path; the answer's body, or null if it did not answer 2xx. */
const askSupervised = async (entry: Registered, path: 'supervise' | 'shutdown') => {
  try {
    const response = await fetch(`http://127.0.0.1:${entry.port}/_hive/${path}`, { method: 'POST', headers: { [SUPERVISOR_HEADER]: entry.token }, signal: AbortSignal.timeout(2_000) })
    return response.ok ? ((await response.json()) as { instance?: string; pid?: number; state?: string; cell?: string }) : null
  } catch {
    return null
  }
}

/** How often an adopted instance hears from its new supervisor: it drains if it stops hearing (cell-kit). */
const HEARTBEAT_MS = 10_000

/**
 * The instances of a cell the last orchestrator left running, adopted: each one still alive that answers
 * its token as this cell's instance, and is ready. One that does not answer is left alone (its process id
 * may be someone else's by now); the registry forgets it either way, and keeps the adopted ones.
 */
export const adoptRunning = async (cell: { id: string; name: string }, registry: Registry, log: (line: string) => void): Promise<Instance[]> => {
  const adopted: Instance[] = []
  for (const entry of registry.read(cell.id)) {
    const answer = alive(entry.pid) ? await askSupervised(entry, 'supervise') : null
    if (!answer || answer.cell !== cell.id || answer.instance !== entry.id || answer.pid !== entry.pid || !(await isReady(entry.port))) {
      registry.remove(cell.id, entry.id)
      if (answer || alive(entry.pid)) log(`${cell.name}#${entry.id}: left by the last orchestrator, but ${answer ? 'not ready' : 'it does not answer as this cell'}; not adopted`)
      continue
    }
    let gone = false
    let settle = () => {}
    const exited = new Promise<void>((resolve) => (settle = resolve))
    // heard again: the lines it writes from now on, in this terminal (what it wrote meanwhile is in the file)
    const following = entry.log ? followLog(entry.log, `[${cell.name}#${entry.id}]`, toTerminal, 'end') : undefined
    const watch = setInterval(() => {
      if (alive(entry.pid)) return
      gone = true
      following?.stop()
      clearInterval(watch)
      clearInterval(heartbeat)
      registry.remove(cell.id, entry.id)
      settle()
    }, 1_000)
    const heartbeat = setInterval(() => void askSupervised(entry, 'supervise'), HEARTBEAT_MS)
    watch.unref()
    heartbeat.unref()
    adopted.push({
      id: entry.id,
      port: entry.port,
      exited,
      ...(entry.trial ? { trial: entry.trial } : {}),
      mark: (trial) => registry.mark(cell.id, entry.id, trial),
      ready: async (timeoutMs) => {
        const deadline = Date.now() + timeoutMs
        while (!gone && Date.now() < deadline) {
          if (await isReady(entry.port)) return true
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        return false
      },
      stop: async () => {
        if (gone) return
        clearInterval(heartbeat)
        if (!(await askSupervised(entry, 'shutdown'))) kill(entry.pid)
        const timer = setTimeout(() => {
          if (alive(entry.pid)) kill(entry.pid)
        }, STOP_TIMEOUT_MS)
        await exited
        clearTimeout(timer)
      },
    })
    log(`${cell.name}#${entry.id}: adopted, still serving on 127.0.0.1:${entry.port} (process ${entry.pid}, up since ${entry.startedAt.slice(11, 19)})${entry.log ? `; its log is followed again from ${entry.log}` : '; it was started without a log file, so its lines do not reach this terminal'}${entry.trial ? `; it was a canary's (${entry.trial})` : ''}`)
  }
  return adopted
}
