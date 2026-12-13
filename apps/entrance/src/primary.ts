import cluster, { type Worker } from 'node:cluster'
import { generateKeyPairSync } from 'node:crypto'
import { POLLEN_EVERY_MS, type PollenSummary, type QuotaUsage } from '@hive/contracts'
import { mergePollen } from '@hive/cell-kit'
import { dealShares } from './quota.ts'

/**
 * The entrance in N processes (HIVE_ENTRANCE_WORKERS=N): this primary serves nothing itself. It deals the
 * connections on the entrance's port out to the workers in turn (round robin, on Windows too), starts a
 * worker again if one ends, and makes the workers one voice on the bus:
 * - one signing key for all, so a token from one process is good at another (HIVE_ENTRANCE_KEY, or a
 *   fresh one per start of the primary, as a lone entrance has);
 * - every 5 s it adds up the workers' usage of each quota and their pollen per cell, and hands the sums to
 *   worker 1 to publish;
 * - every second it deals each app's quota out again by each worker's demand (dealShares): the parts add
 *   up to the quota, and the worker that holds an app's busy connections keeps the bigger part.
 * The census and the sessions live in Postgres and are shared already; the data capability's live streams
 * are per connection, so per worker.
 */

type FromWorker = { hive: 'usage'; reports: QuotaUsage[] } | { hive: 'pollen'; summary: PollenSummary } | { hive: 'demand'; counts: Record<string, number> }


export const startPrimary = (workers: number) => {
  const log = (line: string) => console.log(`[entrance] ${new Date().toISOString().slice(11, 19)} ${line}`)
  cluster.schedulingPolicy = cluster.SCHED_RR
  const key = process.env.HIVE_ENTRANCE_KEY ?? generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const slots = new Map<number, Worker>()
  let stopping = false

  const fork = (slot: number) => {
    const worker = cluster.fork({ HIVE_ENTRANCE_KEY: key, HIVE_ENTRANCE_WORKER: String(slot), HIVE_ENTRANCE_WORKERS: String(workers) })
    slots.set(slot, worker)
    worker.on('message', (message: FromWorker) => {
      if (message?.hive === 'usage') usage.push(...message.reports)
      else if (message?.hive === 'pollen') pollen.push(message.summary)
      else if (message?.hive === 'demand') demand.set(slot, message.counts)
    })
    worker.on('exit', (code) => {
      if (stopping) return
      log(`process ${slot} ended (${code}); starting it again in 1 s`)
      setTimeout(() => fork(slot), 1_000)
    })
  }

  let usage: QuotaUsage[] = []
  let pollen: PollenSummary[] = []
  /** The sums of a period: usage per app, pollen per door (app, cell). */
  const flush = () => {
    const byApp = new Map<string, QuotaUsage>()
    for (const report of usage) {
      const sum = byApp.get(report.app)
      if (!sum) {
        byApp.set(report.app, { ...report, ...(report.shedBy ? { shedBy: { ...report.shedBy } } : {}) })
        continue
      }
      sum.windowMs = Math.max(sum.windowMs, report.windowMs)
      sum.admitted += report.admitted
      sum.refused += report.refused
      sum.shed = (sum.shed ?? 0) + (report.shed ?? 0)
      for (const [cellId, count] of Object.entries(report.shedBy ?? {})) sum.shedBy = { ...sum.shedBy, [cellId]: (sum.shedBy?.[cellId] ?? 0) + count }
      if (report.ts > sum.ts) sum.ts = report.ts
    }
    const byDoor = new Map<string, PollenSummary[]>()
    for (const summary of pollen) byDoor.set(`${summary.app}.${summary.cell}`, [...(byDoor.get(`${summary.app}.${summary.cell}`) ?? []), summary])
    usage = []
    pollen = []
    const merged = [...byDoor.values()].map(mergePollen).filter((summary): summary is PollenSummary => summary !== null)
    if (byApp.size || merged.length) slots.get(1)?.send({ hive: 'publish', usage: [...byApp.values()], pollen: merged })
  }
  const timer = setInterval(flush, POLLEN_EVERY_MS)
  // every second, the quota's parts follow where the callers are
  const demand = new Map<number, Record<string, number>>()
  const dealer = setInterval(() => {
    const alive = [...slots].filter(([, worker]) => !worker.isDead()).map(([slot]) => slot)
    for (const [slot, shares] of dealShares(demand, alive)) if (Object.keys(shares).length) slots.get(slot)?.send({ hive: 'shares', shares })
    demand.clear()
  }, 1_000)

  const stop = () => {
    if (stopping) return
    stopping = true
    clearInterval(timer)
    clearInterval(dealer)
    // each worker writes its last counts to Postgres before it ends
    for (const worker of slots.values()) worker.send({ hive: 'stop' })
    setTimeout(() => process.exit(0), 10_000).unref()
    cluster.on('exit', () => {
      if ([...slots.values()].every((worker) => worker.isDead())) process.exit(0)
    })
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)

  for (let slot = 1; slot <= workers; slot += 1) fork(slot)
  log(`${workers} processes on one port, connections dealt out in turn; each app's quota dealt among them by demand every second`)
}
