import { readdirSync, statSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'

/**
 * Watches a source folder and calls back when a file's content may have changed. On Windows fs.watch
 * also fires when a file is only read (libuv listens for the last-access time too), so running tests
 * or a typecheck would roll every cell. A file counts as changed only when its write time moves, or
 * when it appears or disappears. Tests do not run in an instance, so changing one is no change.
 */

const written = (path: string) => {
  try {
    return statSync(path).mtimeMs
  } catch {
    return null
  }
}

const filesOf = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))

export const isTest = (file: string) => /\.test\.ts$/.test(file)

export const watchCode = (dir: string, onChange: (file: string) => void): FSWatcher => {
  const seen = new Map<string, number | null>(filesOf(dir).map((path) => [path, written(path)]))
  return watch(dir, { recursive: true }, (_, file) => {
    if (!file || isTest(file)) return
    const path = join(dir, file)
    const now = written(path)
    if (seen.has(path) && seen.get(path) === now) return
    seen.set(path, now)
    onChange(file)
  })
}
