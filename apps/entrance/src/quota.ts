import type { QuotaUsage } from '@hive/contracts'

/**
 * The app's quota (rpsApp), kept in one place: the entrance. Since ADR-0010's single quota the entrance
 * is the hive's only door from outside, so one bucket per app here is the whole quota: the direct path to
 * cells (/v1/cells) and the data capability (/v1/data) both take from it.
 *
 * It also counts what it let through, what it refused, and what the doors turned away to keep a cell's
 * SLO (shed), and gives that every 5 s as the app's usage report (hive.sys.quota.usage.<app>): what the
 * queen reads to see an app pressed against its quota, and the quorum to judge a quota plan.
 *
 * A bucket holds one second of requests: a quiet minute does not bank a burst.
 */

export type Quota = {
  /** One request against the app's rpsApp; false if the app is over it. Counted either way. */
  take: (app: string, rate: number) => boolean
  /** Requests a cell's door answered 503 to keep its SLO, by cell id (`letok.orders`). */
  shed: (cellId: string, count: number) => void
  /** Each app's usage since the last call, quiet ones too, with its quota now (app → rpsApp); the counts start again. */
  report: (rates: Record<string, number>) => QuotaUsage[]
  /** Requests asked of each app since the last call, let through or not: this process's demand. */
  demand: () => Record<string, number>
  /** The part of each app's quota this process keeps from now (the primary deals them by demand). */
  setShares: (shares: Record<string, number>) => void
}

/**
 * share: the part of each app's rpsApp this process keeps, 1/N to start with when the entrance runs in N
 * processes (HIVE_ENTRANCE_WORKERS). Connections are not dealt out evenly (a client keeps its connection),
 * so the primary deals the parts again every second by each process's demand (setShares): the parts add
 * up to the app's quota, and a process that carries more of an app's callers keeps more of its quota.
 */
export const createQuota = (now: () => number = () => Date.now(), share = 1): Quota => {
  const shares = new Map<string, number>()
  const asked = new Map<string, number>()
  const buckets = new Map<string, { tokens: number; at: number }>()
  const usage = new Map<string, { admitted: number; refused: number; since: number }>()
  const shedBy = new Map<string, number>()
  let since = now()

  const usageOf = (app: string) => {
    let entry = usage.get(app)
    if (!entry) usage.set(app, (entry = { admitted: 0, refused: 0, since }))
    return entry
  }

  return {
    take: (app, quotaRate) => {
      asked.set(app, (asked.get(app) ?? 0) + 1)
      const part = shares.get(app) ?? share
      const rate = Math.max(1, quotaRate * part)
      // a part refills at its own rate but holds twice its second (never past the app's whole second):
      // a client's burst lands on one process, and the steady rate of all parts still adds up to the quota
      const depth = Math.max(1, quotaRate * Math.min(1, part * 2))
      const at = now()
      const bucket = buckets.get(app) ?? { tokens: depth, at }
      bucket.tokens = Math.min(depth, bucket.tokens + ((at - bucket.at) / 1000) * rate)
      bucket.at = at
      buckets.set(app, bucket)
      const entry = usageOf(app)
      if (bucket.tokens < 1) {
        entry.refused += 1
        return false
      }
      bucket.tokens -= 1
      entry.admitted += 1
      return true
    },
    shed: (cellId, count) => {
      if (count <= 0) return
      shedBy.set(cellId, (shedBy.get(cellId) ?? 0) + count)
    },
    demand: () => {
      const counts = Object.fromEntries(asked)
      asked.clear()
      return counts
    },
    setShares: (next) => {
      for (const [app, part] of Object.entries(next)) if (part > 0 && part <= 1) shares.set(app, part)
    },
    report: (rates) => {
      const at = now()
      const reports: QuotaUsage[] = []
      for (const [app, rate] of Object.entries(rates)) {
        if (!(rate > 0)) continue
        const entry = usage.get(app) ?? { admitted: 0, refused: 0, since }
        const cells = Object.fromEntries([...shedBy].filter(([cellId]) => cellId.split('.')[0] === app))
        const shed = Object.values(cells).reduce((sum, count) => sum + count, 0)
        reports.push({
          app,
          windowMs: Math.max(1, at - entry.since),
          admitted: entry.admitted,
          refused: entry.refused,
          shed,
          ...(shed > 0 ? { shedBy: cells } : {}),
          rpsApp: Math.max(1, Math.round(rate)),
          ts: new Date(at).toISOString(),
        })
      }
      usage.clear()
      shedBy.clear()
      since = at
      return reports
    },
  }
}

/**
 * Each worker's part of each app's quota, by the demand each saw in the last second: the parts add up to 1.
 * Every worker keeps at least a quarter of an even part, so one that was quiet can take a new caller at once.
 */
export const dealShares = (demand: Map<number, Record<string, number>>, workers: number[]) => {
  const floor = 1 / workers.length / 4
  const apps = new Set([...demand.values()].flatMap((counts) => Object.keys(counts)))
  const shares = new Map<number, Record<string, number>>(workers.map((slot) => [slot, {}]))
  for (const app of apps) {
    const total = workers.reduce((sum, slot) => sum + (demand.get(slot)?.[app] ?? 0), 0)
    if (total === 0) continue
    const spread = 1 - floor * workers.length
    for (const slot of workers) shares.get(slot)![app] = floor + spread * ((demand.get(slot)?.[app] ?? 0) / total)
  }
  return shares
}
