import { describe, expect, it } from 'vitest'
import { POLLEN_TOP_KEYS, POLLEN_TRACES } from '@hive/contracts'
import { countRows, createPollenCounter, mergePollen, requestContext, signMarker, traceOf, verifyMarker } from './pollen.ts'

const marker = { app: 'letok', cell: 'orders', route: 'GET /orders/:id', key: 'cust-1', trace: 'a'.repeat(32), at: 1 }
const trace = 'b'.repeat(32)

describe('the door’s marker', () => {
  it('is read back only with the hive’s secret', () => {
    const signed = signMarker('secret', marker)
    expect(verifyMarker('secret', signed)).toEqual(marker)
    expect(verifyMarker('another', signed)).toBeNull()
  })

  it('says nothing once a field is changed, or with no signature', () => {
    const signed = signMarker('secret', marker)
    const [, mac] = signed.split('.')
    const forged = `${Buffer.from(JSON.stringify({ ...marker, key: 'admin' })).toString('base64url')}.${mac}`
    expect(verifyMarker('secret', forged)).toBeNull()
    expect(verifyMarker('secret', signed.split('.')[0])).toBeNull()
    expect(verifyMarker('secret', undefined)).toBeNull()
  })

  it('keeps a client’s valid trace id and makes one otherwise', () => {
    expect(traceOf(`00-${trace}-0123456789abcdef-01`)).toBe(trace)
    expect(traceOf('nonsense')).toMatch(/^[0-9a-f]{32}$/)
    expect(traceOf(`00-${'0'.repeat(32)}-0123456789abcdef-01`)).not.toBe('0'.repeat(32))
  })
})

describe('rows a request took', () => {
  it('are added to the request being answered, and to none outside one', () => {
    const context = { rows: 0 }
    requestContext.run(context, () => countRows(requestContext.getStore(), { rows: [1, 2, 3], rowCount: 3 }))
    countRows(requestContext.getStore(), { rows: [1] })
    countRows(context, { rows: [], rowCount: 2 })
    expect(context.rows).toBe(5)
  })
})

describe('a pollen summary', () => {
  const counter = (sloMs = 150) => {
    let clock = 0
    const pollen = createPollenCounter({ app: 'letok', cell: 'orders', source: 'door', from: 'front', sloMs, sampleEvery: 1_000_000, now: () => clock })
    return { pollen, tick: (ms: number) => void (clock += ms) }
  }

  it('counts by route and key, each answer in its class', () => {
    const { pollen, tick } = counter()
    for (const [status, extra] of [[200, {}], [200, { cached: true }], [404, {}], [500, {}], [403, {}], [503, { refused: true }]] as const) {
      pollen.record({ route: 'GET /orders/:id', key: 'cust-1', status, ms: 10, trace, ...extra })
    }
    pollen.record({ route: 'POST /orders', key: 'cust-1', status: 201, ms: 30, trace, rows: 2 })
    tick(5_000)
    const summary = pollen.take()!
    expect(summary.windowMs).toBe(5_000)
    const read = summary.lines.find((line) => line.route === 'GET /orders/:id')!
    expect(read).toMatchObject({ key: 'cust-1', requests: 6, cached: 1, notFound: 1, errors: 1, denied: 1, refused: 1, p95Ms: 10 })
    expect(summary.lines.find((line) => line.route === 'POST /orders')).toMatchObject({ requests: 1, rows: 2 })
    expect(pollen.take()).toBeNull()
  })

  it('names a route’s busiest keys and folds the rest into *', () => {
    const { pollen } = counter()
    for (let key = 0; key < POLLEN_TOP_KEYS + 10; key += 1) {
      for (let i = 0; i <= key; i += 1) pollen.record({ route: 'GET /orders/:id', key: `cust-${key}`, status: 200, ms: 5, trace })
    }
    const { lines } = pollen.take()!
    expect(lines).toHaveLength(POLLEN_TOP_KEYS + 1)
    expect(lines[0]!.key).toBe(`cust-${POLLEN_TOP_KEYS + 9}`)
    expect(lines.find((line) => line.key === '*')!.requests).toBe((10 * 11) / 2)
  })

  it('keeps errors, refusals, slow and suspicious requests as traces, errors first, and no more than it may', () => {
    const { pollen } = counter(100)
    for (let i = 0; i < POLLEN_TRACES; i += 1) pollen.record({ route: 'GET /orders/:id', key: 'k', status: 404, ms: 5, trace })
    pollen.record({ route: 'GET /orders/:id', key: 'k', status: 200, ms: 500, trace })
    pollen.record({ route: 'GET /orders/:id', key: 'k', status: 502, ms: 5, trace })
    pollen.record({ route: 'GET /orders', key: 'k', status: 404, ms: 5, trace })
    const { traces } = pollen.take()!
    expect(traces).toHaveLength(POLLEN_TRACES)
    expect(traces.map((entry) => entry.why).slice(0, 3)).toEqual(['error', 'slow', 'suspicious'])
  })

  it('counts requests that came without a valid marker', () => {
    const { pollen } = counter()
    pollen.unsigned()
    expect(pollen.take()).toMatchObject({ unsigned: 1, lines: [] })
  })

  it('merges the summaries of one window from several processes: counts add up, percentiles weigh by requests', () => {
    const part = (requests: number, ms: number, key: string) => {
      const pollen = createPollenCounter({ app: 'letok', cell: 'orders', source: 'door', from: 'entrance', sloMs: 150, sampleEvery: 1_000_000 })
      for (let i = 0; i < requests; i += 1) pollen.record({ route: 'GET /orders/:id', key, status: i === 0 ? 404 : 200, ms, trace })
      pollen.unsigned()
      return pollen.take()!
    }
    const merged = mergePollen([part(30, 10, 'thief'), part(10, 50, 'thief'), part(5, 5, 'cust-1')])!
    const thief = merged.lines.find((line) => line.key === 'thief')!
    expect(thief).toMatchObject({ requests: 40, notFound: 2, p50Ms: 20, p95Ms: 20, maxMs: 50 })
    expect(merged.lines.find((line) => line.key === 'cust-1')!.requests).toBe(5)
    expect(merged.unsigned).toBe(3)
    expect(mergePollen([])).toBeNull()
  })
})
