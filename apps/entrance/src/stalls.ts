import { monitorEventLoopDelay, performance, PerformanceObserver } from 'node:perf_hooks'

/**
 * Where the entrance's event loop goes (ADR-0010, the 60–100 ms stalls about every 10 s under load).
 * Every request waits behind whatever holds the loop, so the entrance's own periodic work is measured:
 *
 * - measure(name, work) / timed(name, fn) time a piece of synchronous work; one longer than SLOW_TASK_MS
 *   (10 ms) is said in the log with its name. An async task is measured piece by piece: what runs
 *   between its awaits is what holds the loop.
 * - watchEventLoop(log) turns on monitorEventLoopDelay and a 20 ms probe: a probe that comes more than
 *   STALL_MS late is a stall, said with the measured work (and GC) that ran inside it, or with «nothing
 *   measured» when it was something else (a request's own work, the loop itself). With it, how much
 *   processor time the process got meanwhile: a stall of 200 ms with 20 ms of it is the process waiting
 *   for a processor (the machine is full), not the process busy. Once a minute the delay's p50, p99 and
 *   max, the number of stalls, and how many of them were waiting rather than working.
 */

export const SLOW_TASK_MS = Number(process.env.HIVE_SLOW_TASK_MS ?? 10)
export const STALL_MS = 50
const PROBE_MS = 20
/** Work shorter than this is not kept for naming a stall: it could not have made one. */
const KEPT_MS = 2
const KEEP_FOR_MS = 2_000

type Ran = { name: string; at: number; ms: number }
const recent: Ran[] = []
let say: (line: string) => void = (line) => console.log(line)

const note = (name: string, at: number, ms: number) => {
  if (ms >= KEPT_MS) {
    recent.push({ name, at, ms })
    const old = at - KEEP_FOR_MS
    while (recent.length > 0 && recent[0]!.at + recent[0]!.ms < old) recent.shift()
  }
}

export const measure = <T>(name: string, work: () => T): T => {
  const at = performance.now()
  try {
    return work()
  } finally {
    const ms = performance.now() - at
    note(name, at, ms)
    if (ms > SLOW_TASK_MS) say(`slow: ${name} held the event loop ${ms.toFixed(1)} ms`)
  }
}

/** fn, measured each time it is called (its synchronous part). */
export const timed =
  <A extends unknown[], R>(name: string, fn: (...args: A) => R) =>
  (...args: A): R =>
    measure(name, () => fn(...args))

/** What measured work ran between two moments, longest first: the names of a stall. */
export const ranBetween = (from: number, to: number) =>
  recent
    .filter((ran) => ran.at + ran.ms >= from && ran.at <= to)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 5)

const ms = (nanoseconds: number) => (nanoseconds / 1e6).toFixed(1)

export const watchEventLoop = (log: (line: string) => void, everyMs = 60_000) => {
  say = log
  const delay = monitorEventLoopDelay({ resolution: 10 })
  delay.enable()
  // a collection the size of a stall is named with it
  const gc = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) note('gc', entry.startTime, entry.duration)
  })
  gc.observe({ entryTypes: ['gc'] })
  let stalls = 0
  let waiting = 0
  let worst = 0
  let expected = performance.now() + PROBE_MS
  let cpu = process.cpuUsage()
  const probe = setInterval(() => {
    const time = performance.now()
    const late = time - expected
    expected = time + PROBE_MS
    const used = process.cpuUsage(cpu)
    cpu = process.cpuUsage()
    if (late <= STALL_MS) return
    stalls++
    worst = Math.max(worst, late)
    // processor time over the whole gap since the last probe (the stall and the probe's own period)
    const ranMs = (used.user + used.system) / 1000
    const gap = late + PROBE_MS
    const starved = ranMs < gap / 2
    if (starved) waiting++
    const inside = ranBetween(time - gap, time)
    say(
      `stall: the event loop was held ${late.toFixed(0)} ms; the process ran ${ranMs.toFixed(0)} ms of ${gap.toFixed(0)}${starved ? ' (waiting for a processor: the machine is full)' : ''}` +
        (inside.length ? `; measured inside: ${inside.map((ran) => `${ran.name} ${ran.ms.toFixed(1)} ms`).join(', ')}` : '; nothing measured ran in it'),
    )
  }, PROBE_MS)
  probe.unref()
  const summary = setInterval(() => {
    say(`event loop over ${everyMs / 1000} s: delay p50 ${ms(delay.percentile(50))} ms, p99 ${ms(delay.percentile(99))} ms, max ${ms(delay.max)} ms; ${stalls} stall(s) over ${STALL_MS} ms${stalls ? `, the worst ${worst.toFixed(0)} ms, ${waiting} of them waiting for a processor` : ''}`)
    delay.reset()
    stalls = 0
    waiting = 0
    worst = 0
  }, everyMs)
  summary.unref()
  return {
    stop: () => {
      clearInterval(probe)
      clearInterval(summary)
      gc.disconnect()
      delay.disable()
    },
  }
}
