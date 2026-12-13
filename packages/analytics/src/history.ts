import { createMemoryStore, DAY, HOUR, WEEK, type EventLog, type RecordedEvent, type RollupStore, type Row, type Scale } from './rollup.ts'

/**
 * The «Что изменилось» history in Postgres, so it survives a restart of the stream (ADR-0004: the
 * system's own database, hive_system, schema analytics, role hive-stream).
 *
 * Write-through: the recorder keeps reading the memory store it always had, loaded from Postgres at
 * start; every new row and event is queued and written in one batch every couple of seconds. When
 * Postgres is away the queue waits and is written once it is back, so a short outage loses nothing
 * and never slows the stream down.
 */

/** What the history needs from a database client; pg's Pool fits it. */
export type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> }

/** Run by the stream before it opens the history, as the schema owner, straight to Postgres. */
export const HISTORY_MIGRATIONS = [
  {
    id: '001-rollups-and-events',
    sql: `
CREATE TABLE rollups (
  scale text NOT NULL CHECK (scale IN ('minute', 'hour')),
  grp text NOT NULL,
  at timestamptz NOT NULL,
  cells double precision NOT NULL,
  load double precision NOT NULL,
  rps double precision,
  failing double precision NOT NULL,
  offline double precision NOT NULL,
  trembling double precision NOT NULL,
  PRIMARY KEY (scale, grp, at)
);
CREATE INDEX rollups_by_time ON rollups (scale, at);
CREATE TABLE events (
  id text PRIMARY KEY,
  kind text NOT NULL,
  at timestamptz NOT NULL,
  grp text,
  cell_id text,
  detail text,
  cause text
);
CREATE INDEX events_by_time ON events (at);
`,
  },
]

const ms = (column: string) => `(extract(epoch FROM ${column}) * 1000)::float8`

/**
 * Hours the stream never closed (it was stopped before the hour ended) are folded from their minutes,
 * the way the recorder folds them: the average of the minute rows. UTC hours, like the recorder's.
 */
const BACKFILL_HOURS = `
INSERT INTO rollups (scale, grp, at, cells, load, rps, failing, offline, trembling)
SELECT 'hour', grp, date_trunc('hour', at, 'UTC'), avg(cells), avg(load), avg(rps), avg(failing), avg(offline), avg(trembling)
FROM rollups
WHERE scale = 'minute' AND at < date_trunc('hour', to_timestamp($1::float8 / 1000), 'UTC')
GROUP BY grp, date_trunc('hour', at, 'UTC')
ON CONFLICT (scale, grp, at) DO NOTHING`

const LOAD_ROLLUPS = `
SELECT scale, grp, ${ms('at')} AS at, cells, load, rps, failing, offline, trembling
FROM rollups
WHERE (scale = 'minute' AND at >= to_timestamp($1::float8 / 1000)) OR (scale = 'hour' AND at >= to_timestamp($2::float8 / 1000))`

const LOAD_EVENTS = `
SELECT id, kind, ${ms('at')} AS at, grp, cell_id, detail, cause
FROM events
WHERE at >= to_timestamp($1::float8 / 1000)
ORDER BY at DESC, id DESC
LIMIT $2`

const WRITE_ROLLUPS = `
INSERT INTO rollups (scale, grp, at, cells, load, rps, failing, offline, trembling)
SELECT s, g, to_timestamp(a / 1000), c, l, r, f, o, t
FROM unnest($1::text[], $2::text[], $3::float8[], $4::float8[], $5::float8[], $6::float8[], $7::float8[], $8::float8[], $9::float8[]) AS u(s, g, a, c, l, r, f, o, t)
ON CONFLICT (scale, grp, at) DO UPDATE SET
  cells = excluded.cells, load = excluded.load, rps = excluded.rps,
  failing = excluded.failing, offline = excluded.offline, trembling = excluded.trembling`

const WRITE_EVENTS = `
INSERT INTO events (id, kind, at, grp, cell_id, detail, cause)
SELECT i, k, to_timestamp(a / 1000), g, c, d, w
FROM unnest($1::text[], $2::text[], $3::float8[], $4::text[], $5::text[], $6::text[], $7::text[]) AS u(i, k, a, g, c, d, w)
ON CONFLICT (id) DO NOTHING`

export type HistoryOptions = {
  db: Queryable
  now?: number
  minuteRetentionMs?: number
  hourRetentionMs?: number
  eventRetentionMs?: number
  maxEvents?: number
  /** How often the queue is written, in ms. */
  flushMs?: number
  /** Rows and events the queue holds while Postgres is away; past this the oldest go first. */
  maxQueued?: number
  log?: (line: string) => void
}

type QueuedRow = { group: string; scale: Scale; row: Row }

const toRow = (row: Record<string, unknown>): Row => ({
  at: Number(row.at),
  cells: Number(row.cells),
  load: Number(row.load),
  rps: row.rps === null ? null : Number(row.rps),
  failing: Number(row.failing),
  offline: Number(row.offline),
  trembling: Number(row.trembling),
})

const toEvent = (row: Record<string, unknown>): RecordedEvent => ({
  id: String(row.id),
  kind: row.kind as RecordedEvent['kind'],
  at: Number(row.at),
  ...(row.grp !== null ? { group: String(row.grp) } : {}),
  ...(row.cell_id !== null ? { cellId: String(row.cell_id) } : {}),
  ...(row.detail !== null ? { detail: String(row.detail) } : {}),
  ...(row.cause !== null ? { cause: String(row.cause) } : {}),
})

/** Drops the oldest entries of a queue past its limit; a Map keeps insertion order. */
const trim = <Value>(queue: Map<string, Value>, limit: number) => {
  for (const key of queue.keys()) {
    if (queue.size <= limit) return
    queue.delete(key)
  }
}

export type History = Awaited<ReturnType<typeof openHistory>>

/**
 * Loads what the retention keeps and returns a store and an event log to hand to createRecorder,
 * with the events loaded. close() writes what is queued.
 */
export const openHistory = async ({
  db,
  now = Date.now(),
  minuteRetentionMs = 2 * DAY,
  hourRetentionMs = 5 * WEEK,
  eventRetentionMs = DAY + HOUR,
  maxEvents = 20_000,
  flushMs = 2_000,
  maxQueued = 50_000,
  log = () => {},
}: HistoryOptions) => {
  await db.query(BACKFILL_HOURS, [now])
  const memory = createMemoryStore()
  const { rows } = await db.query(LOAD_ROLLUPS, [now - minuteRetentionMs, now - hourRetentionMs])
  rows.forEach((row) => memory.add(String(row.grp), row.scale as Scale, toRow(row)))
  const loaded = (await db.query(LOAD_EVENTS, [now - eventRetentionMs, maxEvents])).rows.map(toEvent).reverse()

  const rollups = new Map<string, QueuedRow>()
  const events = new Map<string, RecordedEvent>()
  const pruned: { minute?: number; hour?: number; events?: number } = {}

  const store: RollupStore = {
    ...memory,
    add: (group, scale, row) => {
      memory.add(group, scale, row)
      const key = `${scale}|${group}|${row.at}`
      rollups.delete(key) // a rewritten row moves to the end of the queue, with the newest
      rollups.set(key, { group, scale, row })
      trim(rollups, maxQueued)
    },
    prune: (scale, before) => {
      memory.prune(scale, before)
      pruned[scale] = Math.max(pruned[scale] ?? 0, before)
    },
  }

  const eventLog: EventLog = {
    add: (event) => {
      events.set(event.id, event)
      trim(events, maxQueued)
    },
    prune: (before) => {
      pruned.events = Math.max(pruned.events ?? 0, before)
    },
  }

  const write = async (batch: QueuedRow[], newEvents: RecordedEvent[], prunes: typeof pruned) => {
    if (batch.length) {
      await db.query(WRITE_ROLLUPS, [
        batch.map(({ scale }) => scale),
        batch.map(({ group }) => group),
        batch.map(({ row }) => row.at),
        batch.map(({ row }) => row.cells),
        batch.map(({ row }) => row.load),
        batch.map(({ row }) => row.rps),
        batch.map(({ row }) => row.failing),
        batch.map(({ row }) => row.offline),
        batch.map(({ row }) => row.trembling),
      ])
    }
    if (newEvents.length) {
      await db.query(WRITE_EVENTS, [
        newEvents.map((event) => event.id),
        newEvents.map((event) => event.kind),
        newEvents.map((event) => event.at),
        newEvents.map((event) => event.group ?? null),
        newEvents.map((event) => event.cellId ?? null),
        newEvents.map((event) => event.detail ?? null),
        newEvents.map((event) => event.cause ?? null),
      ])
    }
    for (const scale of ['minute', 'hour'] as const) {
      const before = prunes[scale]
      if (before !== undefined) await db.query('DELETE FROM rollups WHERE scale = $1 AND at < to_timestamp($2::float8 / 1000)', [scale, before])
    }
    if (prunes.events !== undefined) await db.query('DELETE FROM events WHERE at < to_timestamp($1::float8 / 1000)', [prunes.events])
  }

  let failing = false
  let running: Promise<void> | null = null

  /** Writes the queue in one go. On failure everything goes back to the queue for the next turn. */
  const flush = (): Promise<void> => {
    running ??= (async () => {
      const batch = [...rollups.entries()]
      const newEvents = [...events.values()]
      const prunes = { ...pruned }
      rollups.clear()
      events.clear()
      delete pruned.minute
      delete pruned.hour
      delete pruned.events
      try {
        await write(
          batch.map(([, queued]) => queued),
          newEvents,
          prunes,
        )
        if (failing) log(`history: Postgres is back, the queue is written`)
        failing = false
      } catch (error) {
        if (!failing) log(`history: writing to Postgres failed (${(error as Error).message}); keeping ${batch.length + newEvents.length} entries until it is back`)
        failing = true
        // What arrived meanwhile is newer: it stays, the failed batch goes back in front of it.
        const newer = [...rollups.entries()]
        rollups.clear()
        for (const [key, queued] of [...batch, ...newer]) {
          rollups.delete(key)
          rollups.set(key, queued)
        }
        trim(rollups, maxQueued)
        const newerEvents = [...events.values()]
        events.clear()
        for (const event of [...newEvents, ...newerEvents]) events.set(event.id, event)
        trim(events, maxQueued)
        for (const scale of ['minute', 'hour', 'events'] as const) {
          const before = prunes[scale]
          if (before !== undefined) pruned[scale] = Math.max(pruned[scale] ?? 0, before)
        }
      }
    })().finally(() => {
      running = null
    })
    return running
  }

  const timer = setInterval(() => void flush(), flushMs)
  timer.unref?.()

  return {
    store,
    eventLog,
    events: loaded,
    flush,
    queued: () => rollups.size + events.size,
    /** Stops the timer and writes what is left. */
    close: async () => {
      clearInterval(timer)
      await running
      await flush()
    },
  }
}
