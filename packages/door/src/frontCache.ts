import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'

/**
 * The cache a cell's front keeps for a route (ADR-0009, set-cache plans, protocol 1.12). A route is
 * what the cell names in its SQL comment, "GET /orders/:id"; a request matches it by method and by
 * path, a :parameter standing for one segment. Each distinct path and query is kept apart.
 *
 * What is kept is the plain, public answer only: GET, status 200, no Authorization or Cookie on the
 * request, no Set-Cookie and no Cache-Control private/no-store on the answer, and at most MAX_BODY
 * bytes. Anything else goes to the cell as if there were no cache. A route keeps at most MAX_ENTRIES
 * answers; the oldest goes first.
 */

export const MAX_BODY = 256 * 1024
export const MAX_ENTRIES = 1_000

type Entry = { status: number; headers: IncomingHttpHeaders; body: Buffer; storedAt: number; expiresAt: number }
type RouteCache = { route: string; segments: string[]; ttlMs: number; entries: Map<string, Entry>; hits: number; misses: number }

/** Headers that belong to one connection, not to the answer. */
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer'])

export const matchesRoute = (segments: string[], method: string, path: string) => {
  if (method !== 'GET') return false
  const parts = path.split('/').slice(1)
  if (parts.length !== segments.length) return false
  return segments.every((segment, i) => (segment.startsWith(':') ? parts[i]!.length > 0 : segment === parts[i]))
}

/** Whether this request may be answered from a cache at all. */
export const cacheableRequest = (incoming: Pick<IncomingMessage, 'method' | 'headers'>) =>
  incoming.method === 'GET' && !incoming.headers.authorization && !incoming.headers.cookie

/** Whether this answer may be kept. */
export const cacheableAnswer = (status: number | undefined, headers: IncomingHttpHeaders) => {
  if (status !== 200 || headers['set-cookie']) return false
  const control = String(headers['cache-control'] ?? '').toLowerCase()
  return !/(no-store|private|no-cache)/.test(control)
}

export const createFrontCache = (now = () => Date.now()) => {
  const routes = new Map<string, RouteCache>()

  const routeOf = (method: string, url: string) => {
    const path = url.split('?')[0]!
    for (const cache of routes.values()) if (matchesRoute(cache.segments, method, path)) return cache
    return null
  }

  return {
    /** Turns a route's cache on for ttlSeconds, or off with 0; what it held goes either way. */
    set: (route: string, ttlSeconds: number) => {
      routes.delete(route)
      if (ttlSeconds <= 0) return
      const [, path = '/'] = route.split(' ')
      routes.set(route, { route, segments: path.split('/').slice(1), ttlMs: ttlSeconds * 1000, entries: new Map(), hits: 0, misses: 0 })
    },
    /** The routes cached now, with their ttl and counts since they were turned on. */
    list: () => [...routes.values()].map(({ route, ttlMs, entries, hits, misses }) => ({ route, ttlSeconds: ttlMs / 1000, entries: entries.size, hits, misses })),
    /** A kept answer for this request, or the route to keep its answer under, or nothing to do with the cache. */
    /** `path` is the path the instance is asked for; the request's own url by default. */
    lookup: (incoming: Pick<IncomingMessage, 'method' | 'headers' | 'url'>, path = incoming.url ?? '/') => {
      if (!cacheableRequest(incoming)) return null
      const cache = routeOf(incoming.method ?? 'GET', path)
      if (!cache) return null
      const key = path
      const entry = cache.entries.get(key)
      if (entry && entry.expiresAt > now()) {
        cache.hits += 1
        return { hit: entry, ageSeconds: Math.floor((now() - entry.storedAt) / 1000) }
      }
      if (entry) cache.entries.delete(key)
      cache.misses += 1
      return {
        /** Keeps the answer if it may be kept and the route is still cached with the same ttl. */
        keep: (status: number | undefined, headers: IncomingHttpHeaders, body: Buffer) => {
          if (routes.get(cache.route) !== cache || !cacheableAnswer(status, headers) || body.length > MAX_BODY) return
          const kept: IncomingHttpHeaders = {}
          for (const [name, value] of Object.entries(headers)) if (!HOP.has(name)) kept[name] = value
          kept['content-length'] = String(body.length)
          if (cache.entries.size >= MAX_ENTRIES) cache.entries.delete(cache.entries.keys().next().value!)
          cache.entries.set(key, { status: status!, headers: kept, body, storedAt: now(), expiresAt: now() + cache.ttlMs })
        },
      }
    },
  }
}
export type FrontCache = ReturnType<typeof createFrontCache>
