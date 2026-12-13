import type { BackupPoint, BackupState, DrillCheck } from '@hive/contracts'

/**
 * Reading WAL-G and Postgres, and the decisions built on what they say. Pure: the keeper's main loop
 * runs the commands, these functions only interpret their output, so every rule here is tested.
 */

/** One entry of `wal-g backup-list --json --detail`. */
export type WalgBackup = {
  backup_name: string
  time?: string
  finish_time: string
  start_time?: string
  wal_file_name?: string
  compressed_size: number
  uncompressed_size: number
  is_permanent?: boolean
  start_lsn?: number
  finish_lsn?: number
}

/** A delta backup's name ends with `_D_<base segment>`; a full one does not. */
export const pointOf = (entry: WalgBackup): BackupPoint => ({
  name: entry.backup_name,
  at: Date.parse(entry.finish_time),
  kind: entry.backup_name.includes('_D_') ? 'delta' : 'full',
  sizeBytes: entry.compressed_size,
  dataBytes: entry.uncompressed_size,
})

/** `wal-g backup-list --json --detail` as it is. */
export const parseBackupDetails = (json: string): WalgBackup[] => {
  const trimmed = json.trim()
  return trimmed ? ((JSON.parse(trimmed) as WalgBackup[] | null) ?? []) : []
}

export const parseBackupList = (json: string): BackupPoint[] => {
  return parseBackupDetails(json).map(pointOf).filter((point) => Number.isFinite(point.at)).sort((a, b) => a.at - b.at)
}

/**
 * The backup to restore a moment from: the newest that finished before it. The log is then replayed
 * from that backup up to the moment. Null when the moment is older than every backup.
 */
export const backupFor = (points: BackupPoint[], target: number) =>
  [...points].filter((point) => point.at <= target).sort((a, b) => b.at - a.at)[0] ?? null

/** `pg_stat_archiver` and the current segment, as one row of psql -At output separated by `|`. */
export type Archiver = { archivedCount: number; lastArchived: string | null; lastArchivedAt: number | null; failedCount: number; current: string }

export const parseArchiver = (line: string): Archiver => {
  const [count, wal, time, failed, current] = line.trim().split('|')
  return {
    archivedCount: Number(count) || 0,
    lastArchived: wal || null,
    lastArchivedAt: time ? Date.parse(time.replace(' ', 'T').replace(/\+00$/, 'Z')) : null,
    failedCount: Number(failed) || 0,
    current: current ?? '',
  }
}

/**
 * How long writes have waited to reach the storage. The segment being written is never archived until
 * it closes (at most archive_timeout later), so only segments before it count: when the last archived
 * one is right before the current one, nothing closed is waiting and the lag is zero.
 */
export const walLagSeconds = (archiver: Archiver, now: number) => {
  if (!archiver.lastArchived || archiver.lastArchivedAt === null) return null
  const behind = segmentNumber(archiver.current) - segmentNumber(archiver.lastArchived)
  if (behind <= 1) return 0
  return Math.max(0, Math.round((now - archiver.lastArchivedAt) / 1000))
}

/** A segment file name (timeline, log, segment: 8 hex each) as one number along the log. */
export const segmentNumber = (name: string) => {
  if (!/^[0-9A-F]{24}$/i.test(name)) return 0
  return parseInt(name.slice(8, 16), 16) * 0x100 + parseInt(name.slice(16, 24), 16)
}

/** When the next base backup is due: a day after the last, or now when there is none. */
export const nextBackupAt = (points: BackupPoint[], everyMs: number, now: number) => {
  const last = points.at(-1)
  return last ? Math.max(now, last.at + everyMs) : now
}

/** When the next drill is due: a week after the last one that ran, or now when there was none. */
export const nextDrillAt = (drills: { at: number }[], everyMs: number, now: number, hasBackup: boolean) => {
  if (!hasBackup) return null
  const last = [...drills].sort((a, b) => b.at - a.at)[0]
  return last ? Math.max(now, last.at + everyMs) : now
}

/** Row counts of every table, one `schema.table|count` per line. */
export const parseCounts = (text: string) =>
  new Map(
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const at = line.lastIndexOf('|')
        return [line.slice(0, at), Number(line.slice(at + 1))] as const
      }),
  )

/**
 * The restored copy against the live hive. The copy is the latest backup plus the log up to a minute
 * ago, so a table may have grown since: each table must exist in the copy and hold at least what the
 * live one held minus what a busy minute can change (5 %, at least 100 rows). A table that is empty live
 * and full in the copy is fine too: something was deleted after the backup.
 */
export const compareCounts = (database: string, live: Map<string, number>, restored: Map<string, number>): DrillCheck => {
  const missing = [...live.keys()].filter((table) => !restored.has(table))
  const short = [...live.entries()].filter(([table, rows]) => restored.has(table) && restored.get(table)! < rows - Math.max(100, Math.ceil(rows * 0.05)))
  const rows = [...restored.values()].reduce((sum, value) => sum + value, 0)
  if (missing.length) return { name: `${database}: таблицы`, ok: false, detail: `в копии нет ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ` и ещё ${missing.length - 3}` : ''}` }
  if (short.length) {
    const [table, count] = short[0]
    return { name: `${database}: строки`, ok: false, detail: `${table}: в копии ${restored.get(table)}, в улье ${count}${short.length > 1 ? `; ещё ${short.length - 1} таблиц не сошлись` : ''}` }
  }
  return { name: `${database}: строки`, ok: true, detail: `${live.size} таблиц, ${rows.toLocaleString('ru-RU')} строк сошлись` }
}

/** The one line a person reads under a drill. */
export const drillNote = (checks: DrillCheck[], seconds: number) => {
  const failed = checks.filter((check) => !check.ok)
  if (failed.length) return `не сошлось: ${failed[0].name} — ${failed[0].detail}`
  return `восстановлено в копию за ${Math.max(1, Math.round(seconds))} с, ${checks.length} ${plural(checks.length, ['проверка сошлась', 'проверки сошлись', 'проверок сошлись'])}`
}

export const plural = (count: number, [one, few, many]: [string, string, string]) => {
  const ten = count % 10
  const hundred = count % 100
  if (ten === 1 && hundred !== 11) return one
  if (ten >= 2 && ten <= 4 && (hundred < 10 || hundred >= 20)) return few
  return many
}

/** Everything stored for the database: the base backups as WAL-G reports them; the log is added by the caller. */
export const storedBytes = (points: BackupPoint[], walBytes: number) => points.reduce((sum, point) => sum + point.sizeBytes, 0) + walBytes

export const earliestRestore = (points: BackupPoint[]): BackupState['earliestRestore'] => points[0]?.at ?? null

/**
 * A moment as recovery_target_time takes it: Postgres refuses a time zone abbreviation there, and the
 * Z of ISO 8601 is one, so the offset is written out.
 */
export const postgresMoment = (at: number) => new Date(at).toISOString().replace('T', ' ').replace('Z', '+00')

/** WAL-G refusing a delta because the latest backup ends past the database's current position (after a restore). */
export const deltaHasNoBase = (output: string) => /Finish LSN of backup \S+ greater than current LSN/.test(output)

/** An LSN as Postgres writes it (1/100278D0), as a number of bytes. */
export const lsnValue = (text: string) => {
  const [high = '0', low = '0'] = text.trim().split('/')
  return (BigInt(`0x${high}`) << 32n) + BigInt(`0x${low}`)
}

/** One line of a timeline history file: `timeline` was followed up to `until`, then the server forked. */
export type TimelineFork = { timeline: number; until: bigint }

/** A timeline's history file (pg_wal/0000000N.history): each ancestor and where it was left. */
export const parseHistory = (text: string): TimelineFork[] =>
  text
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .filter(([timeline, lsn]) => timeline && /^\d+$/.test(timeline) && lsn?.includes('/'))
    .map(([timeline, lsn]) => ({ timeline: Number(timeline), until: lsnValue(lsn!) }))

/** The timeline a backup was taken on: the first eight hex digits of its segment name. */
export const timelineOf = (name: string) => Number.parseInt(name.replace(/^base_/, '').slice(0, 8), 16)

/**
 * Whether a backup lies on the history of the timeline the hive is on now: taken on it, or on an
 * ancestor and finished before the fork. A backup of an abandoned line (taken after the point a
 * restore went back to) cannot reach the present: Postgres refuses it ("not a child of this server's history").
 */
export const onHistory = (entry: Pick<WalgBackup, 'backup_name' | 'finish_lsn'>, current: number, history: TimelineFork[]) => {
  const timeline = timelineOf(entry.backup_name)
  if (timeline === current) return true
  const fork = history.find((line) => line.timeline === timeline)
  return fork !== undefined && entry.finish_lsn !== undefined && BigInt(entry.finish_lsn) <= fork.until
}

/**
 * What the next backup is: a delta of the latest one, if that lies on the present history; full
 * otherwise (none yet, or the latest belongs to a line a restore left, whose pages are not this line's).
 */
export const backupKind = (entries: Pick<WalgBackup, 'backup_name' | 'finish_lsn' | 'finish_time'>[], current: number, history: TimelineFork[]): 'delta' | 'full' => {
  const latest = [...entries].sort((a, b) => Date.parse(b.finish_time) - Date.parse(a.finish_time))[0]
  return latest && onHistory(latest, current, history) ? 'delta' : 'full'
}
