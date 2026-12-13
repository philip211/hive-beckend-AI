/**
 * One generator thread. The run's schedule is global: request i of a step is due at start + i/rps, and
 * thread w of W sends every i with i mod W = w, so W threads together send an even rate and no thread
 * waits on another's answers. Every request is recorded with when it was due, sent and done; the
 * thread's own event-loop delay is reported each second, so a step where the generator, not the hive,
 * was late can be told apart.
 */
import http from 'node:http'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { parentPort, workerData } from 'node:worker_threads'
import { customerOf, NEVER_SENT, NO_CONNECTION, seeded, TIMED_OUT, type RequestRecord, type Route, type UserRoute } from './stats.ts'

/**
 * `prefix`: what goes before the cell's own path (the entrance's /v1/cells/<app>/<cell>). `attack`: this
 * thread is the attacker instead: from step `fromStep` it walks random ids that are not there at `rps`,
 * under one key, alongside the users.
 */
export type WorkerSetup = {
  index: number
  workers: number
  host: string
  port: number
  prefix: string
  ids: string[]
  seed: number
  mix: Record<UserRoute, number>
  customers: number
  timeoutMs: number
  inflightLimit: number
  attack?: { rps: number; fromStep: number; key: string }
}
export type StepOrder = { kind: 'step'; step: number; rps: number; startAt: number; durationMs: number }
export type WorkerOrder = StepOrder | { kind: 'abort' } | { kind: 'drain' }
export type WorkerMessage =
  | { kind: 'records'; records: RequestRecord[] }
  | { kind: 'loop'; at: number; index: number; delayP99Ms: number; delayMaxMs: number; inflight: number }
  | { kind: 'drained'; index: number; unanswered: number }

const setup = workerData as WorkerSetup
const port = parentPort!
const agent = new http.Agent({ keepAlive: true, maxSockets: 512 })
const now = () => performance.timeOrigin + performance.now()

let inflight = 0
let batch: RequestRecord[] = []
const flush = () => {
  if (!batch.length) return
  port.postMessage({ kind: 'records', records: batch } satisfies WorkerMessage)
  batch = []
}
setInterval(flush, 200).unref()

const loop = monitorEventLoopDelay({ resolution: 5 })
loop.enable()
setInterval(() => {
  port.postMessage({ kind: 'loop', at: now(), index: setup.index, delayP99Ms: loop.percentile(99) / 1e6, delayMaxMs: loop.max / 1e6, inflight } satisfies WorkerMessage)
  loop.reset()
}, 1_000).unref()

const send = (step: number, route: Route, due: number, method: string, path: string, key: string, body?: unknown) => {
  const payload = body === undefined ? undefined : JSON.stringify(body)
  const sent = now()
  inflight++
  const finish = (status: number, cache: RequestRecord['cache'], shed: boolean) => {
    inflight--
    batch.push({ step, route, due, sent, done: now(), status, cache, shed })
  }
  const req = http.request(
    {
      host: setup.host,
      port: setup.port,
      method,
      path: `${setup.prefix}${path}`,
      agent,
      timeout: setup.timeoutMs,
      headers: { 'x-hive-key': key, ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
    },
    (res) => {
      res.resume()
      res.on('end', () => {
        const cache = res.headers['x-hive-cache']
        finish(res.statusCode ?? 0, cache === 'hit' || cache === 'miss' ? cache : '', res.headers['x-hive-shed'] !== undefined)
      })
      res.on('error', () => finish(NO_CONNECTION, '', false))
    },
  )
  let timedOut = false
  req.on('timeout', () => {
    timedOut = true
    req.destroy()
  })
  req.on('error', () => finish(timedOut ? TIMED_OUT : NO_CONNECTION, '', false))
  if (payload) req.write(payload)
  req.end()
}

let aborted = false

/** The attacker: random ids, nearly all of them not there, at a steady rate under one key. */
const runAttack = async ({ step, startAt, durationMs }: StepOrder, attack: NonNullable<WorkerSetup['attack']>) => {
  if (step < attack.fromStep) return
  const random = seeded((setup.seed ^ Math.imul(step + 1, 31_337)) >>> 0)
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join('')
  const total = Math.floor((attack.rps * durationMs) / 1000)
  const interval = 1000 / attack.rps
  let i = 0
  while (i < total && !aborted) {
    const due = startAt + i * interval
    const wait = due - now()
    if (wait > 1) await new Promise((resolve) => setTimeout(resolve, wait))
    while (i < total && startAt + i * interval <= now()) {
      const at = startAt + i * interval
      if (inflight >= setup.inflightLimit) batch.push({ step, route: 'attack', due: at, sent: at, done: at, status: NEVER_SENT, cache: '', shed: false })
      else send(step, 'attack', at, 'GET', `/orders/${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`, attack.key)
      i += 1
    }
  }
}

/** Schedules a step and returns when its last request is sent; answers still on the way carry the step's number. */
const runStep = async (order: StepOrder) => {
  const { step, rps, startAt, durationMs } = order
  aborted = false
  if (setup.attack) return runAttack(order, setup.attack)
  const random = seeded((setup.seed ^ Math.imul(step + 1, 7_919) ^ Math.imul(setup.index + 1, 104_729)) >>> 0)
  const promo = () => `PROMO-${1 + Math.floor(random() * 400)}`
  const total = Math.floor((rps * durationMs) / 1000)
  const interval = 1000 / rps
  const [byId, byPromo] = [setup.mix.byId, setup.mix.byId + setup.mix.byPromo]
  let i = setup.index
  while (i < total && !aborted) {
    const due = startAt + i * interval
    const wait = due - now()
    if (wait > 1) await new Promise((resolve) => setTimeout(resolve, wait))
    // a Windows timer wakes every ~15.6 ms: send everything that came due meanwhile, each with its own due time
    while (i < total && startAt + i * interval <= now()) {
      const at = startAt + i * interval
      const roll = random()
      const route: UserRoute = roll < byId ? 'byId' : roll < byPromo ? 'byPromo' : 'create'
      const key = customerOf(step, i, setup.customers)
      if (inflight >= setup.inflightLimit) {
        batch.push({ step, route, due: at, sent: at, done: at, status: NEVER_SENT, cache: '', shed: false })
      } else if (route === 'byId') {
        send(step, route, at, 'GET', `/orders/${setup.ids[Math.floor(random() * setup.ids.length)]}`, key)
      } else if (route === 'byPromo') {
        send(step, route, at, 'GET', `/orders?promo=${promo()}`, key)
      } else {
        send(step, route, at, 'POST', '/orders', key, {
          customerId: `customer-${1 + Math.floor(random() * 1000)}`,
          currency: 'RUB',
          items: [{ sku: 'honey-1', quantity: 1 + Math.floor(random() * 3), priceMinor: 45_000 }],
          details: { promo: promo(), channel: random() < 0.5 ? 'web' : 'app' },
        })
      }
      i += setup.workers
    }
  }
}

/** After the last step: what is still in flight comes back or times out, then the thread reports. */
const drain = async () => {
  const until = now() + setup.timeoutMs + 1_000
  while (inflight > 0 && now() < until) await new Promise((resolve) => setTimeout(resolve, 50))
  flush()
  port.postMessage({ kind: 'drained', index: setup.index, unanswered: inflight } satisfies WorkerMessage)
}

// steps come one after another without a gap: a step is ordered while the one before it is still running
let queue = Promise.resolve()
port.on('message', (order: WorkerOrder) => {
  if (order.kind === 'abort') aborted = true
  else if (order.kind === 'drain') queue = queue.then(drain)
  else queue = queue.then(() => runStep(order))
})
