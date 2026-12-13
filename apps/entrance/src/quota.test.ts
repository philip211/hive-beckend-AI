import { describe, expect, it } from 'vitest'
import { createQuota, dealShares } from './quota.ts'

describe('the single quota', () => {
  it('lets a second of burst through, then refuses until the bucket refills, and never banks more than a second', () => {
    let clock = 0
    const quota = createQuota(() => clock)
    expect(Array.from({ length: 15 }, () => quota.take('letok', 10)).filter(Boolean)).toHaveLength(10)
    clock = 50
    expect(quota.take('letok', 10)).toBe(false)
    clock = 100
    expect(quota.take('letok', 10)).toBe(true)
    clock = 60_000
    expect(Array.from({ length: 30 }, () => quota.take('letok', 10)).filter(Boolean)).toHaveLength(10)
  })

  it('takes a lower rate at once: the bucket never holds more than the new second', () => {
    const quota = createQuota(() => 0)
    quota.take('letok', 100)
    expect(Array.from({ length: 20 }, () => quota.take('letok', 5)).filter(Boolean)).toHaveLength(5)
  })

  it('reports each app’s window, quiet ones too, with what its cells shed, and starts the counts again', () => {
    let clock = 1_000
    const quota = createQuota(() => clock)
    for (let k = 0; k < 4; k += 1) quota.take('letok', 3)
    quota.shed('letok.orders', 2)
    quota.shed('letok.orders', 1)
    clock = 6_000
    const [letok, mafia] = quota.report({ letok: 3, mafia: 50 })
    expect(letok).toMatchObject({ app: 'letok', windowMs: 5_000, admitted: 3, refused: 1, shed: 3, shedBy: { 'letok.orders': 3 }, rpsApp: 3 })
    expect(mafia).toMatchObject({ app: 'mafia', admitted: 0, refused: 0, shed: 0, rpsApp: 50 })
    expect(mafia).not.toHaveProperty('shedBy')
    clock = 11_000
    expect(quota.report({ letok: 3 })[0]).toMatchObject({ windowMs: 5_000, admitted: 0, refused: 0, shed: 0 })
  })
})

describe('the quota in several processes', () => {
  it('keeps the part it is dealt, and tells its demand once', async () => {
    let clock = 0
    const quota = createQuota(() => clock, 1 / 3)
    // a third of 9/s, holding two thirds of a second's burst
    expect(Array.from({ length: 10 }, () => quota.take('letok', 9)).filter(Boolean)).toHaveLength(6)
    expect(quota.demand()).toEqual({ letok: 10 })
    expect(quota.demand()).toEqual({})
    quota.setShares({ letok: 2 / 3 })
    clock = 1_000
    // a second at two thirds of 9/s refills 6
    expect(Array.from({ length: 10 }, () => quota.take('letok', 9)).filter(Boolean)).toHaveLength(6)
  })

  it('deals the parts by demand, adding up to the whole quota, with a floor for a quiet process', async () => {
    const shares = dealShares(new Map<number, Record<string, number>>([[1, { letok: 600 }], [2, { letok: 200 }], [3, {}]]), [1, 2, 3])
    const parts = [1, 2, 3].map((slot) => shares.get(slot)!.letok!)
    expect(parts.reduce((sum, part) => sum + part, 0)).toBeCloseTo(1)
    expect(parts[0]).toBeGreaterThan(parts[1]!)
    expect(parts[2]).toBeCloseTo(1 / 12)
  })
})
