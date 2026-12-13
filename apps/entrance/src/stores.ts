import pg from 'pg'
import type { HiveConfig } from '@hive/contracts'
import { createPool } from '@hive/cell-kit'
import { createLiveHub, NOTIFY_CHANNEL, schemaSql } from '@hive/data'
import { sweepSessions, type Store } from './auth.ts'

/**
 * The data stores of the apps that declare collections or file buckets: per app, a small pool through PgBouncer for
 * requests, and one direct connection that applies the declaration (tables, columns, indexes, the live
 * trigger) and then stays open to LISTEN, because PgBouncer's transaction pooling cannot carry LISTEN.
 *
 * An app is served only after its declaration has been applied; until then its requests are refused as
 * unavailable. A lost listener comes back after RETRY_MS, and every live query of the app runs again.
 */

const RETRY_MS = 5_000

type AppStore = {
  pool: pg.Pool
  listener: pg.Client | null
  ready: boolean
  /** The declaration last applied, so an unchanged one is not applied again. */
  applied: string | null
  retry: NodeJS.Timeout | null
}

export type DataStoresOptions = {
  /** Templates with {app} and {role}: through PgBouncer, and directly. */
  url: string
  migrateUrl: string
  log: (line: string) => void
}

export const dataRole = (app: string) => `${app}-data`
const urlFor = (template: string, app: string) => template.replaceAll('{role}', encodeURIComponent(dataRole(app))).replaceAll('{app}', app)

export const openDataStores = ({ url, migrateUrl, log }: DataStoresOptions) => {
  const live = createLiveHub()
  const apps = new Map<string, AppStore>()
  let current: HiveConfig | null = null
  let closed = false

  const connectListener = async (app: string, entry: AppStore, declaration: string) => {
    const client = new pg.Client({ connectionString: urlFor(migrateUrl, app), application_name: 'hive-entrance-data' })
    const lost = () => {
      if (entry.listener !== client) return
      entry.listener = null
      entry.ready = false
      entry.applied = null
      if (!closed) schedule(app, entry)
    }
    client.on('error', lost)
    client.on('end', lost)
    await client.connect()
    try {
      // This connection applies the declaration (DDL, possibly on large tables) and then only LISTENs:
      // the data role's statement limit (system.sql) is for requests through PgBouncer, not for it.
      await client.query('SET statement_timeout = 0')
      for (const statement of schemaSql(current!.apps[app]?.data)) await client.query(statement)
      await client.query(`LISTEN ${NOTIFY_CHANNEL}`)
    } catch (error) {
      client.removeAllListeners('end')
      await client.end().catch(() => {})
      throw error
    }
    client.on('notification', (message) => message.payload && live.changed(app, message.payload))
    entry.listener = client
    entry.applied = declaration
    entry.ready = true
  }

  const schedule = (app: string, entry: AppStore) => {
    if (entry.retry) return
    entry.retry = setTimeout(() => {
      entry.retry = null
      void prepare(app)
    }, RETRY_MS)
  }

  /** Applies the app's declaration if it changed, and makes sure the listener is up. */
  const prepare = async (app: string) => {
    const entry = apps.get(app)
    const declared = current?.apps[app]
    if (!entry || !declared || !(declared.data || declared.files) || closed) return
    const data = declared.data
    const declaration = JSON.stringify(data ?? null)
    if (entry.ready && entry.applied === declaration) return
    try {
      if (entry.listener) {
        // A changed declaration: apply it on the open connection, the listener stays.
        for (const statement of schemaSql(data)) await entry.listener.query(statement)
        entry.applied = declaration
        entry.ready = true
      } else {
        await connectListener(app, entry, declaration)
      }
      log(`data: ${app} ready, collections ${Object.keys(data?.collections ?? {}).join(', ') || 'none'}${declared.files ? `, file buckets ${Object.keys(declared.files.buckets).join(', ')}` : ''}`)
      live.refreshApp(app)
    } catch (error) {
      entry.ready = false
      log(`data: ${app} is not ready (${(error as Error).message}); trying again in ${RETRY_MS / 1000} s`)
      schedule(app, entry)
    }
  }

  const drop = async (app: string, entry: AppStore) => {
    if (entry.retry) clearTimeout(entry.retry)
    const listener = entry.listener
    entry.listener = null
    entry.ready = false
    apps.delete(app)
    await listener?.end().catch(() => {})
    await entry.pool.end().catch(() => {})
  }

  // Expired sign-in sessions go once an hour.
  const sweep = setInterval(() => {
    for (const [app, entry] of apps) if (entry.ready) sweepSessions(entry.pool as unknown as Store).catch((error: Error) => log(`data: ${app}: session sweep failed (${error.message})`))
  }, 60 * 60_000)
  sweep.unref()

  return {
    live,
    /** Follows the config: new apps get a store, removed ones lose it, changed declarations are applied. */
    sync: async (config: HiveConfig) => {
      current = config
      const wanted = Object.entries(config.apps).filter(([, app]) => app.data || app.files).map(([name]) => name)
      for (const [app, entry] of apps) if (!wanted.includes(app)) await drop(app, entry)
      for (const app of wanted) {
        if (!apps.has(app)) apps.set(app, { pool: createPool(urlFor(url, app), { max: 5, application: 'hive-entrance-data' }), listener: null, ready: false, applied: null, retry: null })
      }
      await Promise.all(wanted.map(prepare))
    },
    store: (app: string): Store | null => {
      const entry = apps.get(app)
      return entry?.ready ? (entry.pool as unknown as Store) : null
    },
    close: async () => {
      closed = true
      clearInterval(sweep)
      await Promise.all([...apps].map(([app, entry]) => drop(app, entry)))
    },
  }
}
