/**
 * Live queries: a subscriber's query runs again whenever its table changes, and the new rows go out
 * only if they differ from the last ones sent. A burst of writes costs one re-run per subscriber: a
 * change marks the subscriber dirty, and it runs at most once per `coalesceMs`.
 *
 * Postgres says which table changed (NOTIFY from a statement trigger, schema.ts); this hub knows who
 * listens to what. It does not know SQL or HTTP: `run` and `push` are the caller's.
 */

export type LiveSubscription = {
  app: string
  collection: string
  session: string
  /** The query as it is, with the caller's rules already in it. */
  run: () => Promise<unknown[]>
  push: (rows: unknown[]) => void
  fail: (error: Error) => void
}

export type LiveHubOptions = {
  coalesceMs?: number
  /** Subscriptions one session may hold at once. */
  perSession?: number
  /** Subscriptions the whole entrance may hold at once. */
  total?: number
  setTimer?: (run: () => void, ms: number) => unknown
}

type Entry = LiveSubscription & { last: string | null; running: boolean; dirty: boolean; timer: unknown; closed: boolean }

export const createLiveHub = ({ coalesceMs = 100, perSession = 20, total = 10_000, setTimer = (run, ms) => setTimeout(run, ms) }: LiveHubOptions = {}) => {
  const entries = new Set<Entry>()

  const execute = async (entry: Entry) => {
    if (entry.closed) return
    if (entry.running) return void (entry.dirty = true)
    entry.running = true
    entry.dirty = false
    try {
      const rows = await entry.run()
      const text = JSON.stringify(rows)
      if (!entry.closed && text !== entry.last) {
        entry.last = text
        entry.push(rows)
      }
    } catch (error) {
      if (!entry.closed) entry.fail(error as Error)
    } finally {
      entry.running = false
      if (entry.dirty && !entry.closed) schedule(entry)
    }
  }

  const schedule = (entry: Entry) => {
    if (entry.timer || entry.closed) return
    entry.timer = setTimer(() => {
      entry.timer = null
      void execute(entry)
    }, coalesceMs)
  }

  return {
    /** Starts a subscription: the first rows go out at once. Returns how to stop it, or why it was refused. */
    subscribe: (subscription: LiveSubscription): { stop: () => void } | { refused: string } => {
      if (entries.size >= total) return { refused: 'улей держит предельное число живых запросов' }
      const own = [...entries].filter((entry) => entry.session === subscription.session).length
      if (own >= perSession) return { refused: `не больше ${perSession} живых запросов на сессию` }
      const entry: Entry = { ...subscription, last: null, running: false, dirty: false, timer: null, closed: false }
      entries.add(entry)
      void execute(entry)
      return {
        stop: () => {
          entry.closed = true
          entries.delete(entry)
        },
      }
    },
    /** A table of an app changed. */
    changed: (app: string, collection: string) => {
      for (const entry of entries) if (entry.app === app && entry.collection === collection) schedule(entry)
    },
    /** Every subscriber of an app runs again (its rules or the store came back). */
    refreshApp: (app: string) => {
      for (const entry of entries) if (entry.app === app) schedule(entry)
    },
    size: () => entries.size,
  }
}

export type LiveHub = ReturnType<typeof createLiveHub>
