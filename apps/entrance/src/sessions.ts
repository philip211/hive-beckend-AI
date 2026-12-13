import { randomUUID } from 'node:crypto'
import type { ClientVersion, ContractDeclaration, Platform } from '@hive/contracts'
import type { Queryable } from './census.ts'
import { timed } from './stalls.ts'

/**
 * Sessions of the entrance: one per launch of a frontend, continued by its later hellos (a token
 * renewed, a page reloaded) through resumeFrom. The compatibility guard counts sessions, not hellos:
 * a frontend open all day is one client, not three hundred renewals. With every declaration the app's
 * contract has had, kept by hash, the guard can say what changed for a frontend built against an older one.
 *
 * In Postgres (hive_system, schema entrance, like the census) every instance writes what it saw every
 * 2 s and reads a session another instance started when its client comes back. A hello never waits on
 * Postgres longer than a lookup's few hundred milliseconds: when it is away, sessions start afresh.
 */

export type SessionClient = { app: string; platform: Platform; sdkVersion: string; appVersion: string; contractHash: string }
export type Session = SessionClient & { id: string; startedAt: number; lastSeen: number; hellos: number }

/** A session may be continued this long after its last hello. */
export const RESUME_WITHIN_MS = 24 * 3_600_000
/** A session counts as alive with a hello in this window: the SDK renews its 5-minute token before then. */
export const ACTIVE_WITHIN_MS = 10 * 60_000
/** The guard looks at the sessions of the last week. */
export const VERSIONS_WITHIN_MS = 7 * 24 * 3_600_000
/** Postgres keeps a session this long after its last hello. */
const KEEP_MS = 30 * 24 * 3_600_000

export type Sessions = {
  /** A session for this hello: the one named in resumeFrom if it may go on, a new one otherwise. */
  start: (client: SessionClient, resumeFrom: string | undefined, at: number) => Promise<{ session: Session; resumed: boolean }>
  /** The app's frontend versions over the last week, with their sessions and the ones alive now. */
  versions: (app: string, now: number) => Promise<ClientVersion[]>
  /** Keeps the declaration behind a contract hash (once). */
  remember: (hash: string, declaration: ContractDeclaration) => void
  declarationOf: (hash: string) => ContractDeclaration | undefined
  health: () => { store: 'memory' | 'postgres'; queued: number }
  close: () => Promise<void>
}

/** May `session` be continued by this client now: same app and platform, not too long ago. */
const continues = (session: Session, client: SessionClient, at: number) => session.app === client.app && session.platform === client.platform && at - session.lastSeen <= RESUME_WITHIN_MS

const continued = (session: Session, client: SessionClient, at: number): Session => ({ ...session, ...client, lastSeen: Math.max(session.lastSeen, at), hellos: session.hellos + 1 })

const versionKey = (session: SessionClient) => [session.platform, session.sdkVersion, session.appVersion, session.contractHash].join('|')

/** The versions of an app from sessions at hand: memory's own, or what an instance saw while Postgres was away. */
const versionsOf = (sessions: Iterable<Session>, app: string, now: number): ClientVersion[] => {
  const versions = new Map<string, ClientVersion>()
  for (const session of sessions) {
    if (session.app !== app || now - session.lastSeen > VERSIONS_WITHIN_MS) continue
    const key = versionKey(session)
    const known = versions.get(key) ?? { platform: session.platform, sdkVersion: session.sdkVersion, appVersion: session.appVersion, contractHash: session.contractHash, sessions: 0, active: 0, lastSeen: 0 }
    known.sessions += 1
    if (now - session.lastSeen <= ACTIVE_WITHIN_MS) known.active += 1
    known.lastSeen = Math.max(known.lastSeen, session.lastSeen)
    versions.set(key, known)
  }
  return [...versions.values()].sort((a, b) => b.sessions - a.sessions)
}

/** A bounded map: the oldest entries go first once it is full (an endless stream of new sessions is an attack). */
const bounded = <Value>(limit: number) => {
  const map = new Map<string, Value>()
  return {
    get: (key: string) => map.get(key),
    set: (key: string, value: Value) => {
      map.delete(key)
      map.set(key, value)
      if (map.size > limit) map.delete(map.keys().next().value as string)
    },
    values: () => map.values(),
    size: () => map.size,
  }
}

/** Sessions of one process: gone when it stops. Development, tests, and the fallback when Postgres is away at start. */
export const createMemorySessions = ({ limit = 100_000 } = {}): Sessions => {
  const sessions = bounded<Session>(limit)
  const declarations = new Map<string, ContractDeclaration>()
  return {
    start: async (client, resumeFrom, at) => {
      const known = resumeFrom ? sessions.get(resumeFrom) : undefined
      const resumed = !!known && continues(known, client, at)
      const session = resumed ? continued(known, client, at) : { ...client, id: randomUUID(), startedAt: at, lastSeen: at, hellos: 1 }
      sessions.set(session.id, session)
      return { session, resumed }
    },
    versions: async (app, now) => versionsOf(sessions.values(), app, now),
    remember: (hash, declaration) => void (declarations.has(hash) || declarations.set(hash, declaration)),
    declarationOf: (hash) => declarations.get(hash),
    health: () => ({ store: 'memory', queued: 0 }),
    close: async () => {},
  }
}

/** Run with the census migrations, as the schema owner, straight to Postgres. */
export const SESSION_MIGRATIONS = [
  {
    id: '002-sessions',
    sql: `
CREATE TABLE sessions (
  id uuid PRIMARY KEY,
  app text NOT NULL,
  platform text NOT NULL,
  sdk_version text NOT NULL,
  app_version text NOT NULL,
  contract_hash text NOT NULL,
  started_at timestamptz NOT NULL,
  last_seen timestamptz NOT NULL,
  hellos bigint NOT NULL CHECK (hellos >= 0)
);
CREATE INDEX sessions_by_app_last_seen ON sessions (app, last_seen);
CREATE TABLE contracts (
  hash text PRIMARY KEY,
  app text NOT NULL,
  declaration jsonb NOT NULL,
  first_seen timestamptz NOT NULL DEFAULT now()
);
`,
  },
]

const ms = (column: string) => `(extract(epoch FROM ${column}) * 1000)::float8`
const SESSION_COLUMNS = `id::text AS id, app, platform, sdk_version, app_version, contract_hash, ${ms('started_at')} AS started_at, ${ms('last_seen')} AS last_seen, hellos::float8 AS hellos`

/** Writes what this instance saw: hellos add up, the newest client and time win. */
const WRITE = `
INSERT INTO sessions (id, app, platform, sdk_version, app_version, contract_hash, started_at, last_seen, hellos)
SELECT i, a, p, s, v, c, to_timestamp(st / 1000), to_timestamp(ls / 1000), h
FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::float8[], $8::float8[], $9::bigint[]) AS u(i, a, p, s, v, c, st, ls, h)
ON CONFLICT (id) DO UPDATE SET
  sdk_version = CASE WHEN excluded.last_seen >= sessions.last_seen THEN excluded.sdk_version ELSE sessions.sdk_version END,
  app_version = CASE WHEN excluded.last_seen >= sessions.last_seen THEN excluded.app_version ELSE sessions.app_version END,
  contract_hash = CASE WHEN excluded.last_seen >= sessions.last_seen THEN excluded.contract_hash ELSE sessions.contract_hash END,
  started_at = least(sessions.started_at, excluded.started_at),
  last_seen = greatest(sessions.last_seen, excluded.last_seen),
  hellos = sessions.hellos + excluded.hellos`

const VERSIONS = `
SELECT platform, sdk_version, app_version, contract_hash, count(*)::int AS sessions,
  (count(*) FILTER (WHERE last_seen > to_timestamp($3::float8 / 1000)))::int AS active, ${ms('max(last_seen)')} AS last_seen
FROM sessions
WHERE app = $1 AND last_seen > to_timestamp($2::float8 / 1000)
GROUP BY platform, sdk_version, app_version, contract_hash
ORDER BY sessions DESC
LIMIT 200`

const toSession = (row: Record<string, unknown>): Session => ({
  id: String(row.id),
  app: String(row.app),
  platform: row.platform as Platform,
  sdkVersion: String(row.sdk_version),
  appVersion: String(row.app_version),
  contractHash: String(row.contract_hash),
  startedAt: Number(row.started_at),
  lastSeen: Number(row.last_seen),
  hellos: Number(row.hellos),
})

export type SessionsOptions = {
  db: Queryable
  log?: (line: string) => void
  flushEveryMs?: number
  /** Longest a hello waits for Postgres to find the session it names. */
  lookupMs?: number
  /** Sessions kept at hand, and waiting for Postgres, at most. */
  limit?: number
  now?: () => number
}

/** Sessions in Postgres; throws if Postgres cannot be read at start, so the caller may fall back to memory. */
export const openSessions = async ({ db, log = () => {}, flushEveryMs = 2_000, lookupMs = 300, limit = 100_000, now = () => Date.now() }: SessionsOptions): Promise<Sessions & { flush: () => Promise<void> }> => {
  const declarations = new Map<string, ContractDeclaration>()
  const loadDeclarations = async () => {
    const { rows } = await db.query('SELECT hash, declaration FROM contracts ORDER BY first_seen DESC LIMIT 5000')
    for (const row of rows) declarations.set(String(row.hash), row.declaration as ContractDeclaration)
  }
  await loadDeclarations()

  /** Sessions this instance has seen lately: a renewal within the process needs no lookup. */
  const recent = bounded<Session>(limit)
  /** Seen since the last write: the session as it is now, and the hellos not yet added in Postgres. */
  let pending = new Map<string, { session: Session; hellos: number }>()
  let newDeclarations = new Map<string, ContractDeclaration>()
  let failing = false
  let flushing: Promise<void> | null = null

  const report = (error: Error) => {
    if (!failing) log(`sessions: Postgres is not reachable (${error.message}); sessions start afresh and wait in memory until it is back`)
    failing = true
  }

  const write = async () => {
    const batch = pending
    const contracts = newDeclarations
    pending = new Map()
    newDeclarations = new Map()
    try {
      for (const [hash, declaration] of contracts) {
        await db.query('INSERT INTO contracts (hash, app, declaration) VALUES ($1, $2, $3) ON CONFLICT (hash) DO NOTHING', [hash, declaration.app, JSON.stringify(declaration)])
      }
      if (batch.size) {
        const lines = [...batch.values()]
        await db.query(WRITE, [
          lines.map(({ session }) => session.id),
          lines.map(({ session }) => session.app),
          lines.map(({ session }) => session.platform),
          lines.map(({ session }) => session.sdkVersion),
          lines.map(({ session }) => session.appVersion),
          lines.map(({ session }) => session.contractHash),
          lines.map(({ session }) => session.startedAt),
          lines.map(({ session }) => session.lastSeen),
          lines.map(({ hellos }) => hellos),
        ])
      }
      if (failing) log('sessions: Postgres is back')
      failing = false
    } catch (error) {
      // put them back, merged with what came while the write was failing
      for (const [hash, declaration] of contracts) if (!newDeclarations.has(hash)) newDeclarations.set(hash, declaration)
      for (const [id, line] of batch) {
        const later = pending.get(id)
        if (!later && pending.size >= limit) continue
        pending.set(id, later ? { session: later.session, hellos: later.hellos + line.hellos } : line)
      }
      report(error as Error)
    }
  }
  const flush = () => (flushing ??= write().finally(() => (flushing = null)))
  const timer = setInterval(timed('sessions flush', () => void flush()), flushEveryMs)
  timer.unref()
  // Declarations other instances kept, and sessions nobody came back to in a month.
  const hourly = setInterval(() => {
    void db.query('DELETE FROM sessions WHERE last_seen < to_timestamp($1::float8 / 1000)', [now() - KEEP_MS]).catch(report)
  }, 3_600_000)
  hourly.unref()
  const minutely = setInterval(timed('sessions declarations', () => void loadDeclarations().catch(report)), 60_000)
  minutely.unref()

  /** The session another instance (or this one before a restart) started, if Postgres answers in time. */
  const lookup = async (id: string): Promise<Session | undefined> => {
    const query = db.query(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE id = $1`, [id]).then(({ rows }) => (rows[0] ? toSession(rows[0]) : undefined))
    const late = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), lookupMs).unref())
    try {
      return await Promise.race([query, late])
    } catch (error) {
      report(error as Error)
      return undefined
    } finally {
      query.catch(() => {})
    }
  }

  const keep = (session: Session) => {
    recent.set(session.id, session)
    const line = pending.get(session.id)
    if (!line && pending.size >= limit) return
    pending.set(session.id, { session, hellos: (line?.hellos ?? 0) + 1 })
  }

  return {
    start: async (client, resumeFrom, at) => {
      const known = resumeFrom ? (recent.get(resumeFrom) ?? (await lookup(resumeFrom))) : undefined
      if (known && continues(known, client, at)) {
        const session = continued(known, client, at)
        keep(session)
        return { session, resumed: true }
      }
      const session: Session = { ...client, id: randomUUID(), startedAt: at, lastSeen: at, hellos: 1 }
      keep(session)
      return { session, resumed: false }
    },
    versions: async (app, time) => {
      await flush()
      try {
        const { rows } = await db.query(VERSIONS, [app, time - VERSIONS_WITHIN_MS, time - ACTIVE_WITHIN_MS])
        return rows.map((row) => ({
          platform: row.platform as Platform,
          sdkVersion: String(row.sdk_version),
          appVersion: String(row.app_version),
          contractHash: String(row.contract_hash),
          sessions: Number(row.sessions),
          active: Number(row.active),
          lastSeen: Number(row.last_seen),
        }))
      } catch (error) {
        report(error as Error)
        return versionsOf(recent.values(), app, time)
      }
    },
    remember: (hash, declaration) => {
      if (declarations.has(hash)) return
      declarations.set(hash, declaration)
      newDeclarations.set(hash, declaration)
    },
    declarationOf: (hash) => declarations.get(hash),
    health: () => ({ store: 'postgres', queued: pending.size }),
    flush,
    close: async () => {
      clearInterval(timer)
      clearInterval(hourly)
      clearInterval(minutely)
      await flush()
      if (pending.size || newDeclarations.size) await flush()
    },
  }
}
