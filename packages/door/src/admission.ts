import { routeKey } from '@hive/contracts'
/**
 * How many requests a cell's front lets in at once (protocol 1.14). A request let in past what the cell
 * can serve only waits in a queue inside the cell, and makes everyone behind it wait too. So the front
 * keeps a limit on requests in flight and answers the rest at once with 503: a quick refusal instead of
 * eighteen seconds in a queue.
 *
 * The limit is found, not configured. Two questions decide it every window (at least windowMs and
 * MIN_SAMPLES answers):
 * - Is there a queue? A queue makes routes slower than they usually are. Each route (method and path,
 *   ids folded: GET /orders/:id) keeps its usual median: a low percentile of its windows' medians over
 *   the last five minutes, learned only from windows in which the front held nobody back, so a long
 *   overload teaches nothing and a route that really became slower at a light load (a table grew) is
 *   learned anew. A queue: some route's median at least QUEUE_RATIO times its usual and QUEUE_SHARE of
 *   the SLO more. The median, not the p95: a p95 of the few answers a route gets in a second is its
 *   slowest one, and noise held the limit at 2 in a run.
 * - Is it worth refusing anyone? Only when what is let in already uses more than BUDGET of the SLO
 *   (its p95). Below that the promise has room, and a short queue costs less than a refusal.
 * So: a queue past the budget, or anything far past the SLO, shrinks the limit by a quarter; pressed
 * against the limit with room in the budget or no queue at all, it grows by a tenth; otherwise it holds.
 *
 * History (load runs of 2026-12-13, same seed): comparing the p95 of all let in with the SLO punished a
 * route for being slow by nature (creating an order, 200 ms on a busy machine) and refused 24% at
 * 1000 req/s; the p95 of each route against its usual halved that at 100–400 req/s but kept the p95 at
 * a fifth of the SLO and still refused 21% at 1000 req/s.
 */

export type AdmissionOptions = {
  /** The cell's p95 promise in its manifest. */
  sloMs: number
  initial?: number
  min?: number
  max?: number
  windowMs?: number
}

/** How much slower than usual the slowest route ran in the last judged window: its median against its usual. */
export type RouteSlowdown = { route: string; medianMs: number; usualMs: number; ratio: number }
export type AdmissionState = { limit: number; inFlight: number; shed: number; lastP95Ms: number | null; worst: RouteSlowdown | null }

/** Fewer answers than this in a window say too little about the p95. */
const MIN_SAMPLES = 40
/** A route needs this many answers in a window for its own median to count. */
const ROUTE_SAMPLES = 10
const QUEUE_RATIO = 2
const QUEUE_SHARE = 0.1
const GROW_RATIO = 1.5
const GROW_SHARE = 0.05
/** The share of the SLO a queue may use before anyone is refused. */
const BUDGET = 0.5
const FAR_PAST = 4
/** The usual median of a route: this percentile of its windows over USUAL_MS. */
const USUAL_PERCENTILE = 0.1
const USUAL_MS = 5 * 60_000
/** Windows a route keeps when none came in USUAL_MS. */
const KEEP_WINDOWS = 20
/** Pressed: the window's peak in flight reached this share of the limit. */
const PRESSED = 0.9
const SHRINK = 0.75
const GROW = 0.1

const percentileOf = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!
}

/** The route a request counts under: method and path, its query left out and its ids folded into :id. */
export { routeKey }

export const createAdmission = ({ sloMs, initial = 64, min = 2, max = 1024, windowMs = 1_000 }: AdmissionOptions, now = () => Date.now()) => {
  let limit = Math.min(max, Math.max(min, initial))
  let inFlight = 0
  let peak = 0
  let shed = 0
  let lastP95Ms: number | null = null
  let worst: RouteSlowdown | null = null
  let windowStart = now()
  let samples: { ms: number; route: string }[] = []
  /** Each route's windows: when, and the median it ran at. */
  const history = new Map<string, { at: number; median: number }[]>()

  /** The usual median of a route; a route seen for the first time is usual at what it runs now. */
  const usualOf = (route: string, at: number, median: number) => {
    const windows = history.get(route) ?? []
    // old windows leave, but the last ones stay: a long overload teaches nothing, and forgets nothing either
    const recent = windows.filter((entry) => at - entry.at <= USUAL_MS)
    const kept = recent.length >= KEEP_WINDOWS ? recent : windows.slice(-KEEP_WINDOWS)
    history.set(route, kept)
    return kept.length ? percentileOf(kept.map((entry) => entry.median), USUAL_PERCENTILE) : median
  }
  const learn = (route: string, at: number, median: number) => {
    const windows = history.get(route) ?? []
    windows.push({ at, median })
    history.set(route, windows)
  }

  const adjust = () => {
    const at = now()
    if (at - windowStart < windowMs) return
    if (samples.length < MIN_SAMPLES) {
      // a quiet window says nothing; one that has gone on for long is started over
      if (at - windowStart > windowMs * 5) {
        windowStart = at
        samples = []
        peak = inFlight
      }
      return
    }
    const byRoute = new Map<string, number[]>()
    for (const sample of samples) {
      const values = byRoute.get(sample.route) ?? []
      values.push(sample.ms)
      byRoute.set(sample.route, values)
    }
    const slowdowns: RouteSlowdown[] = []
    const pressed = peak >= limit * PRESSED
    for (const [route, values] of byRoute) {
      if (values.length < ROUTE_SAMPLES) continue
      const median = percentileOf(values, 0.5)
      const first = !history.get(route)?.length
      const usualMs = usualOf(route, at, median)
      slowdowns.push({ route, medianMs: median, usualMs, ratio: usualMs > 0 ? median / usualMs : 1 })
      if (first || !pressed) learn(route, at, median)
    }
    const p95 = percentileOf(samples.map((sample) => sample.ms), 0.95)
    lastP95Ms = p95
    worst = slowdowns.reduce<RouteSlowdown | null>((slowest, entry) => (!slowest || entry.ratio > slowest.ratio ? entry : slowest), null)
    const added = (entry: RouteSlowdown) => entry.medianMs - entry.usualMs
    const queue = slowdowns.some((entry) => entry.ratio >= QUEUE_RATIO && added(entry) > sloMs * QUEUE_SHARE)
    const clear = slowdowns.every((entry) => entry.ratio < GROW_RATIO || added(entry) < sloMs * GROW_SHARE)
    const room = p95 <= sloMs * BUDGET
    if ((queue && !room) || p95 > sloMs * FAR_PAST) limit = Math.max(min, Math.floor(limit * SHRINK))
    else if ((clear || room) && pressed) limit = Math.min(max, limit + Math.max(1, Math.round(limit * GROW)))
    windowStart = at
    samples = []
    peak = inFlight
  }

  return {
    /** Lets one request in, or false: the cell is full and this one is to be refused at once. */
    enter: () => {
      adjust()
      if (inFlight >= limit) {
        shed += 1
        return false
      }
      inFlight += 1
      peak = Math.max(peak, inFlight)
      return true
    },
    /** A request let in has been answered, after ms; route as routeKey gives it. */
    leave: (ms: number, route = '*') => {
      inFlight = Math.max(0, inFlight - 1)
      samples.push({ ms, route })
      adjust()
    },
    /** Refusals since the last call, and the state now. */
    takeShed: () => {
      const count = shed
      shed = 0
      return count
    },
    state: (): AdmissionState => ({ limit, inFlight, shed, lastP95Ms, worst }),
  }
}
export type Admission = ReturnType<typeof createAdmission>
