/**
 * The ladder's cache step carried out (protocol 1.14). The queen moves each project's homeostasis
 * ladder; on the cache step or higher, the fronts of the project's cells answer the GET routes the cells
 * named in their manifest's pressure.cache from a cache, for the time each cell allowed.
 *
 * The cache stays on until the project has been at a lower step for the cooldown
 * (regulation.hysteresis.cooldown): the cache is what brings the step down, so turning it off the
 * moment the step falls would only bring the step back up.
 *
 * Steps heard while the bus history is replayed only set the state; once caught up, a step older than
 * STALE_MS is not acted on: a queen that died on step 3 an hour ago is no reason to cache now.
 */

export type PressedCell = {
  front: { pressure: (routes: readonly { route: string; ttlSeconds: number }[]) => void }
  name: string
  routes: readonly { route: string; ttlSeconds: number }[]
}

export type PressureOptions = {
  /** The ladder's step that turns the cache on; 0 when the ladder has no cache step. */
  cacheStep: number
  cooldownMs: number
  routesOf: (app: string) => PressedCell[]
  log: (line: string) => void
  now?: () => number
  setTimer?: (run: () => void, ms: number) => { cancel: () => void }
}

const STALE_MS = 10 * 60_000

const defaultTimer = (run: () => void, ms: number) => {
  const timer = setTimeout(run, ms)
  timer.unref?.()
  return { cancel: () => clearTimeout(timer) }
}

export const createPressure = ({ cacheStep, cooldownMs, routesOf, log, now = () => Date.now(), setTimer = defaultTimer }: PressureOptions) => {
  /** Per app: whether its pressed routes are cached now, the last step heard and when, and the pending turn-off. */
  const apps = new Map<string, { on: boolean; step: number; at: number; why: string; off: { cancel: () => void } | null }>()
  let caughtUp = false

  const entryOf = (app: string) => {
    let entry = apps.get(app)
    if (!entry) apps.set(app, (entry = { on: false, step: 0, at: 0, why: '', off: null }))
    return entry
  }

  const turnOn = (app: string, why: string) => {
    const entry = entryOf(app)
    entry.off?.cancel()
    entry.off = null
    if (entry.on) return
    const cells = routesOf(app)
    if (!cells.length) return
    entry.on = true
    for (const cell of cells) {
      cell.front.pressure(cell.routes)
      log(`${app}: ${why}: ${cell.name} answers ${cell.routes.map((entry) => `${entry.route} (up to ${entry.ttlSeconds} s old)`).join(', ')} from a cache`)
    }
  }

  const turnOff = (app: string) => {
    const entry = entryOf(app)
    entry.off = null
    if (!entry.on) return
    entry.on = false
    for (const cell of routesOf(app)) {
      cell.front.pressure([])
      log(`${app}: calm for ${Math.round(cooldownMs / 1000)} s: ${cell.name} no longer answers its pressed routes from a cache`)
    }
  }

  /** The step decides; `at` is when the queen moved it. */
  const act = (app: string) => {
    const entry = entryOf(app)
    if (cacheStep === 0) return
    if (entry.step >= cacheStep) return turnOn(app, entry.why)
    if (!entry.on || entry.off) return
    const wait = Math.max(0, cooldownMs - (now() - entry.at))
    entry.off = setTimer(() => turnOff(app), wait)
  }

  return {
    /** A step of one app's ladder, as the queen published it at `at`. */
    step: (app: string, step: number, at: number, why: string) => {
      const entry = entryOf(app)
      if (at < entry.at) return
      Object.assign(entry, { step, at, why })
      if (caughtUp) act(app)
    },
    /** The history is replayed: act on the last step of each app, unless it is stale. */
    ready: () => {
      caughtUp = true
      for (const [app, entry] of apps) if (now() - entry.at <= STALE_MS) act(app)
    },
    /** Whether an app's pressed routes are cached now. */
    isOn: (app: string) => apps.get(app)?.on ?? false,
    stop: () => {
      for (const entry of apps.values()) entry.off?.cancel()
    },
  }
}
export type Pressure = ReturnType<typeof createPressure>
