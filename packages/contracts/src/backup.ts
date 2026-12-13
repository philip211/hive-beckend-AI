import { Type, type Static } from 'typebox'

/**
 * Backups (slice 3, protocol 1.10). The keeper (apps/keeper) archives every finished write-ahead log
 * segment and takes base backups with WAL-G, keeps the bus data and the hive's configuration with
 * restic, and once a week restores everything into a throw-away copy and checks it: a backup counts only
 * if it has been restored. Everything is encrypted before it leaves the machine.
 */

const closed = { additionalProperties: false } as const
const ms = () => Type.Number({ minimum: 0 })
const bytes = () => Type.Number({ minimum: 0 })

/** One base backup: full, or a delta against the previous one (WALG_DELTA_MAX_STEPS). */
export const BackupPoint = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    /** When it finished: the earliest moment it can restore to. */
    at: ms(),
    kind: Type.Enum(['full', 'delta']),
    /** As stored: compressed and encrypted. */
    sizeBytes: bytes(),
    /** The data it holds. */
    dataBytes: bytes(),
  },
  closed,
)
export type BackupPoint = Static<typeof BackupPoint>

/** One check of a restore drill, as a person reads it. */
export const DrillCheck = Type.Object({ name: Type.String({ minLength: 1 }), ok: Type.Boolean(), detail: Type.String() }, closed)
export type DrillCheck = Static<typeof DrillCheck>

/** A restore drill: the latest backup restored into a copy and checked against the live hive. */
export const BackupDrill = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    at: ms(),
    /** «улей целиком», or one app's database for a partial restore. */
    scope: Type.String({ minLength: 1 }),
    result: Type.Enum(['ok', 'failed']),
    seconds: Type.Number({ minimum: 0 }),
    backup: Type.String(),
    checks: Type.Array(DrillCheck),
    /** One line: what was restored and what was found. */
    note: Type.String(),
    /** Who asked: the schedule or a person in the console. */
    by: Type.String(),
  },
  closed,
)
export type BackupDrill = Static<typeof BackupDrill>

/** A point-in-time copy a person asked for: the hive as it was at `target`, on a port of its own. */
export const BackupCopy = Type.Object(
  {
    state: Type.Enum(['starting', 'ready', 'failed']),
    target: ms(),
    startedAt: ms(),
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
    backup: Type.String(),
    note: Type.String(),
  },
  closed,
)
export type BackupCopy = Static<typeof BackupCopy>

/** The bus data and configuration, kept with restic. */
export const FileBackups = Type.Object(
  { lastAt: Type.Union([ms(), Type.Null()]), snapshots: Type.Integer({ minimum: 0 }), sizeBytes: bytes(), paths: Type.Array(Type.String()) },
  closed,
)
export type FileBackups = Static<typeof FileBackups>

export const BackupState = Type.Object(
  {
    /** Where the backups go, as a person reads it, e.g. «MinIO на этой машине» or a bucket's host. */
    provider: Type.String(),
    bucket: Type.String(),
    encryption: Type.String(),
    /** The latest log segment in the storage, and when it got there. */
    walArchivedAt: Type.Union([ms(), Type.Null()]),
    /** Writes not yet in the storage: 0 when the current segment is all that is left to close. */
    walLagSeconds: Type.Number({ minimum: 0 }),
    walFailures: Type.Integer({ minimum: 0 }),
    points: Type.Array(BackupPoint),
    /** Everything stored for the database: base backups plus the log. */
    storedBytes: bytes(),
    /** The earliest moment the hive can be restored to; null before the first backup. */
    earliestRestore: Type.Union([ms(), Type.Null()]),
    /** Full chains kept; older ones are deleted with their log. */
    keepFull: Type.Integer({ minimum: 1 }),
    nextBackupAt: Type.Union([ms(), Type.Null()]),
    nextDrillAt: Type.Union([ms(), Type.Null()]),
    drills: Type.Array(BackupDrill),
    files: Type.Union([FileBackups, Type.Null()]),
    copy: Type.Union([BackupCopy, Type.Null()]),
    /** What the keeper is doing right now. */
    busy: Type.Union([Type.Enum(['backup', 'drill', 'copy', 'files']), Type.Null()]),
    /** The last thing that went wrong and has not gone right since, in words. */
    problem: Type.Union([Type.String(), Type.Null()]),
    /** When the keeper read all this. */
    at: ms(),
  },
  closed,
)
export type BackupState = Static<typeof BackupState>

/** What a person may ask the keeper from the console. Replacing the live data is not here: only the CLI does that. */
export const BackupRequest = Type.Object(
  {
    action: Type.Enum(['backup', 'drill', 'copy', 'drop-copy']),
    /** For a copy: the moment to restore to. */
    target: Type.Optional(ms()),
    by: Type.String({ minLength: 1 }),
  },
  closed,
)
export type BackupRequest = Static<typeof BackupRequest>
