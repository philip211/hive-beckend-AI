import { closeSync, mkdirSync, openSync, readdirSync, readSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

/**
 * An instance writes its log to a file of its own (.hive/logs/<cell>-<instance>.log), not to a pipe of
 * the orchestrator's: an instance outlives its orchestrator (adoption), and a pipe would die with it, the
 * instance's lines lost and its writes failing. The orchestrator follows the file and repeats each line
 * in its terminal with the instance's prefix, as before; the next orchestrator follows the same file from
 * where it ends, so an adopted instance is heard again. The files are kept after the instance ends (a
 * crash is read there) and removed after LOG_KEEP_MS.
 */

export const LOG_KEEP_MS = 3 * 24 * 3_600_000
const POLL_MS = 250
const CHUNK = 64 * 1024

export const logFileOf = (dir: string, cell: string, id: string) => join(dir, `${cell}-${id}.log`)

/** Opens (appending) the file an instance's stdout and stderr go to; the caller closes its copy once spawned. */
export const openLog = (file: string, dir: string) => {
  // only this user reads them: a log carries order ids and traces, if never secrets (cell-kit masks those)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  return openSync(file, 'a', 0o600)
}

/**
 * Repeats the lines added to a file, each with the prefix, from `from` on (the end, for an adopted
 * instance: what it wrote before is in the file). stop() reads what is left and stops.
 */
export const followLog = (file: string, prefix: string, write: (text: string) => void, from: 'start' | 'end' = 'start') => {
  let position = 0
  if (from === 'end') {
    try {
      position = statSync(file).size
    } catch {
      // not there yet: from the start
    }
  }
  let rest = ''
  const buffer = Buffer.alloc(CHUNK)
  const drain = () => {
    let fd: number
    try {
      fd = openSync(file, 'r')
    } catch {
      return
    }
    try {
      for (;;) {
        const read = readSync(fd, buffer, 0, CHUNK, position)
        if (read <= 0) break
        position += read
        const lines = (rest + buffer.toString('utf8', 0, read)).split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines) write(`${prefix} ${line.replace(/\r$/, '')}\n`)
      }
    } finally {
      closeSync(fd)
    }
  }
  const timer = setInterval(drain, POLL_MS)
  timer.unref()
  return {
    stop: () => {
      clearInterval(timer)
      drain()
      if (rest) write(`${prefix} ${rest}\n`)
      rest = ''
    },
  }
}

/** Removes the logs older than `keepMs` that no running instance writes to. */
export const sweepLogs = (dir: string, inUse: Set<string>, keepMs = LOG_KEEP_MS, now = Date.now()) => {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    const file = join(dir, name)
    if (!name.endsWith('.log') || inUse.has(file)) continue
    try {
      if (now - statSync(file).mtimeMs > keepMs) {
        unlinkSync(file)
        removed++
      }
    } catch {
      // gone or busy: next time
    }
  }
  return removed
}
