import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Which instances this machine's orchestrator runs, a file per cell (.hive/instances/<cell id>.json):
 * process, port, and the token the instance answers its supervisor's paths to. An orchestrator that
 * starts again reads it and adopts the instances still running (runner.ts), so the cells keep serving
 * through its restart: the entrance routes to the same ports all along.
 *
 * The file is the orchestrator's alone, kept beside the code and out of git (.gitignore); a token in it
 * opens only /_hive/supervise and /_hive/shutdown of one instance on 127.0.0.1.
 *
 * It also says where each instance writes its log (log), and which one is a canary's (trial): an instance
 * added on a share of requests ('canary') or one held out of rotation ('held'). The canary's window and
 * verdict lived in the orchestrator that is gone, so the next one does not guess them: it takes the canary
 * back (adopt in pool.ts), and the quorum asks again if the plan is still open.
 */

export type Trial = 'canary' | 'held'
export type Registered = { id: string; pid: number; port: number; token: string; startedAt: string; log?: string; trial?: Trial }

export type Registry = {
  read: (cellId: string) => Registered[]
  add: (cellId: string, entry: Registered) => void
  remove: (cellId: string, id: string) => void
  /** Marks an instance as a canary's, or clears the mark (null). */
  mark: (cellId: string, id: string, trial: Trial | null) => void
}

export const createRegistry = (dir: string): Registry => {
  const fileOf = (cellId: string) => join(dir, `${cellId}.json`)
  const read = (cellId: string): Registered[] => {
    try {
      const entries = JSON.parse(readFileSync(fileOf(cellId), 'utf8')) as unknown
      return Array.isArray(entries) ? entries.filter((entry): entry is Registered => typeof entry?.id === 'string' && Number.isInteger(entry?.pid) && Number.isInteger(entry?.port) && typeof entry?.token === 'string') : []
    } catch {
      return []
    }
  }
  /** Written whole and renamed into place, so a crash mid-write leaves the last good file. */
  const write = (cellId: string, entries: Registered[]) => {
    mkdirSync(dir, { recursive: true })
    const file = fileOf(cellId)
    writeFileSync(`${file}.tmp`, JSON.stringify(entries, null, 2), { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
  }
  return {
    read,
    add: (cellId, entry) => write(cellId, [...read(cellId).filter((known) => known.id !== entry.id), entry]),
    remove: (cellId, id) => {
      const entries = read(cellId)
      if (entries.some((known) => known.id === id)) write(cellId, entries.filter((known) => known.id !== id))
    },
    mark: (cellId, id, trial) => {
      const entries = read(cellId)
      if (!entries.some((known) => known.id === id)) return
      write(cellId, entries.map((known) => (known.id !== id ? known : trial ? { ...known, trial } : (({ trial: _, ...rest }) => rest)(known))))
    },
  }
}
