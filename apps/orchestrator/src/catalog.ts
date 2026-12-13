import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CellManifest, cellName, manifestProblems } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'

/**
 * The cells the orchestrator runs: every folder under cells/ with a manifest (src/manifest.ts) and an
 * entry point (src/main.ts). The cell's address is the PORT in its .env.example: the front holds
 * it, and the instances get ports of their own behind it.
 */

const checkManifest = compileCheck(CellManifest, 'manifest')

export type CellEntry = { name: string; dir: string; port: number; manifest: CellManifest; databaseUrl: string | null }

/** PORT=7101 from an env file; comments and other settings are ignored. */
export const portOf = (envFile: string) => {
  const match = /^\s*PORT\s*=\s*(\d+)\s*$/m.exec(envFile)
  return match ? Number(match[1]) : null
}

/**
 * How the orchestrator reaches the cell's schema for an index plan: the cell's own role, straight to
 * Postgres (MIGRATION_DATABASE_URL), since an index build is long and must not hold one of the few
 * PgBouncer connections the cell's requests share; DATABASE_URL when that is all there is.
 */
export const databaseUrlOf = (envFile: string) => {
  const setting = (name: string) => new RegExp(`^\\s*${name}\\s*=\\s*(\\S+)\\s*$`, 'm').exec(envFile)?.[1]
  return setting('MIGRATION_DATABASE_URL') ?? setting('DATABASE_URL') ?? null
}

export const findCells = async (root: string): Promise<CellEntry[]> => {
  const cellsDir = join(root, 'cells')
  const entries: CellEntry[] = []
  for (const folder of readdirSync(cellsDir, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue
    const dir = join(cellsDir, folder.name)
    const manifestFile = join(dir, 'src', 'manifest.ts')
    if (!existsSync(manifestFile) || !existsSync(join(dir, 'src', 'main.ts'))) continue
    const envFile = existsSync(join(dir, '.env.example')) ? readFileSync(join(dir, '.env.example'), 'utf8') : ''
    const port = portOf(envFile)
    if (!port) throw new Error(`cells/${folder.name}: .env.example names no PORT, so the cell has no address to hold`)
    const { manifest } = (await import(pathToFileURL(manifestFile).href)) as { manifest: CellManifest }
    const shape = checkManifest(manifest)
    const problems = shape ? [shape] : manifestProblems(manifest)
    if (problems.length > 0) throw new Error(`cells/${folder.name}: the manifest is invalid: ${problems.join('; ')}`)
    entries.push({ name: cellName(manifest), dir, port, manifest, databaseUrl: databaseUrlOf(envFile) })
  }
  return entries
}
