import { describe, expect, it } from 'vitest'
import { appTopic, cellSource, deadLetterTopic, newUuidV7, parseAppTopic, parseCellSource, signalTopic } from './bus.ts'
import { OrderCreated } from './events/orders.ts'
import { Tremble } from './signals.ts'
import { CellVitalsReported, PlanProposed } from './system.ts'
import { traceIdOf } from './trace.ts'
import { compileCheck } from './validate.ts'

const order = { orderId: 'o-1', customerId: 'c-1', totalMinor: 129900, currency: 'RUB', items: [{ sku: 'honey', quantity: 1, priceMinor: 129900 }] }
const orders = cellSource('letok', 'orders', '7f3a')

describe('topics', () => {
  it('names business events app.<app>.<cell>.<event>.v<N>, both ways', () => {
    const topic = appTopic({ app: 'mafia', cell: 'rooms', event: 'player_joined', version: 1 })
    expect(topic).toBe('app.mafia.rooms.player_joined.v1')
    expect(parseAppTopic(topic)).toEqual({ app: 'mafia', cell: 'rooms', event: 'player_joined', version: 1 })
    expect(deadLetterTopic(topic)).toBe('dlq.app.mafia.rooms.player_joined.v1')
    expect(parseAppTopic('hive.sig.tremble.mafia.rooms')).toBeNull()
  })

  it('names signals hive.sig.<signal>.<app>.<cell>', () => {
    expect(signalTopic('tremble', 'mafia', 'rooms')).toBe('hive.sig.tremble.mafia.rooms')
  })

  it('refuses tokens a NATS topic would misread', () => {
    expect(() => appTopic({ app: 'letok', cell: 'orders.*', event: 'created', version: 1 })).toThrow(/cell/)
    expect(() => appTopic({ app: 'Letok', cell: 'orders', event: 'created', version: 1 })).toThrow(/app/)
    expect(() => appTopic({ app: 'letok', cell: 'orders', event: 'created', version: 0 })).toThrow(/version/)
  })

  it('gives each cell instance an identity of the form cell://<app>/<cell>/<instance>', () => {
    expect(orders).toBe('cell://letok/orders/7f3a')
    expect(parseCellSource(orders)).toEqual({ app: 'letok', cell: 'orders', instance: '7f3a' })
    expect(parseCellSource('https://evil.example')).toBeNull()
  })
})

describe('UUIDv7', () => {
  it('is a version 7 UUID that sorts by creation time', () => {
    const early = newUuidV7(1_700_000_000_000)
    const late = newUuidV7(1_700_000_000_001)
    expect(early).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(early < late).toBe(true)
  })
})

describe('business events', () => {
  const check = compileCheck(OrderCreated.schema, 'event')

  it('wraps data in a CloudEvents envelope that matches its own schema', () => {
    const event = OrderCreated.create(order, { source: orders, subject: 'order:o-1', now: Date.UTC(2026, 11, 8) })
    expect(event).toMatchObject({ specversion: '1.0', type: 'letok.orders.created.v1', schemaref: 'letok.orders.created@1', app: 'letok', source: orders, subject: 'order:o-1', time: '2026-12-08T00:00:00.000Z' })
    expect(OrderCreated.topicOf(event)).toBe('app.letok.orders.created.v1')
    expect(check(event)).toBeNull()
  })

  it('continues the trace of the event it reacts to', () => {
    const cause = OrderCreated.create(order, { source: orders })
    const reaction = OrderCreated.create(order, { source: orders, causedBy: cause })
    expect(traceIdOf(reaction.traceparent)).toBe(traceIdOf(cause.traceparent))
    expect(reaction.traceparent).not.toBe(cause.traceparent)
  })

  it('lets only the cell named in the event publish it', () => {
    expect(() => OrderCreated.create(order, { source: cellSource('letok', 'receipts', 'a1') })).toThrow(/may not publish/)
  })

  it('rejects data, type or signal attributes the contract does not describe', () => {
    const event = OrderCreated.create(order, { source: orders })
    expect(check({ ...event, data: { ...order, totalMinor: 12.5 } })).toMatch(/totalMinor/)
    expect(check({ ...event, data: { ...order, coupon: 'FREE' } })).toMatch(/additional properties: coupon/)
    expect(check({ ...event, type: 'letok.orders.created.v2' })).toMatch(/type/)
    expect(check({ ...event, ttlms: 1000 })).toMatch(/additional properties: ttlms/)
  })
})

describe('signals and control events', () => {
  it('gives a signal its lifetime and strength and routes it by its source', () => {
    const signal = Tremble.create({ handoffWaitMs: 840, limitMs: 250 }, { source: orders, intensity: 0.7 })
    expect(signal).toMatchObject({ type: 'hive.sig.tremble', ttlms: 30_000, intensity: 0.7 })
    expect(Tremble.topicOf(signal)).toBe('hive.sig.tremble.letok.orders')
    expect(compileCheck(Tremble.schema)(signal)).toBeNull()
    expect(() => Tremble.create({ handoffWaitMs: 1, limitMs: 1 }, { source: orders, intensity: 2 })).toThrow(/intensity/)
  })

  it('routes vitals by cell id and checks a plan inside its event', () => {
    const vitals = {
      cellId: 'letok.orders.v1',
      instance: '7f3a',
      state: 'active' as const,
      ts: '2026-12-08T10:00:00.000Z',
      load: { inFlight: 3, capacity: 100 },
      queueDepth: 0,
      handoffWaitMs: 12,
      latencyMs: { p50: 4, p95: 18, p99: 40 },
      errorRate: 0,
      eventLoopLagMs: 11,
      memoryMb: 80,
      deniedActions: 0,
    }
    const event = CellVitalsReported.create(vitals, { source: orders })
    expect(CellVitalsReported.topicOf(event)).toBe('hive.sys.cell.vitals.letok.orders.v1')
    expect(compileCheck(CellVitalsReported.schema)(event)).toBeNull()
    const proposed = PlanProposed.create({ plan: { id: 'p1' } as never }, { source: cellSource('_system', 'queen', 'q1') })
    expect(compileCheck(PlanProposed.schema)(proposed)).toMatch(/plan/)
  })
})
