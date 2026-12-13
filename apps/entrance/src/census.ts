import type { Platform } from '@hive/contracts'
import { timed } from './stalls.ts'

/**
 * The census: who has connected, by app, platform, SDK version and frontend version. The compatibility
 * guard reads it to warn «сломает мобильное приложение v1.3», so it has to outlive a restart of the
 * entrance and count the hellos of every entrance instance, not only this one's.
 *
 * In Postgres (ADR-0004: the system's own database, hive_system, schema entrance, role hive-entrance)
 * every instance writes only what it counted since its last write, and Postgres adds it up. Between
 * writes an instance shows what it last read plus what it has counted since. When Postgres is away the
 * counts wait and are added once it is back: a hello is never slowed down by the database.
 */

/** One line of the census. */
export type CensusEntry = { app: string; platform: Platform; sdkVersion: string; appVersion: string; hellos: number; firstSeen: number; lastSeen: number }
export type CensusClient = Pick<CensusEntry, 'app' | 'platform' | 'sdkVersion' | 'appVersion'>

export type Census = {
  /** One hello from this client at this time. */
  record: (client: CensusClient, at: number) => void
  entries: () => CensusEntry[]
  /** Where the census lives, and how many lines wait for Postgres. */
  health: () => { store: 'memory' | 'postgres'; queued: number }
  close: () => Promise<void>
}

const keyOf = ({ app, platform, sdkVersion, appVersion }: CensusClient) => [app, platform, sdkVersion, appVersion].join('|')

/** Adds hellos into a line, or starts one. */
const add = (lines: Map<string, CensusEntry>, client: CensusClient, hellos: number, firstSeen: number, lastSeen: number) => {
  const key = keyOf(client)
  const known = lines.get(key)
  lines.set(
    key,
    known
      ? { ...known, hellos: known.hellos + hellos, firstSeen: Math.min(known.firstSeen, firstSeen), lastSeen: Math.max(known.lastSeen, lastSeen) }
      : { app: client.app, platform: client.platform, sdkVersion: client.sdkVersion, appVersion: client.appVersion, hellos, firstSeen, lastSeen },
  )
}

/** The census of one process: gone when it stops. Development and tests. */
export const createMemoryCensus = (): Census => {
  const lines = new Map<string, CensusEntry>()
  return {
    record: (client, at) => add(lines, client, 1, at, at),
    entries: () => [...lines.values()],
    health: () => ({ store: 'memory', queued: 0 }),
    close: async () => {},
  }
}

/** What the census needs from a database client; pg's Pool fits it. */
export type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> }

/** Run by the entrance before it opens the census, as the schema owner, straight to Postgres. */
export const CENSUS_MIGRATIONS = [
  {
    id: '001-census',
    sql: `
CREATE TABLE census (
  app text NOT NULL,
  platform text NOT NULL,
  sdk_version text NOT NULL,
  app_version text NOT NULL,
  hellos bigint NOT NULL CHECK (hellos >= 0),
  first_seen timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  PRIMARY KEY (app, platform, sdk_version, app_version)
);
CREATE INDEX census_by_last_seen ON census (last_seen);
`,
  },
]

const ms = (column: string) => `(extract(epoch FROM ${column}) * 1000)::float8`

const LOAD = `
SELECT app, platform, sdk_version, app_version, hellos::float8 AS hellos, ${ms('first_seen')} AS first_seen, ${ms('last_seen')} AS last_seen
FROM census
ORDER BY last_seen DESC
LIMIT $1`

/** Adds this instance's counts to the census: two instances writing at once both count. */
const WRITE = `
INSERT INTO census (app, platform, sdk_version, app_version, hellos, first_seen, last_seen)
SELECT a, p, s, v, h, to_timestamp(f / 1000), to_timestamp(l / 1000)
FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::bigint[], $6::float8[], $7::float8[]) AS u(a, p, s, v, h, f, l)
ON CONFLICT (app, platform, sdk_version, app_version) DO UPDATE SET
  hellos = census.hellos + excluded.hellos,
  first_seen = least(census.first_seen, excluded.first_seen),
  last_seen = greatest(census.last_seen, excluded.last_seen)`

const toEntry = (row: Record<string, unknown>): CensusEntry => ({
  app: String(row.app),
  platform: row.platform as Platform,
  sdkVersion: String(row.sdk_version),
  appVersion: String(row.app_version),
  hellos: Number(row.hellos),
  firstSeen: Number(row.first_seen),
  lastSeen: Number(row.last_seen),
})

export type CensusOptions = {
  db: Queryable
  log?: (line: string) => void
  /** How often counts are written and the census read back. */
  flushEveryMs?: number
  /** Lines shown at most, newest first; lines waiting for Postgres at most (an outage with endless new versions is an attack). */
  maxLines?: number
}

/** The census in Postgres, loaded at start; throws if Postgres cannot be read, so the caller may fall back. */
export const openCensus = async ({ db, log = () => {}, flushEveryMs = 2_000, maxLines = 10_000 }: CensusOptions): Promise<Census & { flush: () => Promise<void> }> => {
  let stored = new Map<string, CensusEntry>()
  const load = async () => {
    const { rows } = await db.query(LOAD, [maxLines])
    stored = new Map(rows.map((row) => toEntry(row)).map((entry) => [keyOf(entry), entry]))
  }
  await load()

  /** Counted here and not yet in Postgres. */
  let pending = new Map<string, CensusEntry>()
  /** Being written now: still shown, so the count does not dip while Postgres answers. */
  let inFlight = new Map<string, CensusEntry>()
  let failing = false
  let dropped = 0
  let flushing: Promise<void> | null = null

  const write = async () => {
    if (pending.size) {
      inFlight = pending
      pending = new Map()
      const lines = [...inFlight.values()]
      try {
        await db.query(WRITE, [
          lines.map((line) => line.app),
          lines.map((line) => line.platform),
          lines.map((line) => line.sdkVersion),
          lines.map((line) => line.appVersion),
          lines.map((line) => line.hellos),
          lines.map((line) => line.firstSeen),
          lines.map((line) => line.lastSeen),
        ])
        // In Postgres now: shown as stored until the read below brings the other instances' counts too.
        for (const line of lines) add(stored, line, line.hellos, line.firstSeen, line.lastSeen)
        inFlight = new Map()
      } catch (error) {
        // Put the counts back, together with anything counted while the write was failing.
        for (const line of lines) add(pending, line, line.hellos, line.firstSeen, line.lastSeen)
        inFlight = new Map()
        if (!failing) log(`census: Postgres is not reachable (${(error as Error).message}); counting in memory until it is back`)
        failing = true
        return
      }
    }
    try {
      // Read only once the counts are in: what is shown never counts a hello twice.
      await load()
    } catch (error) {
      if (!failing) log(`census: Postgres is not reachable (${(error as Error).message}); counting in memory until it is back`)
      failing = true
      return
    }
    if (failing || dropped) log(`census: Postgres is back${dropped ? `; ${dropped} new client versions were not counted while it was away` : ''}`)
    failing = false
    dropped = 0
  }
  const flush = () => (flushing ??= write().finally(() => (flushing = null)))
  const timer = setInterval(timed('census flush', () => void flush()), flushEveryMs)
  timer.unref()

  return {
    record: (client, at) => {
      if (!pending.has(keyOf(client)) && pending.size >= maxLines) return void dropped++
      add(pending, client, 1, at, at)
    },
    entries: () => {
      const shown = new Map(stored)
      for (const line of [...inFlight.values(), ...pending.values()]) add(shown, line, line.hellos, line.firstSeen, line.lastSeen)
      return [...shown.values()]
    },
    health: () => ({ store: 'postgres', queued: pending.size }),
    flush,
    close: async () => {
      clearInterval(timer)
      await flush()
      // a write already running when close came may have left counts behind: one more try
      if (pending.size) await flush()
    },
  }
}
