import { monitorEventLoopDelay } from 'node:perf_hooks'

/**
 * A small metrics registry in the Prometheus text format. Counters only go up; gauges are read when
 * scraped. The event loop lag is always there: a cell whose loop stalls answers late to everything,
 * and this is the first number that shows it.
 */

type Labels = Record<string, string>

const labelKey = (labels: Labels) =>
  Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}="${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`)
    .join(',')

export type Metrics = ReturnType<typeof createMetrics>

export const createMetrics = (base: Labels = {}) => {
  const counters = new Map<string, { help: string; values: Map<string, number> }>()
  const gauges = new Map<string, { help: string; read: () => number }>()
  const loop = monitorEventLoopDelay({ resolution: 20 })
  loop.enable()

  const counter = (name: string, help: string) => {
    const entry = counters.get(name) ?? { help, values: new Map<string, number>() }
    counters.set(name, entry)
    return {
      inc: (labels: Labels = {}, by = 1) => {
        const key = labelKey({ ...base, ...labels })
        entry.values.set(key, (entry.values.get(key) ?? 0) + by)
      },
      value: (labels: Labels = {}) => entry.values.get(labelKey({ ...base, ...labels })) ?? 0,
    }
  }

  const gauge = (name: string, help: string, read: () => number) => {
    gauges.set(name, { help, read })
  }

  gauge('event_loop_lag_p99_seconds', '99th percentile event loop delay since the last scrape', () => loop.percentile(99) / 1e9)
  gauge('process_resident_memory_bytes', 'Resident memory of the process', () => process.memoryUsage().rss)

  const render = () => {
    const lines: string[] = []
    const baseKey = labelKey(base)
    for (const [name, { help, read }] of gauges) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name}${baseKey ? `{${baseKey}}` : ''} ${read()}`)
    }
    for (const [name, { help, values }] of counters) {
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} counter`)
      for (const [key, value] of values) lines.push(`${name}${key ? `{${key}}` : ''} ${value}`)
    }
    loop.reset()
    return `${lines.join('\n')}\n`
  }

  /** Current p99 event loop delay in ms, without resetting the window. */
  const loopLagMs = () => loop.percentile(99) / 1e6

  return { counter, gauge, render, loopLagMs, stop: () => loop.disable() }
}
