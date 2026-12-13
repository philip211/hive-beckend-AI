import type { CellState, CellVitals } from '@hive/contracts'

/**
 * Collects the signal vector of one cell instance between two reports. Every operation the cell
 * does (an HTTP request, a handled event) is recorded with its duration and outcome; the cell sets
 * queue depth, handoff wait and the value of its work itself, since only it knows them.
 */

const percentile = (sorted: number[], share: number) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))])

export type Vitals = ReturnType<typeof createVitals>

export const createVitals = ({ cellId, instance, capacity = 100, maxSamples = 10_000, now: startedAt = Date.now() }: { cellId: string; instance: string; capacity?: number; maxSamples?: number; now?: number }) => {
  let durations: number[] = []
  let windowStart = startedAt
  let busyMs = 0
  let operations = 0
  let failures = 0
  let inFlight = 0
  let deniedActions = 0
  /** Bus consumers: busy time in the window, and the events waiting for each, by consumer. */
  let consumerBusyMs = 0
  const backlogs = new Map<string, number>()
  const gauges: { queueDepth: number; handoffWaitMs: number; valuePerMs?: number; aiTokensUsed?: number } = { queueDepth: 0, handoffWaitMs: 0 }

  const record = (durationMs: number, ok: boolean) => {
    operations += 1
    busyMs += durationMs
    if (!ok) failures += 1
    // past the cap, keep a uniform sample of the window (reservoir sampling) so percentiles stay honest
    if (durations.length < maxSamples) durations.push(durationMs)
    else {
      const slot = Math.floor(Math.random() * operations)
      if (slot < maxSamples) durations[slot] = durationMs
    }
  }

  return {
    record,
    /** Wraps one operation: counts it in flight while it runs, then records its duration and outcome. */
    track: async <Result>(work: () => Promise<Result>): Promise<Result> => {
      const started = performance.now()
      inFlight += 1
      try {
        const result = await work()
        record(performance.now() - started, true)
        return result
      } catch (error) {
        record(performance.now() - started, false)
        throw error
      } finally {
        inFlight -= 1
      }
    },
    begin: () => {
      inFlight += 1
      const started = performance.now()
      return (ok: boolean) => {
        inFlight -= 1
        record(performance.now() - started, ok)
      }
    },
    /**
     * Wraps one event a bus consumer handles: an operation like a request, and also busy time of a
     * consumer, which takes one event at a time.
     */
    consumed: () => {
      inFlight += 1
      const started = performance.now()
      return (ok: boolean) => {
        inFlight -= 1
        const duration = performance.now() - started
        consumerBusyMs += duration
        record(duration, ok)
      }
    },
    /** Events still waiting for one consumer on the bus, from its latest delivery. */
    backlog: (consumer: string, waiting: number) => void backlogs.set(consumer, waiting),
    set: (values: Partial<typeof gauges>) => Object.assign(gauges, values),
    /** An attempt to step outside the manifest: refused by the broker, and a compromise signal. */
    denied: () => {
      deniedActions += 1
    },
    deniedActions: () => deniedActions,
    /** The vector for this window; the window starts over. */
    report: ({ state, eventLoopLagMs, now = Date.now() }: { state: CellState; eventLoopLagMs: number; now?: number }): CellVitals => {
      const sorted = [...durations].sort((a, b) => a - b)
      const round = (value: number) => Math.round(value * 10) / 10
      const vitals: CellVitals = {
        cellId,
        instance,
        state,
        ts: new Date(now).toISOString(),
        load: { inFlight, capacity },
        windowMs: Math.max(1, now - windowStart),
        operations,
        busyMs: round(busyMs),
        ...(backlogs.size === 0 ? {} : { consumerBusyMs: round(consumerBusyMs), backlog: [...backlogs.values()].reduce((sum, waiting) => sum + waiting, 0) }),
        queueDepth: gauges.queueDepth,
        handoffWaitMs: gauges.handoffWaitMs,
        ...(gauges.valuePerMs === undefined ? {} : { valuePerMs: gauges.valuePerMs }),
        latencyMs: { p50: round(percentile(sorted, 0.5)), p95: round(percentile(sorted, 0.95)), p99: round(percentile(sorted, 0.99)) },
        errorRate: operations === 0 ? 0 : failures / operations,
        eventLoopLagMs: round(eventLoopLagMs),
        memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
        ...(gauges.aiTokensUsed === undefined ? {} : { aiTokensUsed: gauges.aiTokensUsed }),
        deniedActions,
      }
      durations = []
      windowStart = now
      busyMs = 0
      consumerBusyMs = 0
      operations = 0
      failures = 0
      return vitals
    },
  }
}
