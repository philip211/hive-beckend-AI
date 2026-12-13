import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import type { BackupCopy, BackupDrill, BackupPoint, DrillCheck, FileBackups } from '@hive/contracts'
import { backupEnv, copyPsql, docker, inPostgres, lastLine, livePsql, mustSucceed, NETWORK, POSTGRES_IMAGE, RESTIC_IMAGE, root, walgEnv } from './docker.ts'
import { backupFor, compareCounts, drillNote, parseArchiver, parseBackupDetails, parseBackupList, parseCounts, backupKind, deltaHasNoBase, parseHistory, postgresMoment, type Archiver, type TimelineFork, type WalgBackup } from './walg.ts'

/** What the keeper does: each job is one sequence of Docker commands; main.ts decides when. */

const DATA_DIR = '/var/lib/postgresql/data'
const SYSTEM_DATABASES = new Set(['template0', 'template1', 'postgres'])
export const COPY_CONTAINER = 'hive-backup-copy'
export const COPY_PORT = Number(process.env.HIVE_BACKUP_COPY_PORT ?? 5533)
const RESTORE_TIMEOUT_MS = Number(process.env.HIVE_RESTORE_TIMEOUT_MS ?? 15 * 60_000)

/** Every backup as WAL-G describes it, with where in the log each starts and ends. */
export const listBackupDetails = async (): Promise<WalgBackup[]> => {
  const result = await inPostgres(['wal-g', 'backup-list', '--json', '--detail'])
  // Before the first backup WAL-G says so and exits non-zero; that is an empty list, not a failure.
  if (result.code !== 0 && /no backups found/i.test(result.stderr)) return []
  return parseBackupDetails(mustSucceed('backup list', result))
}

export const listBackups = async (): Promise<BackupPoint[]> => parseBackupList(JSON.stringify(await listBackupDetails()))

export const readArchiver = async (): Promise<Archiver> =>
  parseArchiver(
    mustSucceed(
      'archiver',
      await livePsql('hive', "select archived_count, coalesce(last_archived_wal, ''), coalesce(last_archived_time::text, ''), failed_count, pg_walfile_name(pg_current_wal_lsn()) from pg_stat_archiver"),
    ),
  )

/** The archived log's size, from WAL-G's own listing of the storage. */
export const walBytes = async () => {
  const result = await inPostgres(['wal-g', 'st', 'ls', 'wal_005/'])
  if (result.code !== 0) return 0
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts[0] === 'obj')
    .reduce((sum, parts) => sum + (Number(parts[1]) || 0), 0)
}

/** A base backup (full or delta, WAL-G decides by WALG_DELTA_MAX_STEPS), then the old chains go. */
/** The timeline the live hive writes on and its ancestors, from Postgres itself. */
export const presentLine = async (): Promise<{ timeline: number; history: TimelineFork[] }> => {
  const timeline = Number.parseInt(mustSucceed('timeline', await livePsql('hive', 'select substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8)')).trim(), 16)
  if (timeline <= 1) return { timeline, history: [] }
  const file = `pg_wal/${timeline.toString(16).toUpperCase().padStart(8, '0')}.history`
  return { timeline, history: parseHistory(mustSucceed('timeline history', await livePsql('hive', `select pg_read_file('${file}')`))) }
}

const pushFull = async () => mustSucceed('full backup', await inPostgres(['wal-g', 'backup-push', '--full', DATA_DIR], 60 * 60_000))

export const takeBackup = async (keepFull: number) => {
  // A delta stands on the latest backup. After a restore that one can lie on the line just left: its
  // pages are not this line's, so the backup is full, and the next deltas build on it.
  const line = await presentLine()
  if (backupKind(await listBackupDetails(), line.timeline, line.history) === 'full') await pushFull()
  else {
    const delta = await inPostgres(['wal-g', 'backup-push', DATA_DIR], 60 * 60_000)
    // The same case when the history could not tell: WAL-G refuses a base that ends past the present position.
    if (delta.code !== 0 && deltaHasNoBase(delta.stdout + delta.stderr)) await pushFull()
    else mustSucceed('backup', delta)
  }
  const retention = await inPostgres(['wal-g', 'delete', 'retain', 'FULL', String(keepFull), '--confirm'], 10 * 60_000)
  if (retention.code !== 0) throw new Error(`backup made, old ones not deleted: ${lastLine(retention)}`)
}

const COUNTS_SQL = `select format('%I.%I', schemaname, relname) || '|' || (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, relname), false, true, '')))[1]::text from pg_stat_user_tables order by 1`
const INDEX_CHECK_SQL = `create extension if not exists amcheck; select count(bt_index_check(c.oid)) from pg_index i join pg_class c on c.oid = i.indexrelid join pg_am a on a.oid = c.relam where a.amname = 'btree' and c.relpersistence = 'p' and i.indisvalid and i.indisready`

const databasesOf = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter((name) => name && !SYSTEM_DATABASES.has(name)).sort()

/** Starts hive-restore in a container and waits until the copy has replayed the log and promoted. */
const restoreInto = async (container: string, backup: string, target: string | null, extra: string[] = []) => {
  await docker(['rm', '-f', container])
  mustSucceed(
    'restore container',
    await docker(['run', '-d', '--name', container, '--network', NETWORK, ...extra, ...walgEnv, '--entrypoint', 'hive-restore', POSTGRES_IMAGE, backup, ...(target ? [target] : [])]),
  )
  const deadline = Date.now() + RESTORE_TIMEOUT_MS
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    const state = await docker(['inspect', '-f', '{{.State.Running}}', container])
    if (state.stdout.trim() !== 'true') {
      const logs = await docker(['logs', '--tail', '20', container])
      throw new Error(`the copy stopped: ${lastLine({ ...logs, stdout: logs.stdout + logs.stderr })}`)
    }
    const recovering = await copyPsql(container, 'hive', 'select pg_is_in_recovery()')
    if (recovering.code === 0 && recovering.stdout.trim() === 'f') return
  }
  throw new Error(`the copy did not finish restoring in ${Math.round(RESTORE_TIMEOUT_MS / 60_000)} min`)
}

/**
 * A restore drill: the latest backup and all of the log restored into a throw-away container, then
 * checked against the live hive: the same databases, every table there with its rows (within what a
 * minute of writes changes), every index structurally sound (amcheck). The container is removed after.
 */
export const drill = async (by: string): Promise<BackupDrill> => {
  const id = randomBytes(4).toString('hex')
  const container = `hive-drill-${id}`
  const started = Date.now()
  const checks: DrillCheck[] = []
  let backup = 'LATEST'
  try {
    const points = await listBackups()
    if (!points.length) throw new Error('ещё нет ни одного бэкапа')
    backup = points.at(-1)!.name
    await restoreInto(container, backup, null)
    const replayed = (await copyPsql(container, 'hive', "select coalesce(pg_last_xact_replay_timestamp()::text, '')")).stdout.trim()
    checks.push({ name: 'восстановление', ok: true, detail: `бэкап ${backup}${replayed ? `, журнал до ${replayed.slice(11, 19)} UTC` : ''}` })

    const live = databasesOf(mustSucceed('live databases', await livePsql('hive', 'select datname from pg_database')))
    const restored = databasesOf(mustSucceed('copy databases', await copyPsql(container, 'hive', 'select datname from pg_database')))
    const lost = live.filter((name) => !restored.includes(name))
    checks.push({ name: 'базы', ok: !lost.length, detail: lost.length ? `в копии нет ${lost.join(', ')}` : `${live.length}: ${live.join(', ')}` })

    for (const database of live.filter((name) => restored.includes(name))) {
      const liveCounts = parseCounts(mustSucceed(`${database} live counts`, await livePsql(database, COUNTS_SQL, 10 * 60_000)))
      const copyCounts = parseCounts(mustSucceed(`${database} copy counts`, await copyPsql(container, database, COUNTS_SQL, 10 * 60_000)))
      checks.push(compareCounts(database, liveCounts, copyCounts))
      const indexes = await copyPsql(container, database, INDEX_CHECK_SQL, 10 * 60_000)
      checks.push(
        indexes.code === 0
          ? { name: `${database}: индексы`, ok: true, detail: `${indexes.stdout.trim().split(/\r?\n/).at(-1) ?? 0} индексов целы (amcheck)` }
          : { name: `${database}: индексы`, ok: false, detail: lastLine(indexes) },
      )
    }
  } catch (error) {
    checks.push({ name: 'восстановление', ok: false, detail: (error as Error).message })
  } finally {
    await docker(['rm', '-f', container])
  }
  const seconds = (Date.now() - started) / 1000
  return { id, at: started, scope: 'улей целиком', result: checks.every((check) => check.ok) ? 'ok' : 'failed', seconds, backup, checks, note: drillNote(checks, seconds), by }
}

/**
 * A copy of the hive as it was at `target`, kept running on 127.0.0.1:COPY_PORT until removed. A moment
 * later than the last archived segment is restored to the end of the log instead: Postgres refuses a
 * target it cannot reach.
 */
export const startCopy = async (target: number, lastArchivedAt: number | null, onReady: (copy: BackupCopy) => void): Promise<BackupCopy> => {
  const points = await listBackups()
  const point = backupFor(points, target)
  if (!point) throw new Error('на этот момент бэкапа нет: он раньше самого старого')
  const reachable = lastArchivedAt === null || target <= lastArchivedAt
  const copy: BackupCopy = { state: 'starting', target, startedAt: Date.now(), port: COPY_PORT, backup: point.name, note: 'восстанавливаю…' }
  void restoreInto(COPY_CONTAINER, point.name, reachable ? postgresMoment(target) : null, ['-p', `127.0.0.1:${COPY_PORT}:5432`])
    .then(() =>
      onReady({
        ...copy,
        state: 'ready',
        note: `postgres://hive:hive-dev@127.0.0.1:${COPY_PORT}/<база>${reachable ? '' : ' · журнал до последнего архивного сегмента'}`,
      }),
    )
    .catch((error: Error) => onReady({ ...copy, state: 'failed', note: error.message }))
  return copy
}

export const dropCopy = () => docker(['rm', '-f', COPY_CONTAINER])

/** The copy left from before a restart of the keeper, if any. */
export const copyRunning = async () => (await docker(['inspect', '-f', '{{.State.Running}}', COPY_CONTAINER])).stdout.trim() === 'true'

/* ------------------------------ restic: the bus data and the configuration ------------------------------ */

const RESTIC_REPOSITORY = 's3:http://minio:9000/hive-backups/files'
export const FILE_PATHS = ['/hive/nats', '/hive/config/hive.config.yaml', '/hive/config/infra']

const restic = (args: string[], timeoutMs = 30 * 60_000) =>
  docker(
    [
      'run', '--rm', '--network', NETWORK,
      '--env-file', backupEnv,
      '-e', `RESTIC_REPOSITORY=${RESTIC_REPOSITORY}`,
      '--hostname', 'hive',
      '--mount', 'type=volume,src=hive_nats,dst=/hive/nats,readonly',
      '--mount', `type=bind,src=${join(root, 'hive.config.yaml')},dst=/hive/config/hive.config.yaml,readonly`,
      '--mount', `type=bind,src=${join(root, 'infra')},dst=/hive/config/infra,readonly`,
      RESTIC_IMAGE,
      ...args,
    ],
    timeoutMs,
  )

/** The bus data and configuration into restic; the keys file is never among them. */
export const backupFiles = async () => {
  if ((await restic(['cat', 'config'])).code !== 0) mustSucceed('restic init', await restic(['init']))
  mustSucceed('restic backup', await restic(['backup', '--host', 'hive', '--tag', 'hive', '--exclude', '/hive/config/infra/.env*', ...FILE_PATHS]))
  mustSucceed('restic forget', await restic(['forget', '--host', 'hive', '--keep-daily', '7', '--keep-weekly', '4', '--prune']))
}

export const readFiles = async (): Promise<FileBackups | null> => {
  const snapshots = await restic(['snapshots', '--json', '--host', 'hive'], 120_000)
  if (snapshots.code !== 0) return null
  const list = JSON.parse(snapshots.stdout || '[]') as { time: string }[]
  const stats = await restic(['stats', '--json', '--mode', 'raw-data'], 120_000)
  const size = stats.code === 0 ? (JSON.parse(stats.stdout) as { total_size?: number }).total_size ?? 0 : 0
  const last = list.map((item) => Date.parse(item.time)).sort((a, b) => b - a)[0]
  return { lastAt: last ?? null, snapshots: list.length, sizeBytes: size, paths: ['данные шины (NATS)', 'hive.config.yaml', 'infra/'] }
}
