/**
 * The arithmetic of a load run, kept apart so it can be tested: a seeded random source (the same run
 * sends the same requests), exact percentiles over every sample (no histogram buckets), and one line
 * of a request record.
 */

/** mulberry32: a small seeded generator; a run with the same seed picks the same routes and values. */
export const seeded = (seed: number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** Nearest-rank percentile of an ascending array: the smallest value with at least p of the samples at or below it. */
export const percentile = (sorted: readonly number[], p: number) => {
  if (!sorted.length) return null
  const rank = Math.max(1, Math.ceil(p * sorted.length))
  return sorted[Math.min(sorted.length, rank) - 1]!
}

export type Spread = { n: number; p50: number | null; p95: number | null; p99: number | null; max: number | null; mean: number | null }

export const spread = (values: readonly number[]): Spread => {
  const sorted = [...values].sort((a, b) => a - b)
  const mean = sorted.length ? sorted.reduce((sum, value) => sum + value, 0) / sorted.length : null
  return { n: sorted.length, p50: percentile(sorted, 0.5), p95: percentile(sorted, 0.95), p99: percentile(sorted, 0.99), max: sorted.at(-1) ?? null, mean }
}

export const ROUTES = ['byId', 'byPromo', 'create'] as const
/** What an ordinary user asks. */
export type UserRoute = (typeof ROUTES)[number]
/** `attack`: the attacker's requests (--attack), kept apart from what users got. */
export type Route = UserRoute | 'attack'

/** The key a user's request carries (x-hive-key): one of `customers`, spread evenly, the same for the same seed. */
export const customerOf = (step: number, i: number, customers: number) => `cust-${(Math.imul(i + Math.imul(step, 7_919), 2_654_435_761) >>> 0) % customers}`

/**
 * One request as the generator saw it. Times are epoch milliseconds with fractions:
 * - due: when the schedule said to send it, the moment a real user would have pressed the button;
 * - sent: when the generator actually sent it (later than due when the generator itself fell behind);
 * - done: when the whole answer came back.
 * done − due is what a user would wait (no coordinated omission), done − sent is the service time,
 * sent − due is the generator's own lateness.
 */
export type RequestRecord = {
  step: number
  route: Route
  due: number
  sent: number
  done: number
  /** HTTP status, or 0 for a refused connection, -1 for a timeout, -2 for a request never sent (generator over its limit). */
  status: number
  /** x-hive-cache: hit, miss or none. */
  cache: 'hit' | 'miss' | ''
  /** x-hive-shed on a 503 from the front's admission. */
  shed: boolean
}

export const CSV_HEADER = 'step,route,due,sent,done,status,cache,shed'
export const toCsv = (r: RequestRecord) => `${r.step},${r.route},${r.due.toFixed(3)},${r.sent.toFixed(3)},${r.done.toFixed(3)},${r.status},${r.cache},${r.shed ? 1 : 0}`
export const fromCsv = (line: string): RequestRecord => {
  const [step, route, due, sent, done, status, cache, shed] = line.split(',')
  return { step: Number(step), route: route as Route, due: Number(due), sent: Number(sent), done: Number(done), status: Number(status), cache: (cache ?? '') as RequestRecord['cache'], shed: shed === '1' }
}

export const NEVER_SENT = -2
export const TIMED_OUT = -1
export const NO_CONNECTION = 0

export type Outcome = 'ok' | 'shed' | 'refused' | 'error' | 'skipped'
/** ok: 2xx/3xx; shed: the front's 503 to keep the SLO; refused: 429 over the quota; error: anything else that was sent. */
export const outcomeOf = (r: Pick<RequestRecord, 'status' | 'shed'>): Outcome => {
  if (r.status === NEVER_SENT) return 'skipped'
  if (r.status === 503 && r.shed) return 'shed'
  if (r.status === 429) return 'refused'
  if (r.status >= 200 && r.status < 400) return 'ok'
  return 'error'
}
