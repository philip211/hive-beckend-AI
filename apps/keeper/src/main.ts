import { randomBytes } from 'node:crypto'
import { BackupDrilled, BackupRequested, BackupStateReported, type BackupCopy, type BackupDrill, type BackupPoint, type BackupRequest, type BackupState, type FileBackups } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { connectBus, publishEvent } from '@hive/cell-kit'
import { jetstream } from '@nats-io/jetstream'
import { backupFiles, copyRunning, COPY_PORT, drill, dropCopy, listBackups, readArchiver, readFiles, startCopy, takeBackup, walBytes } from './jobs.ts'
import { earliestRestore, nextBackupAt, nextDrillAt, storedBytes, walLagSeconds, type Archiver } from './walg.ts'

/**
 * The keeper (slice 3): the hive's backups on the live hive.
 * - The log: Postgres hands every finished segment to WAL-G (archive_command), at most a minute late.
 * - Base backups: one a day (HIVE_BACKUP_EVERY_MS), full then deltas; the oldest full chains beyond
 *   HIVE_BACKUP_KEEP_FULL are deleted with their log.
 * - Files: the bus data and the configuration with restic every six hours (HIVE_FILES_EVERY_MS).
 * - A restore drill every week (HIVE_DRILL_EVERY_MS): everything restored into a throw-away copy and
 *   checked against the live hive. A backup counts only once it has been restored.
 * - From the console: back up now, drill now, a copy of the hive at a moment, removing that copy.
 * One job at a time; the state goes out every 30 s on hive.sys.backup.state.
 *
 * NATS_URL (127.0.0.1:4222), NATS_USER / NATS_PASSWORD (hive-keeper / hive-keeper-dev locally).
 */

const instance = randomBytes(3).toString('hex')
const source = `cell://_system/keeper/${instance}`
const log = (line: string) => console.log(`[keeper] ${new Date().toISOString().slice(11, 19)} ${line}`)

const HOUR = 3_600_000
const BACKUP_EVERY_MS = Number(process.env.HIVE_BACKUP_EVERY_MS ?? 24 * HOUR)
const FILES_EVERY_MS = Number(process.env.HIVE_FILES_EVERY_MS ?? 6 * HOUR)
const DRILL_EVERY_MS = Number(process.env.HIVE_DRILL_EVERY_MS ?? 7 * 24 * HOUR)
const KEEP_FULL = Number(process.env.HIVE_BACKUP_KEEP_FULL ?? 4)
const STATE_EVERY_MS = 30_000
const KEEP_DRILLS = 20

const checkRequest = compileCheck(BackupRequested.schema, 'backup request')
const checkState = compileCheck(BackupStateReported.schema, 'backup state')

const nc = await connectBus({
  servers: process.env.NATS_URL ?? '127.0.0.1:4222',
  name: `hive-keeper-${instance}`,
  user: process.env.NATS_USER ?? 'hive-keeper',
  pass: process.env.NATS_PASSWORD ?? 'hive-keeper-dev',
})
log(`connected to NATS; backups every ${Math.round(BACKUP_EVERY_MS / HOUR)} h, files every ${Math.round(FILES_EVERY_MS / HOUR)} h, drills every ${Math.round(DRILL_EVERY_MS / HOUR / 24)} d, ${KEEP_FULL} full chains kept`)

/* -------------------------------------------- what the keeper knows -------------------------------------------- */

let points: BackupPoint[] = []
let archiver: Archiver | null = null
let wal = 0
let files: FileBackups | null = null
let copy: BackupCopy | null = null
let busy: BackupState['busy'] = null
let problem: string | null = null
const drills = new Map<string, BackupDrill>()

/** Past drills from the audited stream, so the history and the schedule survive a restart. */
const followDrills = async () => {
  const consumer = await jetstream(nc).consumers.get('HIVE_SYS', { filter_subjects: BackupDrilled.type })
  const messages = await consumer.consume()
  void (async () => {
    for await (const message of messages) {
      try {
        const data = (message.json() as { data: BackupDrill }).data
        if (data?.id) drills.set(data.id, data)
      } catch {
        // a malformed record is not history
      }
    }
  })()
}

const state = (): BackupState => {
  const now = Date.now()
  const history = [...drills.values()].sort((a, b) => b.at - a.at)
  return {
    provider: 'MinIO на этой машине (S3)',
    bucket: 'hive-backups',
    encryption: 'libsodium (WAL-G) и AES-256 (restic), ключи в infra/.env.backup',
    walArchivedAt: archiver?.lastArchivedAt ?? null,
    walLagSeconds: (archiver && walLagSeconds(archiver, now)) ?? 0,
    walFailures: archiver?.failedCount ?? 0,
    points,
    storedBytes: storedBytes(points, wal),
    earliestRestore: earliestRestore(points),
    keepFull: KEEP_FULL,
    nextBackupAt: nextBackupAt(points, BACKUP_EVERY_MS, now),
    nextDrillAt: nextDrillAt(history, DRILL_EVERY_MS, now, points.length > 0),
    drills: history.slice(0, KEEP_DRILLS),
    files,
    copy,
    busy,
    problem,
    at: now,
  }
}

const publishState = async () => {
  const event = BackupStateReported.create(state(), { source, subject: 'backup:state' })
  const broken = checkState(event)
  if (broken) return log(`state breaks its contract, not published: ${broken}`)
  await publishEvent(nc, BackupStateReported, event).catch((error: Error) => log(`state not published: ${error.message}`))
}

const refresh = async () => {
  try {
    ;[points, archiver, wal] = await Promise.all([listBackups(), readArchiver(), walBytes()])
    if (problem?.startsWith('не читается')) problem = null
  } catch (error) {
    problem = `не читается состояние бэкапов: ${(error as Error).message}`
  }
}

/* ------------------------------------------------- the jobs ------------------------------------------------- */

type Job = { kind: NonNullable<BackupState['busy']> | 'drop-copy'; by: string; target?: number }
const queue: Job[] = []
let lastFilesAt = 0

const run = async (job: Job) => {
  busy = job.kind === 'drop-copy' ? null : job.kind
  await publishState()
  const started = Date.now()
  try {
    if (job.kind === 'backup') {
      await takeBackup(KEEP_FULL)
      log(`backup made in ${Math.round((Date.now() - started) / 1000)} s (${job.by})`)
    }
    if (job.kind === 'files') {
      await backupFiles()
      lastFilesAt = Date.now()
      files = await readFiles()
      log(`files backed up in ${Math.round((Date.now() - started) / 1000)} s (${job.by})`)
    }
    if (job.kind === 'drill') {
      const result = await drill(job.by)
      drills.set(result.id, result)
      log(`drill ${result.result}: ${result.note}`)
      await publishEvent(nc, BackupDrilled, BackupDrilled.create(result, { source, subject: `backup:drill:${result.id}` })).catch((error: Error) =>
        log(`drill not recorded in the audit: ${error.message}`),
      )
    }
    if (job.kind === 'copy') {
      await dropCopy()
      copy = await startCopy(job.target ?? Date.now(), archiver?.lastArchivedAt ?? null, (finished) => {
        copy = finished
        log(`copy ${finished.state}: ${finished.note}`)
        void publishState()
      })
      log(`copy of ${new Date(copy.target).toISOString()} from ${copy.backup} starting on port ${COPY_PORT} (${job.by})`)
    }
    if (job.kind === 'drop-copy') {
      await dropCopy()
      copy = null
      log(`copy removed (${job.by})`)
    }
    if (problem && !problem.startsWith('не читается')) problem = null
  } catch (error) {
    problem = `${{ backup: 'бэкап', files: 'файлы', drill: 'проверка', copy: 'копия', 'drop-copy': 'копия' }[job.kind]} не получилась: ${(error as Error).message}`
    log(problem)
  } finally {
    busy = null
    await refresh()
    await publishState()
  }
}

let working = false
const work = async () => {
  if (working) return
  working = true
  try {
    while (queue.length) await run(queue.shift()!)
  } finally {
    working = false
  }
}

const enqueue = (job: Job) => {
  if (queue.some((queued) => queued.kind === job.kind) && job.kind !== 'copy') return
  queue.push(job)
  void work()
}

/** What is due by the schedule. A failed job is retried on the next tick an hour later at the earliest. */
let lastTry: Partial<Record<Job['kind'], number>> = {}
const schedule = () => {
  const now = Date.now()
  const due = (kind: Job['kind'], at: number | null) => at !== null && at <= now && now - (lastTry[kind] ?? 0) > HOUR
  const current = state()
  if (due('backup', current.nextBackupAt)) {
    lastTry.backup = now
    enqueue({ kind: 'backup', by: 'расписание' })
  }
  if (due('files', lastFilesAt ? lastFilesAt + FILES_EVERY_MS : files?.lastAt ? files.lastAt + FILES_EVERY_MS : now)) {
    lastTry.files = now
    enqueue({ kind: 'files', by: 'расписание' })
  }
  if (due('drill', current.nextDrillAt)) {
    lastTry.drill = now
    enqueue({ kind: 'drill', by: 'расписание' })
  }
}

/* ------------------------------------------------ requests ------------------------------------------------ */

const requests = nc.subscribe(BackupRequested.type)
void (async () => {
  for await (const message of requests) {
    let event: unknown
    try {
      event = message.json()
    } catch {
      continue
    }
    const broken = checkRequest(event)
    if (broken) {
      log(`request breaks its contract, ignored: ${broken}`)
      continue
    }
    const request = (event as { data: BackupRequest }).data
    log(`request: ${request.action} from ${request.by}`)
    if (request.action === 'copy') enqueue({ kind: 'copy', by: request.by, target: request.target ?? Date.now() })
    else if (request.action === 'drop-copy') enqueue({ kind: 'drop-copy', by: request.by })
    else enqueue({ kind: request.action, by: request.by })
  }
})()

/* -------------------------------------------------- start -------------------------------------------------- */

await followDrills().catch((error: Error) => log(`drill history unavailable (${error.message}); the first drill runs at once`))
// The history replays in the background; a moment for it before the schedule reads it.
await new Promise((resolve) => setTimeout(resolve, 3_000))
await refresh()
files = await readFiles().catch(() => null)
if (await copyRunning()) copy = { state: 'ready', target: Date.now(), startedAt: Date.now(), port: COPY_PORT, backup: '—', note: `копия с прошлого запуска на 127.0.0.1:${COPY_PORT}` }
log(`${points.length} backups, earliest restore ${points[0] ? new Date(points[0].at).toISOString() : 'none'}, ${drills.size} drills on record`)
schedule()
await publishState()

setInterval(() => {
  void (async () => {
    if (!busy) await refresh()
    schedule()
    await publishState()
  })()
}, STATE_EVERY_MS)

const stop = async () => {
  requests.unsubscribe()
  await nc.drain().catch(() => undefined)
  process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
