import { spawn } from 'node:child_process'
import { join } from 'node:path'

/**
 * The keeper works through Docker: WAL-G runs inside the Postgres container (it needs the data
 * directory), drills and copies run in throw-away containers of the same image, restic in its own.
 * No shell anywhere: arguments go as they are, so the repository path with its space stays one argument.
 */

export const root = join(import.meta.dirname, '..', '..', '..')
export const composeFile = join(root, 'infra', 'docker-compose.yml')
export const backupEnv = join(root, 'infra', '.env.backup')
export const NETWORK = process.env.HIVE_DOCKER_NETWORK ?? 'hive_default'
export const POSTGRES_IMAGE = process.env.HIVE_POSTGRES_IMAGE ?? 'hive/postgres:17'
export const RESTIC_IMAGE = process.env.HIVE_RESTIC_IMAGE ?? 'restic/restic:0.18.1'

export type Result = { code: number; stdout: string; stderr: string }

export const docker = (args: string[], timeoutMs = 120_000) =>
  new Promise<Result>((resolve) => {
    const child = spawn('docker', args, { cwd: root })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ code: -1, stdout, stderr: error.message })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code: code ?? -1, stdout, stderr })
    })
  })

/** The last meaningful line of a failed command, for the console and the log. */
export const lastLine = (result: Result) =>
  (result.stderr || result.stdout)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1) ?? `exit ${result.code}`

export const mustSucceed = (what: string, result: Result) => {
  if (result.code !== 0) throw new Error(`${what}: ${lastLine(result)}`)
  return result.stdout
}

/** A command in the live Postgres container, as the postgres user (WAL-G and psql read its environment). */
export const inPostgres = (command: string[], timeoutMs?: number) =>
  docker(['compose', '-f', composeFile, 'exec', '-T', '-u', 'postgres', 'postgres', ...command], timeoutMs)

/** A query in the live hive; -At: unaligned, tuples only. */
export const livePsql = (database: string, sql: string, timeoutMs?: number) => inPostgres(['psql', '-v', 'ON_ERROR_STOP=1', '-d', database, '-Atc', sql], timeoutMs)

/** WAL-G's settings for a throw-away container: the same storage as the live one, the keys from .env.backup. */
export const walgEnv = [
  '--env-file', backupEnv,
  '-e', 'WALG_S3_PREFIX=s3://hive-backups/postgres',
  '-e', 'AWS_ENDPOINT=http://minio:9000',
  '-e', 'AWS_S3_FORCE_PATH_STYLE=true',
  '-e', 'AWS_REGION=us-east-1',
  '-e', 'WALG_LIBSODIUM_KEY_TRANSFORM=hex',
  '-e', 'WALG_COMPRESSION_METHOD=zstd',
  '-e', 'PGPASSWORD=hive-dev',
]

/** A query in a restored copy, over TCP inside its container (the copy keeps the live hive's passwords). */
export const copyPsql = (container: string, database: string, sql: string, timeoutMs?: number) =>
  docker(['exec', '-e', 'PGPASSWORD=hive-dev', container, 'psql', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-U', 'hive', '-d', database, '-Atc', sql], timeoutMs)
