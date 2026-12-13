import {
  POLLEN_EVERY_MS,
  POLLEN_HEADER,
  routeKey,
  CellManifest,
  CellRegistered,
  CellVitalsReported,
  cellName,
  cellSource,
  manifestProblems,
  type CellState,
  type HiveEvent,
  type SignalDefinition,
} from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { PermissionViolationError, type NatsConnection } from '@nats-io/transport-node'
import { timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Static, TObject } from 'typebox'
import { publishEvent, publishSignal } from './bus.ts'
import { createLog, type Log } from './log.ts'
import { createMetrics, type Metrics } from './metrics.ts'
import { createVitals, type Vitals } from './vitals.ts'
import { createPollenCounter, pollenSecret, publishPollen, requestContext, verifyMarker } from './pollen.ts'

/**
 * The frame of every cell. It validates the manifest, gives the instance its identity
 * (cell://<app>/<cell>/<instance>), serves health, readiness, metrics and the manifest, registers on
 * the bus with hive.sys.cell.register, reports its signal vector every 5 s and shuts down gracefully.
 *
 * - GET /health/live   the process answers; a failure here means restart it
 * - GET /health/ready  every dependency check passes; a failure means stop sending traffic, not restart
 * - GET /metrics       Prometheus text, event loop lag included
 * - GET /manifest      what the cell declared about itself
 *
 * Lifecycle: starting → warming (until readiness passes) → active → draining → stopped. The canary
 * stage and quarantine are set from outside, by the orchestrator and hygiene.
 *
 * Pollen (ADR-0010): a request carries the door's signed marker (x-hive-pollen). The instance counts each
 * one by the marker's route and key, with the database rows it took (db.ts), and sends a summary every
 * 5 s on core NATS (hive.sys.pollen.<app>.<cell>). A request without a valid marker is counted as
 * `unsigned`, by its own route: it came past the door, or with a forged marker.
 *
 * On SIGTERM the cell drains: it turns unready, waits for the load balancer to notice, reports its
 * last vitals, then runs its cleanups in reverse order (consumers before the bus, the bus before the
 * database) and exits. A cleanup that hangs is cut off by the shutdown timeout.
 */

export type Route = (request: IncomingMessage, response: ServerResponse, url: URL) => Promise<boolean> | boolean

export type Cell = {
  manifest: CellManifest
  /** `orders` for letok.orders.v1. */
  name: string
  instance: string
  /** cell://<app>/<cell>/<instance>, the source of every event this instance publishes. */
  source: string
  log: Log
  metrics: Metrics
  vitals: Vitals
  state: () => CellState
  setState: (state: CellState) => void
  /** Adds a readiness check: it throws while the dependency is not usable. */
  check: (name: string, probe: () => Promise<unknown>) => void
  /** Adds a cleanup to run on shutdown. */
  onShutdown: (name: string, cleanup: () => Promise<unknown>) => void
  route: (handler: Route) => void
  /** Connects the cell to the bus: registration, vitals and refused actions go through it. */
  attachBus: (nc: NatsConnection) => void
  /** Emits a signal from this instance; it fades over the signal's TTL. */
  signal: <Data extends TObject>(definition: SignalDefinition<Data>, data: Static<Data>, intensity: number) => HiveEvent<Static<Data>>
  start: () => Promise<{ port: number }>
  stop: (reason?: string) => Promise<void>
}

const checkManifest = compileCheck(CellManifest, 'manifest')

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

const withTimeout = <Result>(promise: Promise<Result>, ms: number, what: string) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms).unref())])

const randomInstance = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(2)), (byte) => byte.toString(16).padStart(2, '0')).join('')

const SERVICE_PATHS = new Set(['/health/live', '/health/ready', '/metrics', '/manifest'])
/**
 * The supervisor's own paths (POST, with x-hive-supervisor: the token it gave the instance in
 * HIVE_SUPERVISOR_TOKEN): /_hive/supervise adopts the instance or says the supervisor is still there,
 * /_hive/shutdown asks it to drain. An orchestrator that starts again uses them for the instances the
 * last one left running, since it has no IPC channel to them. Doors refuse these paths from outside.
 */
export const SUPERVISOR_PATH = '/_hive/'
export const SUPERVISOR_HEADER = 'x-hive-supervisor'
/** How long an instance whose supervisor is gone keeps serving, waiting to be adopted, before it drains. */
const ORPHAN_MS = Number(process.env.HIVE_ORPHAN_MS ?? 10 * 60_000)

const sameToken = (expected: string, given: unknown) => {
  if (!expected || typeof given !== 'string') return false
  const [a, b] = [Buffer.from(expected), Buffer.from(given)]
  return a.length === b.length && timingSafeEqual(a, b)
}

export const createCell = ({
  manifest,
  port = Number(process.env.PORT ?? 0),
  host = process.env.HOST ?? '0.0.0.0',
  instance = process.env.HIVE_INSTANCE ?? randomInstance(),
  capacity = 100,
  vitalsEveryMs = 5_000,
  drainMs = Number(process.env.HIVE_DRAIN_MS ?? 2_000),
  shutdownTimeoutMs = 15_000,
  log: providedLog,
  exit = (code: number) => process.exit(code),
}: {
  manifest: CellManifest
  port?: number
  host?: string
  instance?: string
  /** Operations the instance can hold at once; the vitals report load against it. */
  capacity?: number
  vitalsEveryMs?: number
  /** Time between turning unready and closing, for the load balancer to stop routing here. */
  drainMs?: number
  shutdownTimeoutMs?: number
  log?: Log
  exit?: (code: number) => void
}): Cell => {
  const problem = checkManifest(manifest)
  if (problem) throw new Error(`invalid cell manifest: ${problem}`)
  const rules = manifestProblems(manifest)
  if (rules.length > 0) throw new Error(`invalid cell manifest: ${rules.join('; ')}`)

  const name = cellName(manifest)
  const source = cellSource(manifest.app, name, instance)
  const log = providedLog ?? createLog({ cell: manifest.id, instance })
  const metrics = createMetrics({ cell: manifest.id, app: manifest.app })
  const vitals = createVitals({ cellId: manifest.id, instance, capacity })
  const checks = new Map<string, () => Promise<unknown>>()
  const cleanups: { name: string; cleanup: () => Promise<unknown> }[] = []
  const routes: Route[] = []
  const requests = metrics.counter('http_requests_total', 'HTTP requests, by route and status')
  const denied = metrics.counter('denied_actions_total', 'Actions outside the manifest refused by the broker')
  let state: CellState = 'starting'
  let stopping: Promise<void> | null = null
  const supervisorToken = process.env.HIVE_SUPERVISOR_TOKEN ?? ''
  /** Set while the supervisor is gone: the instance drains when it runs out, unless a supervisor comes first. */
  let orphanTimer: NodeJS.Timeout | null = null
  const orphan = () => {
    if (orphanTimer) clearTimeout(orphanTimer)
    orphanTimer = setTimeout(() => {
      log.warn('no supervisor came back, draining', { orphanMs: ORPHAN_MS })
      onSignal('SIGTERM')
    }, ORPHAN_MS)
    orphanTimer.unref()
  }
  let bus: NatsConnection | null = null
  let vitalsTimer: NodeJS.Timeout | null = null
  let pollenTimer: NodeJS.Timeout | null = null
  const secret = pollenSecret()
  const pollen = createPollenCounter({ app: manifest.app, cell: name, source: 'instance', from: instance, sloMs: manifest.slo.p95Ms })

  const runChecks = async () => {
    const results = await Promise.all(
      [...checks].map(async ([checkName, probe]) => {
        try {
          await withTimeout(probe(), 2_000, checkName)
          return [checkName, 'ok'] as const
        } catch (error) {
          return [checkName, (error as Error).message] as const
        }
      }),
    )
    return { passed: results.every(([, result]) => result === 'ok'), checks: Object.fromEntries(results) }
  }

  const serving = () => state === 'warming' || state === 'canary' || state === 'active'

  const setState = (next: CellState) => {
    if (next === state) return
    log.info('state changed', { from: state, to: next })
    state = next
  }

  const reportVitals = async () => {
    // re-read the state after the checks: a drain may have started while they ran
    if (state === 'warming' && (await runChecks()).passed && state === 'warming') setState('active')
    const report = vitals.report({ state, eventLoopLagMs: metrics.loopLagMs() })
    if (!bus || bus.isClosed()) return
    try {
      await publishEvent(bus, CellVitalsReported, CellVitalsReported.create(report, { source }))
    } catch (error) {
      log.debug('vitals not published', { error })
    }
  }

  // A registration the bus did not take (NATS restarting, its config being reloaded) is tried again with
  // every vitals report, until the hive has it: a cell the hive does not know is invisible to it.
  let registered = false
  let registerFailures = 0
  const register = async () => {
    if (!bus || bus.isClosed() || registered) return
    try {
      await publishEvent(bus, CellRegistered, CellRegistered.create({ instance, manifest, startedAt: new Date().toISOString() }, { source }))
      registered = true
      log.info('registered', { topic: CellRegistered.type, ...(registerFailures ? { afterFailures: registerFailures } : {}) })
    } catch (error) {
      registerFailures += 1
      if (registerFailures === 1) log.error('registration failed, will retry with every vitals report', { error })
      else log.debug('registration failed again', { error, failures: registerFailures })
    }
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://cell')
    if (url.pathname.startsWith(SUPERVISOR_PATH)) return supervise(request, response, url.pathname)
    const service = SERVICE_PATHS.has(url.pathname)
    const done = service ? null : vitals.begin()
    const marker = service ? null : verifyMarker(secret, request.headers[POLLEN_HEADER])
    const context = { rows: 0 }
    const started = performance.now()
    if (!service && !marker) pollen.unsigned()
    response.on('finish', () => {
      requests.inc({ path: service ? url.pathname : 'app', status: String(response.statusCode) })
      done?.(response.statusCode < 500)
      if (service) return
      pollen.record({
        route: marker?.route ?? routeKey(request.method, request.url),
        key: marker?.key ?? 'unsigned',
        trace: marker?.trace ?? '0'.repeat(32),
        status: response.statusCode,
        ms: performance.now() - started,
        rows: context.rows,
      })
    })
    try {
      if (request.method === 'GET' && url.pathname === '/health/live') return json(response, 200, { ok: true, state })
      if (request.method === 'GET' && url.pathname === '/health/ready') {
        const { passed, checks: results } = await runChecks()
        const ready = serving() && passed
        return json(response, ready ? 200 : 503, { ready, state, checks: results, loopLagMs: Math.round(metrics.loopLagMs()) })
      }
      if (request.method === 'GET' && url.pathname === '/metrics') {
        response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' })
        return response.end(metrics.render())
      }
      if (request.method === 'GET' && url.pathname === '/manifest') return json(response, 200, manifest)
      if (!serving()) return json(response, 503, { error: `cell is ${state}` })
      const handled = await requestContext.run(context, async () => {
        for (const route of routes) if (await route(request, response, url)) return true
        return false
      })
      if (!handled) json(response, 404, { error: 'not found' })
    } catch (error) {
      log.error('request failed', { error, path: url.pathname })
      if (!response.headersSent) json(response, 500, { error: 'internal error' })
      else response.destroy()
    }
  })

  /** The supervisor's paths: answered only to the token the instance was started with. */
  const supervise = (request: IncomingMessage, response: ServerResponse, path: string) => {
    request.resume()
    if (request.method !== 'POST' || !sameToken(supervisorToken, request.headers[SUPERVISOR_HEADER])) return json(response, 404, { error: 'not found' })
    if (path === `${SUPERVISOR_PATH}supervise`) {
      // an orphan is adopted, and every later call says the new supervisor is still there
      if (orphanTimer) {
        if (!adopted) log.info('adopted by a new supervisor')
        adopted = true
        orphan()
      }
      return json(response, 200, { instance, pid: process.pid, state, cell: manifest.id })
    }
    if (path === `${SUPERVISOR_PATH}shutdown`) {
      json(response, 202, { instance, state: 'draining' })
      onSignal('SIGTERM')
      return
    }
    return json(response, 404, { error: 'not found' })
  }
  let adopted = false

  const stop = (reason = 'stop') => {
    stopping ??= (async () => {
      setState('draining')
      if (orphanTimer) clearTimeout(orphanTimer)
      log.info('draining', { reason, drainMs })
      if (vitalsTimer) clearInterval(vitalsTimer)
      if (pollenTimer) clearInterval(pollenTimer)
      publishPollen(bus, pollen.take(), source)
      await reportVitals()
      await new Promise((resolve) => setTimeout(resolve, drainMs))
      for (const { name: cleanupName, cleanup } of [...cleanups].reverse()) {
        try {
          await withTimeout(cleanup(), shutdownTimeoutMs, cleanupName)
        } catch (error) {
          log.error('cleanup failed', { name: cleanupName, error })
        }
      }
      await new Promise<void>((resolve) => server.close(() => resolve()))
      server.closeAllConnections()
      metrics.stop()
      setState('stopped')
    })()
    return stopping
  }

  const onSignal = (signal: NodeJS.Signals) => {
    if (stopping) return
    const deadline = setTimeout(() => {
      log.error('shutdown took too long, exiting', { shutdownTimeoutMs })
      exit(1)
    }, shutdownTimeoutMs + drainMs + 1_000)
    deadline.unref()
    void stop(signal).then(() => exit(0))
  }

  const watchRefusals = async (nc: NatsConnection) => {
    for await (const status of nc.status()) {
      if (status.type === 'error' && status.error instanceof PermissionViolationError) {
        vitals.denied()
        denied.inc({ operation: status.error.operation })
        // the broker refused it either way; doing something the manifest did not declare is a compromise signal
        log.error('action outside the manifest refused', { operation: status.error.operation, subject: status.error.subject })
      }
    }
  }

  return {
    manifest,
    name,
    instance,
    source,
    log,
    metrics,
    vitals,
    state: () => state,
    setState,
    check: (checkName, probe) => void checks.set(checkName, probe),
    onShutdown: (cleanupName, cleanup) => void cleanups.push({ name: cleanupName, cleanup }),
    route: (handler) => void routes.push(handler),
    attachBus: (nc) => {
      bus = nc
      void watchRefusals(nc)
    },
    signal: (definition, data, intensity) => {
      const event = definition.create(data, { source, intensity })
      if (bus && !bus.isClosed()) publishSignal(bus, definition, event)
      return event
    },
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          setState('warming')
          process.once('SIGTERM', onSignal)
          process.once('SIGINT', onSignal)
          // A supervisor (the orchestrator) asks for a drain over IPC: on Windows a signal kills outright.
          if (process.send) {
            const onMessage = (message: unknown) => {
              if (message !== 'shutdown') return
              process.off('message', onMessage)
              onSignal('SIGTERM')
            }
            process.on('message', onMessage)
            process.once('disconnect', () => {
              // the supervisor's end of stdout and stderr is gone with it: a log line must not end the process
              for (const stream of [process.stdout, process.stderr]) stream.on('error', () => undefined)
              // started without a token, nobody can adopt it: it drains as before
              if (!supervisorToken) return onSignal('SIGTERM')
              // the entrance keeps routing to it from the last table: it keeps serving and waits for the next supervisor
              adopted = false
              log.warn('supervisor gone: serving on, waiting to be adopted', { orphanMs: ORPHAN_MS })
              orphan()
            })
          }
          const address = server.address()
          const actual = typeof address === 'object' && address ? address.port : port
          log.info('cell started', { port: actual, source, class: manifest.class, emits: manifest.emits.map((entry) => entry.subject) })
          void register().then(reportVitals)
          vitalsTimer = setInterval(() => void register().then(reportVitals), vitalsEveryMs)
          vitalsTimer.unref()
          pollenTimer = setInterval(() => publishPollen(bus, pollen.take(), source), POLLEN_EVERY_MS)
          pollenTimer.unref()
          resolve({ port: actual })
        })
      }),
    stop,
  }
}

/** Reads a JSON request body, refusing anything over the limit. */
export const readJson = (request: IncomingMessage, limitBytes = 64 * 1024) =>
  new Promise<unknown>((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limitBytes) {
        reject(Object.assign(new Error('body too large'), { status: 413 }))
        request.destroy()
      } else chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(Object.assign(new Error('body is not JSON'), { status: 400 }))
      }
    })
    request.on('error', reject)
  })

export { json as sendJson }
