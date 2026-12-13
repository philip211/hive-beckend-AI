import { describe, expect, it } from 'vitest'
import { createPressure } from './pressure.ts'

const ROUTES = [{ route: 'GET /orders/:id', ttlSeconds: 30 }]

/** A pressure controller over one fake front, a hand-moved clock and timers the test fires. */
const setup = ({ cacheStep = 1, routes = ROUTES } = {}) => {
  let at = 1_000_000
  const timers: { run: () => void; due: number; cancelled: boolean }[] = []
  const pressed: (readonly { route: string; ttlSeconds: number }[])[] = []
  const lines: string[] = []
  const pressure = createPressure({
    cacheStep,
    cooldownMs: 120_000,
    routesOf: (app) => (app === 'letok' && routes.length ? [{ front: { pressure: (list) => void pressed.push(list) }, name: 'orders', routes }] : []),
    log: (line) => void lines.push(line),
    now: () => at,
    setTimer: (run, ms) => {
      const timer = { run, due: at + ms, cancelled: false }
      timers.push(timer)
      return { cancel: () => (timer.cancelled = true) }
    },
  })
  const advance = (ms: number) => {
    at += ms
    for (const timer of timers.splice(0)) {
      if (timer.cancelled) continue
      if (timer.due <= at) timer.run()
      else timers.push(timer)
    }
  }
  return { pressure, pressed, lines, advance, now: () => at }
}

describe('the cache step of the ladder', () => {
  it('caches the routes a cell named once the project reaches the cache step, and keeps them through the cooldown', () => {
    const { pressure, pressed, lines, advance, now } = setup()
    pressure.ready()
    pressure.step('letok', 1, now(), 'ступень 1')
    expect(pressed).toEqual([ROUTES])
    expect(lines[0]).toContain('orders answers GET /orders/:id (up to 30 s old) from a cache')
    // higher steps keep it on, without turning it on again
    pressure.step('letok', 3, now(), 'ступень 3')
    expect(pressed).toHaveLength(1)
    pressure.step('letok', 0, now(), 'ступень 0')
    advance(119_000)
    expect(pressure.isOn('letok')).toBe(true)
    advance(2_000)
    expect(pressure.isOn('letok')).toBe(false)
    expect(pressed.at(-1)).toEqual([])
  })

  it('does not turn the cache off when the step comes back up within the cooldown', () => {
    const { pressure, pressed, advance, now } = setup()
    pressure.ready()
    pressure.step('letok', 2, now(), 'ступень 2')
    pressure.step('letok', 0, now(), 'ступень 0')
    advance(60_000)
    pressure.step('letok', 1, now(), 'ступень 1')
    advance(200_000)
    expect(pressure.isOn('letok')).toBe(true)
    expect(pressed).toHaveLength(1)
  })

  it('acts on the last step of the replayed history only when it is fresh, and never without a cache step', () => {
    const fresh = setup()
    fresh.pressure.step('letok', 2, fresh.now() - 60_000, 'ступень 2')
    expect(fresh.pressed).toHaveLength(0)
    fresh.pressure.ready()
    expect(fresh.pressure.isOn('letok')).toBe(true)

    const stale = setup()
    stale.pressure.step('letok', 3, stale.now() - 3_600_000, 'ступень 3')
    stale.pressure.ready()
    expect(stale.pressure.isOn('letok')).toBe(false)

    const none = setup({ cacheStep: 0 })
    none.pressure.ready()
    none.pressure.step('letok', 4, none.now(), 'ступень 4')
    expect(none.pressure.isOn('letok')).toBe(false)
  })

  it('leaves a project whose cells named nothing alone', () => {
    const { pressure, pressed, now } = setup({ routes: [] })
    pressure.ready()
    pressure.step('letok', 4, now(), 'ступень 4')
    expect(pressed).toHaveLength(0)
    expect(pressure.isOn('letok')).toBe(false)
  })
})
