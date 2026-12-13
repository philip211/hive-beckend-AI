import { describe, expect, it } from 'vitest'
import { createAdmission, routeKey } from './admission.ts'

/** A clock the test moves by hand. */
const clock = () => {
  let at = 0
  return { now: () => at, tick: (ms: number) => (at += ms) }
}

/** One window: inFlight requests let in, its answers by route and time, and the last one closing it a second on. */
const windowOf = (admission: ReturnType<typeof createAdmission>, time: ReturnType<typeof clock>, inFlight: number, answers: [route: string, ms: number, count: number][]) => {
  for (let i = 0; i < inFlight; i++) admission.enter()
  const all = answers.flatMap(([route, ms, count]) => Array.from({ length: count }, () => [route, ms] as const))
  time.tick(999)
  for (const [route, ms] of all.slice(0, -1)) admission.leave(ms, route)
  time.tick(1)
  const [route, ms] = all.at(-1)!
  admission.leave(ms, route)
}

describe('admission of a cell front', () => {
  it('folds ids and leaves the query out of a route', () => {
    expect(routeKey('GET', '/orders/01a26cc0-7e69-7cf1-8d63-984ec94d3413')).toBe('GET /orders/:id')
    expect(routeKey('GET', '/orders?promo=PROMO-7')).toBe('GET /orders')
    expect(routeKey('POST', '/orders')).toBe('POST /orders')
    expect(routeKey('GET', '/customers/42/orders')).toBe('GET /customers/:id/orders')
  })

  it('refuses at once past the limit, and lets the next one in when a place frees', () => {
    const admission = createAdmission({ sloMs: 150, initial: 2 })
    expect([admission.enter(), admission.enter(), admission.enter()]).toEqual([true, true, false])
    expect(admission.takeShed()).toBe(1)
    expect(admission.takeShed()).toBe(0)
    admission.leave(10)
    expect(admission.enter()).toBe(true)
  })

  it('does not punish a route for being slow by nature: no queue, no shrinking', () => {
    const time = clock()
    const admission = createAdmission({ sloMs: 150, initial: 20 }, time.now)
    // creating an order takes 250 ms with nobody waiting: past the SLO, but its usual
    for (let k = 0; k < 10; k++) windowOf(admission, time, 20, [['POST /orders', 250, 20], ['GET /orders', 30, 30]])
    expect(admission.state().limit).toBeGreaterThanOrEqual(20)
    expect(admission.state().worst).toMatchObject({ ratio: 1 })
  })

  it('shrinks by a quarter when a queue forms and what is let in uses more than half the SLO', () => {
    const time = clock()
    const admission = createAdmission({ sloMs: 150, initial: 64, min: 4 }, time.now)
    windowOf(admission, time, 30, [['POST /orders', 100, 20], ['GET /orders', 30, 30]])
    expect(admission.state().limit).toBe(64)
    windowOf(admission, time, 30, [['POST /orders', 260, 20], ['GET /orders', 120, 30]])
    expect(admission.state()).toMatchObject({ limit: 48, lastP95Ms: 260, worst: { route: 'GET /orders', usualMs: 30, ratio: 4 } })
    for (let i = 0; i < 20; i++) windowOf(admission, time, 30, [['POST /orders', 400, 20], ['GET /orders', 200, 30]])
    expect(admission.state().limit).toBe(4)
  })

  it('lets more in while a queue stays inside half the SLO: a short wait costs less than a refusal', () => {
    const time = clock()
    const admission = createAdmission({ sloMs: 150, initial: 30 }, time.now)
    windowOf(admission, time, 30, [['GET /orders', 10, 40]])
    // three times its usual and 20 ms more: a queue, but the p95 is 30 ms against a 150 ms promise
    windowOf(admission, time, 30, [['GET /orders', 30, 40]])
    expect(admission.state()).toMatchObject({ limit: 36, worst: { ratio: 3 } })
  })

  it('grows by a tenth only when pressed against the limit, and holds between a queue and clear', () => {
    const time = clock()
    const admission = createAdmission({ sloMs: 150, initial: 20 }, time.now)
    // fast, but only 5 at once: the limit is not what holds anyone back
    windowOf(admission, time, 5, [['GET /orders', 20, 40]])
    expect(admission.state().limit).toBe(20)
    windowOf(admission, time, 20, [['GET /orders', 20, 40]])
    expect(admission.state().limit).toBe(22)
    // the median 1.8 times its usual and the p95 past half the SLO: not clear, not a queue either
    windowOf(admission, time, 22, [['GET /orders', 36, 36], ['GET /orders', 200, 4]])
    expect(admission.state().limit).toBe(22)
  })

  it('shrinks far past the SLO whatever the usual says', () => {
    const time = clock()
    const admission = createAdmission({ sloMs: 150, initial: 40 }, time.now)
    windowOf(admission, time, 30, [['GET /orders', 700, 40]])
    expect(admission.state().limit).toBe(30)
  })

  it('learns nothing from a long overload: the usual stays what it was while the front holds people back', () => {
    const time = clock()
    const admission = createAdmission({ sloMs: 150, initial: 10, min: 2 }, time.now)
    for (let k = 0; k < 5; k++) windowOf(admission, time, 5, [['GET /orders', 30, 40]])
    for (let k = 0; k < 60; k++) windowOf(admission, time, 10, [['GET /orders', 200, 40]])
    expect(admission.state()).toMatchObject({ limit: 2, worst: { usualMs: 30 } })
  })

  it('learns anew a route that became slower at a light load: refusing would not make it faster', () => {
    const time = clock()
    const admission = createAdmission({ sloMs: 150, initial: 64 }, time.now)
    windowOf(admission, time, 3, [['GET /orders', 30, 40]])
    for (let k = 0; k < 30; k++) windowOf(admission, time, 3, [['GET /orders', 300, 40]])
    expect(admission.state().worst).toMatchObject({ usualMs: 300, ratio: 1 })
    expect(admission.state().limit).toBeGreaterThan(3)
  })

  it('says nothing about a window with too few answers', () => {
    const time = clock()
    const admission = createAdmission({ sloMs: 150, initial: 64 }, time.now)
    admission.enter()
    time.tick(2_000)
    admission.leave(5_000)
    expect(admission.state()).toMatchObject({ limit: 64, lastP95Ms: null, worst: null })
  })
})
