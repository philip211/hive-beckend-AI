import { describe, expect, it } from 'vitest'
import { Plan, planRisk, quotaChangeOf, type QuotaUsage } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { createQuotaMind, pressureOf } from './quotaMind.ts'

const settings = { maxChangePerPlan: 0.2, cooldownMs: 120_000 }
const checkPlan = compileCheck(Plan, 'plan')

/** A 5 s report: `demand` requests a second asked of a quota of `rpsApp`. */
const report = (demand: number, rpsApp = 100, at = 0): QuotaUsage => {
  const asked = Math.round(demand * 5)
  const admitted = Math.min(asked, rpsApp * 5)
  return { app: 'letok', windowMs: 5_000, admitted, refused: asked - admitted, rpsApp, ts: new Date(at).toISOString() }
}

const feed = (mind: ReturnType<typeof createQuotaMind>, reports: QuotaUsage[], speaking = true) =>
  reports.map((usage) => mind.usage(usage, settings, Date.parse(usage.ts), speaking)).filter((plan) => plan !== null)

describe('the quota mind', () => {
  it('reads pressure: refusals, or nearly the whole quota used', () => {
    expect(pressureOf(report(150)).pressed).toBe(true)
    expect(pressureOf(report(95)).pressed).toBe(true)
    expect(pressureOf(report(50)).pressed).toBe(false)
    expect(pressureOf(report(150)).refusedShare).toBeCloseTo(1 / 3, 2)
  })

  it('proposes one class B raise after three pressed reports, no more than the step allows, with an honest forecast', () => {
    const mind = createQuotaMind({ newId: () => 'quota-1' })
    expect(feed(mind, [report(200, 100, 0), report(200, 100, 5_000)])).toEqual([])
    const [plan] = feed(mind, [report(200, 100, 10_000)])
    expect(checkPlan(plan)).toBeNull()
    expect(planRisk(plan!)).toBe('B')
    expect(quotaChangeOf(plan!)).toEqual({ path: 'apps.letok.quotas.rpsApp', app: 'letok', field: 'rpsApp', from: 100, to: 120 })
    // demand 200 at a quota of 120: two fifths are still refused
    expect(plan!.expected[0]).toMatchObject({ metric: 'refused_share', from: 0.5, to: 0.4 })
    // the app is taken while its plan is open
    expect(feed(mind, [report(200, 100, 15_000), report(200, 100, 20_000), report(200, 100, 25_000)])).toEqual([])
  })

  it('waits the cooldown after a plan settles, and starts its count over', () => {
    let id = 0
    const mind = createQuotaMind({ newId: () => `quota-${++id}` })
    feed(mind, [0, 5_000, 10_000].map((at) => report(200, 100, at)))
    mind.settled('quota-1', 12_000)
    expect(feed(mind, [15_000, 20_000, 25_000].map((at) => report(200, 120, at)))).toEqual([])
    const [next] = feed(mind, [140_000, 145_000, 150_000].map((at) => report(200, 120, at)))
    expect(quotaChangeOf(next!)).toMatchObject({ from: 120, to: 144 })
  })

  it('a reserve queen keeps count but proposes nothing, and an old report proposes nothing', () => {
    const mind = createQuotaMind()
    expect(feed(mind, [0, 5_000, 10_000].map((at) => report(200, 100, at)), false)).toEqual([])
    expect(mind.usage(report(200, 100, 0), settings, 60_000, true)).toBeNull()
  })
})
