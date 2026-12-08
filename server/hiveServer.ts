import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { WebSocket, WebSocketServer } from 'ws'
import { startHiveSimulation } from '../src/sim/hiveSimulation.ts'
import type { ControlCommand, HiveMessage } from '../src/types.ts'
import { createGuard, type Suspicion } from './guard.ts'
import { checkMessage } from './validate.ts'

export const STREAM_PATH = '/hive.stream'

export type HiveServerOptions = {
  port: number
  /** Interface to listen on. 127.0.0.1 by default, so the stream is not open to the network. */
  host?: string
  cells?: number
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

/** A dashboard's frame, if it is a command this server understands. */
export const parseCommand = (data: string): ControlCommand | null => {
  try {
    const command = JSON.parse(data) as Partial<ControlCommand> | null
    return command?.type === 'jump' && typeof command.at === 'number' && Number.isFinite(command.at) ? { type: 'jump', at: command.at } : null
  } catch {
    return null
  }
}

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
      simulation.guard(level, cause)
    },
  })
  const underAttack = () => guard.level() >= 2
  const capacity = () => (underAttack() ? Math.floor(maxClients / 2) : maxClients)
  const canJump = () => control && !underAttack()

  const loopDelay = monitorEventLoopDelay({ resolution: 20 })
  loopDelay.enable()

  const health = () => ({
    ok: true,
    clients: wss.clients.size,
    cells,
    threat: guard.level(),
    suspicious: guard.counts(),
    memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
    loopLagMs: Math.round(loopDelay.percentile(99) / 1e6),
  })

  const http = createServer(
    // Slowloris: a handshake that never finishes its headers is cut after 10 s, checked every second.
    { headersTimeout: 10_000, requestTimeout: 10_000, connectionsCheckingInterval: 1_000 },
    (request, response) => {
      if (request.url === '/health') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(health()))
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
    greeting = null
    if (!wss.clients.size) return
    const data = encode(message)
    if (data) wss.clients.forEach((socket) => send(socket, data))
  }

  const simulation = startHiveSimulation(cells, broadcast)
  let lastJump = -Infinity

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
    // The only thing a dashboard may send is a jump command, and only if control is on.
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
      const command = control ? parseCommand(String(data)) : null
      if (!command) {
        guard.note('junk')
        return
      }
      if (!canJump() || time - lastJump < MIN_JUMP_GAP_MS) return
      lastJump = time
      log(`jump to ${command.at.toFixed(1)} s`)
      simulation.jump(command.at)
    })
    socket.on('close', () => {
      const left = (perIp.get(address) ?? 1) - 1
      if (left > 0) perIp.set(address, left)
      else perIp.delete(address)
      if (wss.clients.size < 10) log(`dashboard left (${wss.clients.size} now)`)
    })
    greeting ??= encode(simulation.snapshot())
    if (greeting) send(socket, greeting)
    const scenario = encode(simulation.scenario())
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
  const watch = setInterval(() => guard.tick(), 1000)
  const resetDelay = setInterval(() => loopDelay.reset(), 5000)

  const close = () =>
    new Promise<void>((resolve) => {
      clearInterval(sweep)
      clearInterval(watch)
      clearInterval(resetDelay)
      loopDelay.disable()
      simulation.stop()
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
