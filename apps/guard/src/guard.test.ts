import { describe, expect, it } from 'vitest'
import type { PollenLine, PollenSummary } from '@hive/contracts'
import { createGuard, IP_BLOCK_SECONDS, REPEAT_MS, WARM_WINDOWS } from './guard.ts'

const line = (fields: Partial<PollenLine> & Pick<PollenLine, 'route' | 'key'>): PollenLine => ({
  requests: 10,
  errors: 0,
  notFound: 0,
  denied: 0,
  refused: 0,
  shed: 0,
  cached: 0,
  rows: 0,
  p50Ms: 10,
  p95Ms: 20,
  maxMs: 30,
  ...fields,
})

const summary = (lines: PollenLine[], source: PollenSummary['source'] = 'door'): PollenSummary => ({
  app: 'letok',
  cell: 'orders',
  source,
  from: 'front',
  windowMs: 5_000,
  ts: new Date(0).toISOString(),
  lines,
  traces: [],
  unsigned: 0,
})

/** Twenty customers, ten requests each in five seconds: two a second. */
const crowd = (route = 'GET /orders/:id', extra: Partial<PollenLine> = {}) => Array.from({ length: 20 }, (_, i) => line({ route, key: `cust-${i}`, ...extra }))

describe('the guard', () => {
  it('blocks a key that walks ids that are not there, and says it once a minute', () => {
    let clock = 1_000_000
    const guard = createGuard({ act: true, now: () => clock })
    const walker = line({ route: 'GET /orders/:id', key: 'thief', requests: 80, notFound: 76 })
    const first = guard.read(summary([...crowd(), walker]))
    expect(first.anomalies).toHaveLength(1)
    expect(first.anomalies[0]).toMatchObject({ kind: 'enumeration', key: 'thief', severity: 'high' })
    expect(first.rules).toHaveLength(1)
    expect(first.rules[0]).toMatchObject({ action: 'block', key: 'thief', by: 'guard', cell: 'orders' })
    expect(Date.parse(first.rules[0]!.until) - clock).toBe(15 * 60_000)
    clock += 5_000
    expect(guard.read(summary([...crowd(), walker])).anomalies).toHaveLength(0)
    // under its rule the key is dealt with: no new anomaly, no second rule, until the rule ends
    clock += REPEAT_MS
    expect(guard.read(summary([...crowd(), walker]))).toEqual({ anomalies: [], rules: [] })
  })

  it('sets one rule for a key that both walks ids and floods, not two', () => {
    const guard = createGuard({ act: true, now: () => 1 })
    const { anomalies, rules } = guard.read(summary([...crowd(), line({ route: 'GET /orders/:id', key: 'thief', requests: 500, notFound: 498 })]))
    expect(anomalies.map((anomaly) => anomaly.kind)).toEqual(['enumeration'])
    expect(rules.map((rule) => rule.action)).toEqual(['block'])
  })

  it('limits a key far above the usual one to a few times the usual rate', () => {
    const guard = createGuard({ act: true, now: () => 1 })
    const { anomalies, rules } = guard.read(summary([...crowd(), line({ route: 'GET /orders/:id', key: 'bot', requests: 500 })]))
    expect(anomalies[0]).toMatchObject({ kind: 'flood', key: 'bot', observed: 100, usual: 2 })
    expect(rules[0]).toMatchObject({ action: 'limit', key: 'bot', perSecond: 6 })
  })

  it('leaves an even crowd alone, however busy, and one caller with no one to compare with', () => {
    const guard = createGuard({ act: true, now: () => 1 })
    expect(guard.read(summary(crowd('GET /orders/:id', { requests: 400 })))).toEqual({ anomalies: [], rules: [] })
    expect(guard.read(summary([line({ route: 'GET /orders/:id', key: 'ip:127.0.0.1', requests: 5_000 })]))).toEqual({ anomalies: [], rules: [] })
  })

  it('treats an address as many people: no limit for a flood, a block only on strong evidence and briefly', () => {
    const guard = createGuard({ act: true, now: () => 1 })
    // an office behind one NAT, busy: said, never limited
    const office = guard.read(summary([...crowd(), line({ route: 'GET /orders/:id', key: 'ip:203.0.113.7', requests: 500 })]))
    expect(office.anomalies[0]).toMatchObject({ kind: 'flood', key: 'ip:203.0.113.7' })
    expect(office.rules).toEqual([])
    // a few misses from an address: weak, not acted on
    const weak = guard.read(summary([...crowd(), line({ route: 'GET /orders/:id', key: 'ip:198.51.100.1', requests: 80, notFound: 60 })]))
    expect(weak.anomalies[0]).toMatchObject({ kind: 'enumeration', key: 'ip:198.51.100.1' })
    expect(weak.rules).toEqual([])
    // an address doing nothing but walking ids: blocked, for minutes, not a quarter of an hour
    const strong = guard.read(summary([...crowd(), line({ route: 'GET /orders/:id', key: 'ip:198.51.100.2', requests: 300, notFound: 296 })]))
    expect(strong.rules[0]).toMatchObject({ action: 'block', key: 'ip:198.51.100.2' })
    expect(Date.parse(strong.rules[0]!.until) - 1).toBe(IP_BLOCK_SECONDS * 1000)
  })

  it('only observes when it may not act', () => {
    const guard = createGuard({ act: false, now: () => 1 })
    const { anomalies, rules } = guard.read(summary([...crowd(), line({ route: 'GET /orders/:id', key: 'thief', requests: 80, notFound: 76 })]))
    expect(anomalies).toHaveLength(1)
    expect(anomalies[0]!.rule).toBeUndefined()
    expect(rules).toEqual([])
  })

  it('learns a route’s usual first, then sees errors and slowness against it, with no rule', () => {
    let clock = 1
    const guard = createGuard({ act: true, now: () => clock })
    for (let i = 0; i < WARM_WINDOWS; i += 1) {
      expect(guard.read(summary(crowd('POST /orders', { errors: 0 }))).anomalies).toEqual([])
      clock += 5_000
    }
    const { anomalies, rules } = guard.read(summary(crowd('POST /orders', { errors: 2, p95Ms: 90 })))
    expect(anomalies.map((anomaly) => anomaly.kind).sort()).toEqual(['error-spike', 'slowdown'])
    expect(rules).toEqual([])
  })

  it('notes a key that takes far more rows a request than the route gives', () => {
    let clock = 1
    const guard = createGuard({ act: true, now: () => clock })
    for (let i = 0; i < WARM_WINDOWS; i += 1) {
      guard.read(summary(crowd('GET /orders')))
      guard.read(summary(crowd('GET /orders', { rows: 10 }), 'instance'))
      clock += 5_000
    }
    const { anomalies } = guard.read(summary([...crowd('GET /orders', { rows: 10 }), line({ route: 'GET /orders', key: 'scraper', requests: 10, rows: 5_000 })], 'instance'))
    expect(anomalies[0]).toMatchObject({ kind: 'heavy-read', key: 'scraper', observed: 500, usual: 1 })
  })
})
