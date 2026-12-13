import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { WebSocket, WebSocketServer } from 'ws'
import { simulationSource, type HiveSourceFactory } from './source.ts'
import type { AppsReport, CellEvent, ControlCommand, HiveMessage } from '@hive/contracts'
import { createGuard, type Suspicion } from './guard.ts'
import { checkAppsReport, checkChangesReport, checkMessage } from '@hive/contracts/validate'
import { buildReport, createRecorder, HOUR, type Recorder } from '@hive/analytics'

export const STREAM_PATH = '/hive.stream'

export type HiveServerOptions = {
  port: number
  /** Interface to listen on. 127.0.0.1 by default, so the stream is not open to the network. */
  host?: string
  /** Cells of the simulated hive; ignored with a live source. */
  cells?: number
  /** Where the hive comes from: the scripted simulation by default, or the live bus (natsSource). */
  source?: HiveSourceFactory
  /** Browser origins allowed to connect; empty means any. */
  allowedOrigins?: string[]
  /**
   * Whether dashboards may jump the shared scenario to a chapter. Every connected dashboard
   * sees the jump, so it is on by default only when the server listens on loopback.
   */
  control?: boolean
  /**
   * Check every message against the schema registry before sending it, and drop the ones that fail.
   * On by default; turning it off saves a little CPU on a very large hive.
   */
  validate?: boolean
  /** Connections served at once; past this a new one gets HTTP 503. Halved while under attack. */
  maxClients?: number
  /** Connections from one address; past this a new one gets HTTP 429. */
  maxPerIp?: number
  /** Messages one dashboard may send per second; it only ever needs a jump now and then. */
  messagesPerSecond?: number
  /** How often dead connections are swept, in ms. */
  heartbeatMs?: number
  log?: (line: string) => void
  /** The hive's applications for GET /apps, read anew on every request; without it /apps answers 404. */
  apps?: () => AppsReport
  /**
   * The «Что изменилось» recorder; a fresh one in memory by default. The live stream passes one whose
   * store writes through to Postgres, so the history survives a restart.
   */
  recorder?: Recorder
  /** Where the history lives and what waits to be written, for GET /health. */
  history?: () => { store: 'postgres' | 'memory'; queued: number }
}

export type HiveServer = {
  port: number
  clients: () => number
  /** Messages dropped because they did not match the schema registry. */
  rejected: () => number
  /** The threat level the guard measured at the door, 0 to 3. */
  threat: () => number
  close: () => Promise<void>
}

/**
 * A dashboard that reads slower than the hive changes would fall further behind forever.
 * Past this many queued bytes the connection is dropped; the dashboard reconnects and
 * starts again from a fresh snapshot instead of from stale updates.
 */
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024

/** A dashboard still this far behind at two sweeps in a row reads too slowly to keep up. */
const BEHIND_BYTES = 1024 * 1024

/** Jumps closer together than this are ignored: each one resets the whole hive for everyone. */
const MIN_JUMP_GAP_MS = 1000

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])

/** A watched cell's new lines are gathered this long and sent as one message. */
const FEED_FLUSH_MS = 100
/** Requests one dashboard sees per second of a cell's feed; past this they are counted, not sent. */
export const FEED_REQUESTS_PER_SECOND = 200

/** The hive is sampled for «Что изменилось» this often. */
const SAMPLE_MS = 5_000
/** Longest period a dashboard may ask «Что изменилось» for: the minute rollups reach two days back. */
export const MAX_CHANGES_HOURS = 24

/** Hours asked for in /changes?hours=N, within 1 to 24; 6 when not said or unreadable. */
export const changesHours = (url: string) => {
  const hours = Number(new URL(url, 'http://hive').searchParams.get('hours') ?? 6)
  return Number.isFinite(hours) ? Math.min(MAX_CHANGES_HOURS, Math.max(1, Math.round(hours))) : 6
}

/** A dashboard's frame, if it is a command this server understands. */
export const parseCommand = (data: string): ControlCommand | null => {
  try {
    const command = JSON.parse(data) as Record<string, unknown> | null
    if (command?.type === 'jump') return typeof command.at === 'number' && Number.isFinite(command.at) ? { type: 'jump', at: command.at } : null
    if (command?.type === 'watch') {
      const { cellId } = command
      if (cellId === null) return { type: 'watch', cellId: null }
      return typeof cellId === 'string' && cellId.length > 0 && cellId.length <= 200 ? { type: 'watch', cellId } : null
    }
    if (command?.type === 'decide') {
      const { subject, id, decision } = command
      const valid =
        (subject === 'plan' || subject === 'storage') &&
        (decision === 'approve' || decision === 'reject') &&
        typeof id === 'string' &&
        id.length > 0 &&
        id.length <= 200
      return valid ? { type: 'decide', subject, id, decision } : null
    }
    if (command?.type === 'backup') {
      const { action, target } = command
      if (action !== 'backup' && action !== 'drill' && action !== 'copy' && action !== 'drop-copy') return null
      if (target !== undefined && (typeof target !== 'number' || !Number.isFinite(target) || target < 0)) return null
      return target === undefined ? { type: 'backup', action } : { type: 'backup', action, target }
    }
    return null
  } catch {
    return null
  }
}

/**
 * The feed one dashboard watches. Lines wait in a queue until the next flush. Requests are the only
 * lines that are sampled: past the per-second budget they are counted, and the dashboard prints the
 * count; signals and decisions always go through.
 */
type Watch = { cellId: string; unwatch: () => void; queue: CellEvent[]; skipped: number; second: number; requests: number }

/**
 * hive.stream over WebSocket. One simulated hive is shared by every dashboard: a new
 * connection gets a snapshot of the current state, then the same updates and signals as everyone.
 */
export const createHiveServer = (options: HiveServerOptions): Promise<HiveServer> => {
  const {
    port,
    host = '127.0.0.1',
    cells = 812,
    allowedOrigins = [],
    heartbeatMs = 5_000,
    validate = true,
    maxClients = 200,
    maxPerIp = 20,
    messagesPerSecond = 5,
    log = () => {},
  } = options
  const control = options.control ?? LOOPBACK.has(host)
  const alive = new WeakSet<WebSocket>()

  // The guard turns what it sees at the door into the hive's threat level (8). From level 2 the door
  // tightens: half the connections, and no dashboard may jump the shared scenario.
  const guard = createGuard({
    onChange: (level, cause) => {
      log(`guard: threat ${level}, ${cause}`)
      source.guard?.(level, cause)
    },
  })
  const underAttack = () => guard.level() >= 2
  const capacity = () => (underAttack() ? Math.floor(maxClients / 2) : maxClients)
  const canJump = () => control && !underAttack() && !!source.jump

  const loopDelay = monitorEventLoopDelay({ resolution: 20 })
  loopDelay.enable()

  const health = () => ({
    ok: true,
    clients: wss.clients.size,
    // what the source shows now: the live hive's instances, or the simulation's cells
    cells: source.snapshot().cells.length,
    history: options.history?.() ?? { store: 'memory' as const, queued: 0 },
    threat: guard.level(),
    suspicious: guard.counts(),
    memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    loopLagMs: Math.round(loopDelay.percentile(99) / 1e6),
  })

  // «Что изменилось»: every group sampled every 5 s into minute and hour rollups, plus the hive's signals.
  const recorder = options.recorder ?? createRecorder()

  /** A dashboard on another port reads /changes too, if its origin is allowed. */
  const corsHeaders = (request: IncomingMessage): Record<string, string> => {
    const origin = request.headers.origin
    if (!origin) return {}
    if (allowedOrigins.length && !allowedOrigins.includes(origin)) return {}
    return { 'access-control-allow-origin': allowedOrigins.length ? origin : '*', vary: 'Origin' }
  }

  const http = createServer(
    // Slowloris: a handshake that never finishes its headers is cut after 10 s, checked every second.
    { headersTimeout: 10_000, requestTimeout: 10_000, connectionsCheckingInterval: 1_000 },
    (request, response) => {
      if (request.url === '/health') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(health()))
        return
      }
      if (request.method === 'GET' && request.url?.startsWith('/changes')) {
        const report = buildReport(recorder, changesHours(request.url) * HOUR)
        const problem = validate ? checkChangesReport(JSON.parse(JSON.stringify(report))) : null
        if (problem) {
          log(`changes report breaks its schema: ${problem}`)
          response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...corsHeaders(request) })
          response.end('report unavailable\n')
          return
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders(request) })
        response.end(JSON.stringify(report))
        return
      }
      if (request.method === 'GET' && request.url === '/apps' && options.apps) {
        const report = options.apps()
        const problem = validate ? checkAppsReport(JSON.parse(JSON.stringify(report))) : null
        if (problem) {
          log(`apps report breaks its schema: ${problem}`)
          response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', ...corsHeaders(request) })
          response.end('apps unavailable\n')
          return
        }
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...corsHeaders(request) })
        response.end(JSON.stringify(report))
        return
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(`hive.stream is at ws://${request.headers.host ?? 'host'}${STREAM_PATH}\n`)
    },
  )

  const originAllowed = (request: IncomingMessage) => {
    if (!allowedOrigins.length) return true
    const origin = request.headers.origin
    return !!origin && allowedOrigins.includes(origin)
  }

  const perIp = new Map<string, number>()
  const addressOf = (request: IncomingMessage) => request.socket.remoteAddress ?? 'unknown'

  /** The door: origin first, then the hive's capacity, then the share of one address. */
  const verifyClient = ({ req }: { req: IncomingMessage }, done: (ok: boolean, code?: number, message?: string) => void) => {
    const refuse = (kind: Suspicion, code: number, message: string) => {
      guard.note(kind)
      done(false, code, message)
    }
    if (!originAllowed(req)) return refuse('origin', 401, 'Unauthorized')
    if (wss.clients.size >= capacity()) return refuse('capacity', 503, 'Hive is full')
    if ((perIp.get(addressOf(req)) ?? 0) >= maxPerIp) return refuse('capacity', 429, 'Too many connections')
    done(true)
  }

  const wss = new WebSocketServer({ server: http, path: STREAM_PATH, maxPayload: 4 * 1024, verifyClient })
  // An error of the listening socket must never take the process down with it.
  wss.on('error', (error) => log(`websocket server error: ${error.message}`))

  const send = (socket: WebSocket, data: string) => {
    if (socket.readyState !== WebSocket.OPEN) return
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      log('dropping a dashboard that fell behind')
      socket.terminate()
      return
    }
    socket.send(data)
  }

  /** The simulation doesn't know the server's policy; scenario frames carry it to the dashboard. */
  const withPolicy = (message: HiveMessage): HiveMessage =>
    message.type === 'scenario' ? { ...message, scenario: { ...message.scenario, controllable: canJump() } } : message

  let rejected = 0

  /**
   * The one way out to dashboards: a message that does not match its schema is logged and dropped,
   * never half-sent. The JSON round trip drops undefined fields first, as the wire would.
   */
  const encode = (message: HiveMessage): string | null => {
    const data = JSON.stringify(withPolicy(message))
    const problem = validate ? checkMessage(JSON.parse(data)) : null
    if (!problem) return data
    rejected += 1
    log(`dropped a ${message.type} message that breaks its schema: ${problem}`)
    return null
  }

  /**
   * The greeting snapshot is the heaviest message: every cell, encoded and checked against its schema.
   * It is built once and reused until the hive changes, so a burst of new connections costs one build.
   */
  let greeting: string | null = null

  const broadcast = (message: HiveMessage) => {
    recorder.observe(message)
    greeting = null
    if (!wss.clients.size) return
    const data = encode(message)
    if (data) wss.clients.forEach((socket) => send(socket, data))
  }

  const source = (options.source ?? simulationSource(cells))(broadcast)
  let lastJump = -Infinity

  const watches = new Map<WebSocket, Watch>()

  const unwatch = (socket: WebSocket) => {
    watches.get(socket)?.unwatch()
    watches.delete(socket)
  }

  const watch = (socket: WebSocket, cellId: string | null) => {
    if (watches.get(socket)?.cellId === cellId) return
    unwatch(socket)
    if (!cellId || !source.watch) return
    const entry: Watch = { cellId, unwatch: () => {}, queue: [], skipped: 0, second: 0, requests: 0 }
    watches.set(socket, entry)
    entry.unwatch = source.watch(cellId, (events) => {
      const second = Math.floor(Date.now() / 1000)
      if (second !== entry.second) {
        entry.second = second
        entry.requests = 0
      }
      for (const event of events) {
        if (event.kind === 'request' && ++entry.requests > FEED_REQUESTS_PER_SECOND) entry.skipped += 1
        else entry.queue.push(event)
      }
    })
  }

  const flushFeeds = setInterval(() => {
    watches.forEach((entry, socket) => {
      if (!entry.queue.length && !entry.skipped) return
      const data = encode({ type: 'cell-feed', cellId: entry.cellId, events: entry.queue, ...(entry.skipped ? { skipped: entry.skipped } : {}) })
      entry.queue = []
      entry.skipped = 0
      if (data) send(socket, data)
    })
  }, FEED_FLUSH_MS)

  wss.on('connection', (socket, request) => {
    const address = addressOf(request)
    perIp.set(address, (perIp.get(address) ?? 0) + 1)
    alive.add(socket)
    if (wss.clients.size <= 10) log(`dashboard connected from ${address} (${wss.clients.size} now)`)

    // A token bucket: a short burst is fine, a steady stream above the rate closes the connection.
    let tokens = messagesPerSecond * 2
    let refilledAt = Date.now()
    let closing = false

    socket.on('pong', () => alive.add(socket))
    // A frame over 4 KB or a broken frame ends this connection only, never the process.
    socket.on('error', (error) => {
      if ((error as { code?: string }).code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') guard.note('oversize')
      else guard.note('junk')
    })
    // A dashboard may ask to watch a cell's feed, and jump the scenario if control is on.
    socket.on('message', (data) => {
      if (closing) return
      const time = Date.now()
      tokens = Math.min(messagesPerSecond * 2, tokens + ((time - refilledAt) / 1000) * messagesPerSecond)
      refilledAt = time
      if (tokens < 1) {
        closing = true
        guard.note('flood')
        socket.close(1008, 'Too many messages')
        return
      }
      tokens -= 1
      const command = parseCommand(String(data))
      if (!command || ((command.type === 'jump' || command.type === 'decide' || command.type === 'backup') && !control)) {
        guard.note('junk')
        return
      }
      if (command.type === 'watch') {
        watch(socket, command.cellId)
        return
      }
      if (command.type === 'decide') {
        // Under attack nobody decides from the door; the result reaches every dashboard in the next hive message.
        if (underAttack() || !source.decide) return
        const refused = source.decide(command.subject, command.id, command.decision, `консоль с ${addressOf(request)}`)
        log(`decide ${command.subject} ${command.id}: ${command.decision}${refused ? ` refused: ${refused}` : ''}`)
        return
      }
      if (command.type === 'backup') {
        if (underAttack() || !source.backup) return
        const refused = source.backup(command.action, command.target, `консоль с ${addressOf(request)}`)
        log(`backup ${command.action}${refused ? ` refused: ${refused}` : ''}`)
        return
      }
      if (!canJump() || time - lastJump < MIN_JUMP_GAP_MS) return
      lastJump = time
      log(`jump to ${command.at.toFixed(1)} s`)
      source.jump?.(command.at)
    })
    socket.on('close', () => {
      unwatch(socket)
      const left = (perIp.get(address) ?? 1) - 1
      if (left > 0) perIp.set(address, left)
      else perIp.delete(address)
      if (wss.clients.size < 10) log(`dashboard left (${wss.clients.size} now)`)
    })
    greeting ??= encode(source.snapshot())
    if (greeting) send(socket, greeting)
    const position = source.scenario()
    const scenario = position && encode(position)
    if (scenario) send(socket, scenario)
  })

  // Sweep connections that stopped answering pings (a laptop that went to sleep, a client that stopped
  // reading) and those that stay far behind: their queue would only grow.
  const behind = new WeakSet<WebSocket>()
  const sweep = setInterval(() => {
    wss.clients.forEach((socket) => {
      const lagging = socket.bufferedAmount > BEHIND_BYTES
      if (!alive.has(socket) || (lagging && behind.has(socket))) {
        socket.terminate()
        return
      }
      if (lagging) behind.add(socket)
      else behind.delete(socket)
      alive.delete(socket)
      socket.ping()
    })
  }, heartbeatMs)

  // The guard calms down on its own clock, and the loop delay reads the last few seconds only.
  const guardClock = setInterval(() => guard.tick(), 1000)
  const sampler = setInterval(() => recorder.sample(), SAMPLE_MS)
  const resetDelay = setInterval(() => loopDelay.reset(), 5000)

  const close = () =>
    new Promise<void>((resolve) => {
      clearInterval(sweep)
      clearInterval(guardClock)
      clearInterval(flushFeeds)
      clearInterval(sampler)
      watches.forEach((entry) => entry.unwatch())
      watches.clear()
      clearInterval(resetDelay)
      loopDelay.disable()
      source.stop()
      wss.clients.forEach((socket) => socket.terminate())
      wss.close(() => http.close(() => resolve()))
    })

  return new Promise((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, host, () => {
      const address = http.address() as AddressInfo
      resolve({ port: address.port, clients: () => wss.clients.size, rejected: () => rejected, threat: () => guard.level(), close })
    })
  })
}
