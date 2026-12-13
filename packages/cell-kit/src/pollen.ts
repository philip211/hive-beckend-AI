import { AsyncLocalStorage } from 'node:async_hooks'
import { hash, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  POLLEN_TOP_KEYS,
  POLLEN_TRACES,
  PollenReported,
  pollenTopic,
  type PollenLine,
  type PollenMarker,
  type PollenSummary,
  type PollenTrace,
  type TraceReason,
} from '@hive/contracts'
import type { NatsConnection } from '@nats-io/transport-node'

/**
 * Pollen on the node side (ADR-0010, contracts/pollen.ts): signing and checking the door's marker,
 * the per-request context an instance counts database rows in, and the counter that folds requests
 * into one summary per window.
 *
 * Everything here is meant to be cheap enough for every request: an HMAC over ~150 bytes, a few map
 * lookups and an array push. A summary leaves on core NATS once per window, never per request.
 */

/** The hive's pollen secret: HIVE_POLLEN_SECRET, or one kept in ~/.hive/pollen-secret (made on first use). */
export const pollenSecret = (env: NodeJS.ProcessEnv = process.env) => {
  if (env.HIVE_POLLEN_SECRET) return env.HIVE_POLLEN_SECRET
  const dir = join(homedir(), '.hive')
  const file = join(dir, 'pollen-secret')
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' })
  }
  return readFileSync(file, 'utf8').trim()
}

/**
 * HMAC-SHA256 (RFC 2104) with the padded keys made once per secret and one-shot hashes: a third of what
 * createHmac costs per call, which matters at every request.
 */
const keys = new Map<string, { inner: Buffer; outer: Buffer }>()
const padded = (secret: string) => {
  let found = keys.get(secret)
  if (found) return found
  let key = Buffer.from(secret)
  if (key.length > 64) key = Buffer.from(hash('sha256', key, 'buffer'))
  const block = Buffer.alloc(64)
  key.copy(block)
  found = { inner: Buffer.from(block.map((byte) => byte ^ 0x36)), outer: Buffer.from(block.map((byte) => byte ^ 0x5c)) }
  keys.set(secret, found)
  return found
}
const mac = (secret: string, payload: string) => {
  const { inner, outer } = padded(secret)
  const first = hash('sha256', Buffer.concat([inner, Buffer.from(payload)]), 'buffer')
  return Buffer.from(hash('sha256', Buffer.concat([outer, first]), 'buffer')).subarray(0, 16)
}

/** Random hex from a pool refilled 4 KB at a time: one system call per hundreds of ids, not one per id. */
let pool = randomBytes(4096)
let used = 0
const randomHex = (bytes: number) => {
  if (used + bytes > pool.length) {
    pool = randomBytes(4096)
    used = 0
  }
  used += bytes
  return pool.toString('hex', used - bytes, used)
}

/** `<base64url JSON>.<base64url 128-bit HMAC>` */
export const signMarker = (secret: string, marker: PollenMarker) => {
  const payload = Buffer.from(JSON.stringify(marker)).toString('base64url')
  return `${payload}.${mac(secret, payload).toString('base64url')}`
}

/** The marker if the signature is the hive's, otherwise null: an unsigned or forged marker says nothing. */
export const verifyMarker = (secret: string, header: string | string[] | undefined): PollenMarker | null => {
  if (typeof header !== 'string') return null
  const dot = header.indexOf('.')
  if (dot <= 0) return null
  const payload = header.slice(0, dot)
  const given = Buffer.from(header.slice(dot + 1), 'base64url')
  const expected = mac(secret, payload)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString()) as PollenMarker
  } catch {
    return null
  }
}

const TRACEPARENT = /^00-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/

/** The trace id of a valid W3C traceparent, or a new one. */
export const traceOf = (traceparent: string | string[] | undefined) => {
  const found = typeof traceparent === 'string' ? TRACEPARENT.exec(traceparent) : null
  return found && found[1] !== '0'.repeat(32) ? found[1]! : randomHex(16)
}

export const traceparentOf = (trace: string) => `00-${trace}-${randomHex(8)}-01`

/** What an instance counts while answering one request; the database wrapper adds to it (db.ts). */
export type RequestContext = { rows: number }
export const requestContext = new AsyncLocalStorage<RequestContext>()

/** Adds rows to the request being answered, if any. */
export const countRows = (context: RequestContext | undefined, result: unknown) => {
  if (!context || !result || typeof result !== 'object') return
  const { rows, rowCount } = result as { rows?: unknown; rowCount?: unknown }
  if (Array.isArray(rows) && rows.length > 0) context.rows += rows.length
  else if (typeof rowCount === 'number' && rowCount > 0) context.rows += rowCount
}

export type PollenEntry = {
  route: string
  key: string
  status: number
  ms: number
  trace: string
  rows?: number
  cached?: boolean
  /** Answered by the door itself. */
  refused?: boolean
  /** Turned away by the fuse to keep the SLO (a refusal too). */
  shed?: boolean
}

/** Samples kept per line for its percentiles; past it a reservoir keeps a fair sample. */
const SAMPLES = 256
/** Lines held at once in a window; past it a new key of a route goes to `*` at once. */
const MAX_LINES = 4_000

type Line = Omit<PollenLine, 'p50Ms' | 'p95Ms' | 'maxMs'> & { samples: number[]; seen: number; maxMs: number }

const newLine = (route: string, key: string): Line => ({
  route,
  key,
  requests: 0,
  errors: 0,
  notFound: 0,
  denied: 0,
  refused: 0,
  shed: 0,
  cached: 0,
  rows: 0,
  samples: [],
  seen: 0,
  maxMs: 0,
})

const nearest = (sorted: number[], share: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)]! : 0)
const round = (ms: number) => Math.round(ms * 10) / 10

const addSample = (line: Line, ms: number) => {
  line.seen += 1
  if (line.samples.length < SAMPLES) line.samples.push(ms)
  else {
    const at = Math.floor(Math.random() * line.seen)
    if (at < SAMPLES) line.samples[at] = ms
  }
}

const merge = (into: Line, from: Line) => {
  into.requests += from.requests
  into.errors += from.errors
  into.notFound += from.notFound
  into.denied += from.denied
  into.refused += from.refused
  into.shed += from.shed
  into.cached += from.cached
  into.rows += from.rows
  into.maxMs = Math.max(into.maxMs, from.maxMs)
  for (const ms of from.samples) addSample(into, ms)
}

const finish = (line: Line): PollenLine => {
  const sorted = [...line.samples].sort((a, b) => a - b)
  const { samples: _samples, seen: _seen, ...counts } = line
  return { ...counts, p50Ms: round(nearest(sorted, 0.5)), p95Ms: round(nearest(sorted, 0.95)), maxMs: round(line.maxMs) }
}

const ID_ROUTE = /:id(\/|$)/
const PRIORITY: TraceReason[] = ['error', 'refused', 'slow', 'suspicious', 'sample']

export type PollenCounterOptions = {
  app: string
  cell: string
  source: PollenSummary['source']
  from: string
  /** A request slower than this is kept as a trace. */
  sloMs: number
  /** One ordinary request in this many is kept as a sample trace. */
  sampleEvery?: number
  now?: () => number
}

export type PollenCounter = {
  record: (entry: PollenEntry) => void
  /** A request reached an instance without a valid marker. */
  unsigned: () => void
  /** The window so far as a summary, and a new window started; null if nothing came. */
  take: () => PollenSummary | null
  setSlo: (sloMs: number) => void
}

export const createPollenCounter = ({ app, cell, source, from, sloMs, sampleEvery = 200, now = Date.now }: PollenCounterOptions): PollenCounter => {
  let lines = new Map<string, Line>()
  let traces = new Map<TraceReason, PollenTrace[]>()
  let unsigned = 0
  let since = now()
  let ordinary = 0
  let slo = sloMs

  const lineOf = (route: string, key: string) => {
    const id = `${route}\u0000${key}`
    let line = lines.get(id)
    if (line) return line
    if (lines.size >= MAX_LINES) return lineOf(route, '*')
    lines.set(id, (line = newLine(route, key)))
    return line
  }

  const why = (entry: PollenEntry): TraceReason | null => {
    if (entry.refused) return 'refused'
    if (entry.status >= 500) return 'error'
    if (entry.ms > slo) return 'slow'
    if (entry.status === 401 || entry.status === 403 || (entry.status === 404 && ID_ROUTE.test(entry.route))) return 'suspicious'
    ordinary += 1
    return ordinary % sampleEvery === 0 ? 'sample' : null
  }

  const keep = (entry: PollenEntry, reason: TraceReason) => {
    const kept = traces.get(reason) ?? []
    if (kept.length >= POLLEN_TRACES) return
    kept.push({
      trace: entry.trace,
      route: entry.route,
      key: entry.key,
      status: entry.status,
      ms: round(entry.ms),
      ...(entry.rows !== undefined ? { rows: entry.rows } : {}),
      at: new Date(now()).toISOString(),
      why: reason,
    })
    traces.set(reason, kept)
  }

  return {
    record: (entry) => {
      const line = lineOf(entry.route, entry.key)
      line.requests += 1
      if (entry.shed) line.shed += 1
      if (entry.refused) line.refused += 1
      else if (entry.status >= 500) line.errors += 1
      else if (entry.status === 404) line.notFound += 1
      else if (entry.status === 401 || entry.status === 403) line.denied += 1
      if (entry.cached) line.cached += 1
      if (entry.rows) line.rows += entry.rows
      line.maxMs = Math.max(line.maxMs, entry.ms)
      addSample(line, entry.ms)
      const reason = why(entry)
      if (reason) keep(entry, reason)
    },
    unsigned: () => void (unsigned += 1),
    setSlo: (sloMs) => void (slo = sloMs),
    take: () => {
      const at = now()
      const window = { lines, traces, unsigned, since }
      lines = new Map()
      traces = new Map()
      unsigned = 0
      since = at
      if (window.lines.size === 0 && window.unsigned === 0) return null
      // each route keeps its busiest keys by name, the rest fold into `*`
      const byRoute = new Map<string, Line[]>()
      for (const line of window.lines.values()) byRoute.set(line.route, [...(byRoute.get(line.route) ?? []), line])
      const out: PollenLine[] = []
      for (const [route, routeLines] of byRoute) {
        routeLines.sort((a, b) => b.requests - a.requests)
        const named = routeLines.filter((line) => line.key !== '*').slice(0, POLLEN_TOP_KEYS)
        const rest = routeLines.filter((line) => !named.includes(line))
        for (const line of named) out.push(finish(line))
        if (rest.length) {
          const folded = newLine(route, '*')
          for (const line of rest) merge(folded, line)
          out.push(finish(folded))
        }
      }
      const kept = PRIORITY.flatMap((reason) => window.traces.get(reason) ?? []).slice(0, POLLEN_TRACES)
      return { app, cell, source, from, windowMs: Math.max(1, at - window.since), ts: new Date(at).toISOString(), lines: out, traces: kept, unsigned: window.unsigned }
    },
  }
}

/** Sends a summary on core NATS: no storage, no acknowledgement. A bus that is down loses this window only. */
export const publishPollen = (nc: NatsConnection | null, summary: PollenSummary | null, source: string) => {
  if (!summary || !nc || nc.isClosed()) return
  try {
    nc.publish(pollenTopic(summary.app, summary.cell), JSON.stringify(PollenReported.create(summary, { source })))
  } catch {
    // a permission or a closed connection: statistics, not traffic
  }
}

/**
 * Several summaries of one door's window into one: the entrance in several processes (HIVE_ENTRANCE_WORKERS)
 * has a door per cell in each, and the guard judges a cell's window as a whole. Counts add up; p50 and p95
 * are the requests-weighted mean of the parts (each part's percentiles come from a sample already), the
 * maximum the largest; each route keeps its busiest keys by name again, the rest fold into `*`.
 */
export const mergePollen = (summaries: PollenSummary[]): PollenSummary | null => {
  const [first] = summaries
  if (!first) return null
  if (summaries.length === 1) return first
  type Sum = PollenLine & { weight50: number; weight95: number }
  const add = (into: Sum, line: PollenLine) => {
    into.requests += line.requests
    into.errors += line.errors
    into.notFound += line.notFound
    into.denied += line.denied
    into.refused += line.refused
    into.shed += line.shed
    into.cached += line.cached
    into.rows += line.rows
    into.maxMs = Math.max(into.maxMs, line.maxMs)
    into.weight50 += line.p50Ms * line.requests
    into.weight95 += line.p95Ms * line.requests
  }
  const empty = (route: string, key: string): Sum => ({ route, key, requests: 0, errors: 0, notFound: 0, denied: 0, refused: 0, shed: 0, cached: 0, rows: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, weight50: 0, weight95: 0 })
  const settle = ({ weight50, weight95, ...line }: Sum): PollenLine => ({ ...line, p50Ms: round(weight50 / Math.max(1, line.requests)), p95Ms: round(weight95 / Math.max(1, line.requests)) })
  const sums = new Map<string, Sum>()
  for (const summary of summaries) {
    for (const line of summary.lines) {
      const id = `${line.route}\u0000${line.key}`
      let sum = sums.get(id)
      if (!sum) sums.set(id, (sum = empty(line.route, line.key)))
      add(sum, line)
    }
  }
  const byRoute = new Map<string, Sum[]>()
  for (const sum of sums.values()) byRoute.set(sum.route, [...(byRoute.get(sum.route) ?? []), sum])
  const lines: PollenLine[] = []
  for (const [route, routeSums] of byRoute) {
    routeSums.sort((a, b) => b.requests - a.requests)
    const named = routeSums.filter((sum) => sum.key !== '*').slice(0, POLLEN_TOP_KEYS)
    const rest = routeSums.filter((sum) => !named.includes(sum))
    lines.push(...named.map(settle))
    if (rest.length) {
      const folded = empty(route, '*')
      for (const sum of rest) add(folded, settle(sum))
      lines.push(settle(folded))
    }
  }
  const traces = summaries.flatMap((summary) => summary.traces).sort((a, b) => PRIORITY.indexOf(a.why) - PRIORITY.indexOf(b.why)).slice(0, POLLEN_TRACES)
  const ts = summaries.map((summary) => summary.ts).sort().at(-1)!
  return { ...first, windowMs: Math.max(...summaries.map((summary) => summary.windowMs)), ts, lines, traces, unsigned: summaries.reduce((sum, summary) => sum + summary.unsigned, 0) }
}
