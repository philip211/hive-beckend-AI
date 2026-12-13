import { Agent, request as forward, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import { KEY_HEADER, POLLEN_HEADER, routeKey, TRACEPARENT_HEADER } from '@hive/contracts'
import { createPollenCounter, signMarker, SUPERVISOR_PATH, traceOf, traceparentOf, type PollenCounter } from '@hive/cell-kit'
import type { Admission } from './admission.ts'
import { clientAddress } from './address.ts'
import { createFrontCache, MAX_BODY } from './frontCache.ts'
import type { RuleTable } from './rules.ts'

/**
 * The door in front of one cell (ADR-0010): what a request meets before it reaches an instance.
 * The orchestrator's front (a port per cell) and the entrance's direct path (/v1/cells/<app>/<cell>/…)
 * are both a door; they differ only in where the routing comes from.
 *
 * In the path, cheap and in this order (the innate level):
 * 1. the pollen marker: a client's own x-hive-pollen is wiped, the door's signed one put in its place,
 *    with a traceparent (the client's trace id is kept if it sent a valid one);
 * 2. targeted rules (rules.ts): a blocked key gets 403, a limited one 429 past its rate;
 * 3. the app's quota (rpsApp): 429;
 * 4. the cache: a kept answer goes back without reaching an instance;
 * 5. the fuse (admission.ts): past what keeps the SLO, 503 at once.
 * Then the request goes to the next instance in turn (a canary only its share).
 *
 * Everything that passed, by route and key, is counted for pollen; the owner sends the summary
 * (takePollen) every 5 s. The caller's key is what it states in x-hive-key, or its address.
 */

export type CanaryRoute = { port: number; share: number }

export type DoorOptions = {
  app: string
  cell: string
  /** For messages: `orders`. */
  name: string
  /** Who this door is in pollen: `front`, `entrance`. */
  from: string
  sloMs: number
  host?: string
  /** The app's quota: false refuses the request with 429 before it reaches an instance. */
  admit?: () => boolean
  onRefused?: () => void
  admission?: Admission
  /** The hive's pollen secret; without it the door stamps no marker and counts nothing. */
  secret?: string
  rules?: RuleTable
}

export type Door = {
  /** Serves one request; `path` is what the instance is asked for (the entrance strips its prefix). */
  pass: (incoming: IncomingMessage, response: ServerResponse, path?: string) => void
  route: (ports: number[], canary?: CanaryRoute) => void
  targets: () => { instances: number[]; canary?: CanaryRoute }
  cache: (route: string, ttlSeconds: number) => void
  pressure: (routes: readonly { route: string; ttlSeconds: number }[]) => void
  cached: () => { route: string; ttlSeconds: number; entries: number; hits: number; misses: number }[]
  /** The routes cached now, a plan's or the pressure's, with their ttl. */
  caching: () => { route: string; ttlSeconds: number }[]
  setSlo: (sloMs: number) => void
  takePollen: PollenCounter['take']
}

const agent = new Agent({ keepAlive: true, maxSockets: 256 })
const MAX_KEPT = MAX_BODY

/** What the cell itself serves the hive: health, metrics, the manifest. Never counted, never limited. */
export const SERVICE_PATH = /^\/(health\/|metrics$|manifest$)/
const KEY = /^[\w.:@-]{1,128}$/

const refuse = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  if (response.headersSent) return void response.destroy()
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify(body))
}

/** The caller's key: what it states, if it looks like a key, otherwise its address (behind a trusted proxy, the forwarded one). */
export const keyOf = (incoming: IncomingMessage) => {
  const stated = incoming.headers[KEY_HEADER]
  if (typeof stated === 'string' && KEY.test(stated)) return stated
  return `ip:${clientAddress(incoming)}`
}

export const createDoor = ({ app, cell, name, from, sloMs, host = '127.0.0.1', admit, onRefused, admission, secret, rules }: DoorOptions): Door => {
  let instances: number[] = []
  let canary: CanaryRoute | undefined
  let next = 0
  let counted = 0
  const cache = createFrontCache()
  const planned = new Map<string, number>()
  let pressed = new Map<string, number>()
  const effective = (route: string) => planned.get(route) ?? pressed.get(route) ?? 0
  const setEffective = (route: string, before: number) => {
    const after = effective(route)
    if (after !== before) cache.set(route, after)
  }
  const pollen = createPollenCounter({ app, cell, source: 'door', from, sloMs })

  const pick = () => {
    counted += 1
    if (canary && (instances.length === 0 || counted % Math.max(1, Math.round(1 / canary.share)) === 0)) return canary.port
    return instances.length ? instances[next++ % instances.length]! : null
  }

  const pass = (incoming: IncomingMessage, response: ServerResponse, path = incoming.url ?? '/') => {
    // the supervisor's paths are the orchestrator's alone, never a caller's: they are not passed on
    // (read as the cell reads it, so /./_hive/ is caught too; the token in the cell guards them as well)
    if (path.includes('_hive') && new URL(path, 'http://door').pathname.startsWith(SUPERVISOR_PATH)) {
      incoming.resume()
      return refuse(response, 404, { error: `${name}: not found` })
    }
    const service = SERVICE_PATH.test(path)
    const started = performance.now()
    const route = routeKey(incoming.method, path)
    const key = keyOf(incoming)
    const trace = traceOf(incoming.headers[TRACEPARENT_HEADER])
    const counting = Boolean(secret) && !service
    let cached = false
    let refusedHere = false
    let shedHere = false
    if (counting) {
      response.once('close', () => {
        const status = response.headersSent ? response.statusCode : 0
        pollen.record({ route, key, trace, status, ms: performance.now() - started, cached, refused: refusedHere, shed: shedHere })
      })
    }
    const turnAway = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      refusedHere = true
      incoming.resume()
      refuse(response, status, body, headers)
    }

    if (!service && rules) {
      const verdict = rules.check(app, cell, route, key)
      if (!verdict.pass) {
        return turnAway(verdict.status, { error: verdict.status === 403 ? 'blocked' : 'rate_limited', message: `${name}: ${verdict.rule.reason}`, until: verdict.rule.until }, verdict.status === 429 ? { 'retry-after': '1', 'x-hive-rule': verdict.rule.id } : { 'x-hive-rule': verdict.rule.id })
      }
    }
    if (admit && !service && !admit()) {
      onRefused?.()
      return turnAway(429, { error: `${name}: the app is over its rpsApp quota` }, { 'retry-after': '1' })
    }
    const fromCache = cache.lookup(incoming, path)
    if (fromCache?.hit) {
      cached = true
      incoming.resume()
      response.writeHead(fromCache.hit.status, { ...fromCache.hit.headers, 'x-hive-cache': 'hit', age: String(fromCache.ageSeconds ?? 0) })
      return void response.end(fromCache.hit.body)
    }
    const target = pick()
    if (target === null) return turnAway(503, { error: `${name}: no instance is ready` })
    if (admission && !service) {
      if (!admission.enter()) {
        shedHere = true
        return turnAway(503, { error: `${name}: the cell is full; letting more in would break its SLO` }, { 'retry-after': '1', 'x-hive-shed': 'overload' })
      }
      response.once('close', () => admission.leave(performance.now() - started, route))
    }
    const headers: OutgoingHttpHeaders = { ...incoming.headers }
    delete headers[POLLEN_HEADER]
    if (counting && secret) {
      headers[POLLEN_HEADER] = signMarker(secret, { app, cell, route, key, trace, at: Date.now() })
      headers[TRACEPARENT_HEADER] = traceparentOf(trace)
    }
    const outgoing = forward({ host, port: target, method: incoming.method, path, headers, agent }, (answer) => {
      if (!fromCache) {
        response.writeHead(answer.statusCode ?? 502, answer.headers)
        return void answer.pipe(response)
      }
      response.writeHead(answer.statusCode ?? 502, { ...answer.headers, 'x-hive-cache': 'miss' })
      // the answer goes on to the caller as it comes, and is kept once it has all come
      const chunks: Buffer[] = []
      let size = 0
      answer.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= MAX_KEPT) chunks.push(chunk)
      })
      answer.on('end', () => {
        if (size <= MAX_KEPT) fromCache.keep(answer.statusCode, answer.headers, Buffer.concat(chunks))
      })
      answer.pipe(response)
    })
    outgoing.on('error', () => refuse(response, 502, { error: `${name}: the instance on ${target} did not answer` }))
    incoming.pipe(outgoing)
  }

  return {
    pass,
    route: (ports, trial) => {
      instances = [...ports]
      canary = trial
    },
    targets: () => ({ instances: [...instances], ...(canary ? { canary } : {}) }),
    cache: (route, ttlSeconds) => {
      const before = effective(route)
      if (ttlSeconds > 0) planned.set(route, ttlSeconds)
      else planned.delete(route)
      // a plan's own change always reaches the cache: turning it on again starts it afresh
      if (ttlSeconds > 0 || effective(route) !== before) cache.set(route, effective(route))
    },
    pressure: (routes) => {
      const before = new Map([...new Set([...pressed.keys(), ...routes.map((entry) => entry.route)])].map((route) => [route, effective(route)]))
      pressed = new Map(routes.map((entry) => [entry.route, entry.ttlSeconds]))
      for (const [route, ttl] of before) if (!planned.has(route)) setEffective(route, ttl)
    },
    cached: () => cache.list(),
    caching: () =>
      [...new Set([...planned.keys(), ...pressed.keys()])].map((route) => ({ route, ttlSeconds: effective(route) })).filter((entry) => entry.ttlSeconds > 0),
    setSlo: (ms) => pollen.setSlo(ms),
    takePollen: pollen.take,
  }
}
