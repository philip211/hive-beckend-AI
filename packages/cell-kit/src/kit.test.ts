import { EventEmitter } from 'node:events'
import { compileCheck } from '@hive/contracts/validate'
import { CellVitals, vitalsLoad } from '@hive/contracts'
import { describe, expect, it } from 'vitest'
import { decide } from './bus.ts'
import { createCell } from './cell.ts'
import { createPool } from './db.ts'
import { createLog } from './log.ts'
import { createMetrics } from './metrics.ts'
import { cellPrincipal, durableName, natsPermissions, natsUserBlock, postgresGrants, postgresSetup } from './permissions.ts'
import { manifest } from './fixtures.ts'
import { createVitals } from './vitals.ts'


const quiet = createLog({}, { write: () => undefined })
const checkVitals = compileCheck(CellVitals, 'vitals')

describe('decide', () => {
  const base = { maxDeliver: 4, backoffMs: [1_000, 5_000, 30_000] }

  it('acks a handled event and sends a malformed one to dead letters at once', () => {
    expect(decide({ ...base, outcome: { ok: true }, deliveryCount: 1 })).toEqual({ action: 'ack' })
    expect(decide({ ...base, outcome: { ok: false, invalid: true, reason: 'data.totalMinor must be integer' }, deliveryCount: 1 })).toMatchObject({ action: 'dead' })
  })

  it('retries a failed handler with growing pauses, then gives up into dead letters', () => {
    const failed = { ok: false as const, invalid: false, reason: 'db timeout' }
    expect(decide({ ...base, outcome: failed, deliveryCount: 1 })).toEqual({ action: 'retry', delayMs: 1_000 })
    expect(decide({ ...base, outcome: failed, deliveryCount: 3 })).toEqual({ action: 'retry', delayMs: 30_000 })
    expect(decide({ ...base, outcome: failed, deliveryCount: 4 })).toEqual({ action: 'dead', reason: 'failed 4 times: db timeout' })
  })
})

describe('the database pool', () => {
  it('hears a connection the pooler drops, so it fails a query instead of ending the process', async () => {
    const pool = createPool('postgres://nobody@127.0.0.1:1/none')
    expect(() => pool.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow()
    const client = new EventEmitter()
    pool.emit('connect', client)
    expect(() => client.emit('error', new Error('query_wait_timeout'))).not.toThrow()
    await pool.end()
  })
})

describe('vitals', () => {
  it('reports load, latency percentiles and errors of the window, then starts a new one', async () => {
    const vitals = createVitals({ cellId: 'letok.receipts.v1', instance: '7f3a', capacity: 10, now: Date.UTC(2026, 11, 8) - 5_000 })
    for (let index = 1; index <= 100; index += 1) vitals.record(index, index % 10 !== 0)
    vitals.set({ queueDepth: 4, handoffWaitMs: 120 })
    const finish = vitals.begin()
    const report = vitals.report({ state: 'active', eventLoopLagMs: 12.34, now: Date.UTC(2026, 11, 8) })
    expect(checkVitals(report)).toBeNull()
    expect(report).toMatchObject({ load: { inFlight: 1, capacity: 10 }, queueDepth: 4, handoffWaitMs: 120, errorRate: 0.1, eventLoopLagMs: 12.3, deniedActions: 0 })
    expect(report.latencyMs).toEqual({ p50: 51, p95: 96, p99: 100 })
    // the window: 100 operations in 5 s that took 5050 ms together
    expect(report).toMatchObject({ windowMs: 5_000, operations: 100, busyMs: 5_050 })
    finish(true)
    vitals.denied()
    const next = vitals.report({ state: 'active', eventLoopLagMs: 0 })
    expect(next).toMatchObject({ load: { inFlight: 0 }, errorRate: 0, deniedActions: 1, operations: 1 })
    expect(next.latencyMs.p99).toBeGreaterThanOrEqual(0)
    // a cell that never read the bus says nothing about consumers
    expect(next).not.toHaveProperty('backlog')
  })

  it('counts a bus consumer against one event at a time, with the backlog waiting for it', async () => {
    const vitals = createVitals({ cellId: 'letok.receipts.v1', instance: '7f3a', capacity: 100, now: 0 })
    vitals.backlog('orders-created', 4_000)
    const done = vitals.consumed()
    await new Promise((resolve) => setTimeout(resolve, 30))
    done(true)
    const report = vitals.report({ state: 'active', eventLoopLagMs: 0, now: 1_000 })
    expect(checkVitals(report)).toBeNull()
    expect(report.backlog).toBe(4_000)
    expect(report.consumerBusyMs).toBeGreaterThanOrEqual(25)
    // the consumer's share of the window is the load: against the cell's capacity of 100 the same
    // busy time would read a hundred times lighter, whatever the timer took on this machine
    const consumerShare = Math.min(1, report.consumerBusyMs! / report.windowMs!)
    expect(vitalsLoad(report)).toBeCloseTo(consumerShare, 6)
    expect(report.busyMs! / (report.windowMs! * 100)).toBeCloseTo(consumerShare / 100, 6)
  })
})

describe('rights from the manifest', () => {
  it('lets a cell publish only its own topics, signals, registration and vitals', () => {
    const { publish, subscribe } = natsPermissions(manifest)
    const durable = durableName(manifest, 'app.letok.orders.created.v1')
    expect(durable).toBe('letok-receipts--app-letok-orders-created-v1')
    expect(publish.allow).toEqual(
      expect.arrayContaining([
        'app.letok.receipts.issued.v1',
        'hive.sig.*.letok.receipts',
        'hive.sys.cell.register',
        'hive.sys.cell.vitals.letok.receipts.v1',
        `$JS.API.CONSUMER.MSG.NEXT.HIVE_APP.${durable}`,
        `$JS.ACK.HIVE_APP.${durable}.>`,
        'dlq.app.letok.orders.created.v1',
      ]),
    )
    expect(publish.allow.some((topic) => topic.startsWith('app.letok.orders'))).toBe(false)
    expect(publish.allow.some((topic) => topic.includes('-*'))).toBe(false)
    expect(subscribe.allow).toContain('_INBOX.>')
    expect(natsUserBlock(manifest, 'secret')).toContain('user: "letok-receipts"')
  })

  it('grants the Postgres role only its schema, the declared tables, the outbox and processed events', () => {
    expect(postgresGrants(manifest)).toEqual([
      'GRANT USAGE ON SCHEMA "receipts" TO "letok-receipts";',
      'REVOKE ALL ON ALL TABLES IN SCHEMA "receipts" FROM "letok-receipts";',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON "receipts"."receipts" TO "letok-receipts";',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON "receipts"."outbox" TO "letok-receipts";',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON "receipts"."processed_events" TO "letok-receipts";',
      'ALTER ROLE "letok-receipts" IN DATABASE "letok" SET search_path = "receipts";',
    ])
  })

  it('lays out one database per app and one schema per cell', () => {
    const orders = { ...manifest, id: 'letok.orders.v1' }
    const other = { ...manifest, id: 'mafia.rooms.v1', app: 'mafia' }
    const { cluster, databases } = postgresSetup([orders, manifest, other], (cell) => `${cellPrincipal(cell)}-dev`)
    expect(cluster).toEqual([
      `CREATE ROLE "letok-orders" LOGIN PASSWORD 'letok-orders-dev';`,
      `CREATE ROLE "letok-receipts" LOGIN PASSWORD 'letok-receipts-dev';`,
      `CREATE ROLE "mafia-rooms" LOGIN PASSWORD 'mafia-rooms-dev';`,
      'CREATE DATABASE "letok";',
      'REVOKE ALL ON DATABASE "letok" FROM PUBLIC;',
      'GRANT CONNECT ON DATABASE "letok" TO "letok-orders", "letok-receipts";',
      'CREATE DATABASE "mafia";',
      'REVOKE ALL ON DATABASE "mafia" FROM PUBLIC;',
      'GRANT CONNECT ON DATABASE "mafia" TO "mafia-rooms";',
    ])
    expect(databases.letok).toEqual([
      'REVOKE ALL ON SCHEMA public FROM PUBLIC;',
      'CREATE SCHEMA "orders" AUTHORIZATION "letok-orders";',
      'ALTER ROLE "letok-orders" IN DATABASE "letok" SET search_path = "orders";',
      'CREATE SCHEMA "receipts" AUTHORIZATION "letok-receipts";',
      'ALTER ROLE "letok-receipts" IN DATABASE "letok" SET search_path = "receipts";',
    ])
    expect(Object.keys(databases)).toEqual(['letok', 'mafia'])
  })
})

describe('metrics and logs', () => {
  it('renders counters with labels and the event loop lag', () => {
    const metrics = createMetrics({ cell: 'letok.receipts.v1' })
    metrics.counter('receipts_issued_total', 'Receipts').inc({ outcome: 'processed' }, 2)
    const text = metrics.render()
    metrics.stop()
    expect(text).toContain('receipts_issued_total{cell="letok.receipts.v1",outcome="processed"} 2')
    expect(text).toContain('# TYPE event_loop_lag_p99_seconds gauge')
  })

  it('writes one JSON object per line with the base fields', () => {
    const lines: string[] = []
    const log = createLog({ cell: 'letok.receipts.v1' }, { write: (line) => lines.push(line), level: 'info' }).child({ eventId: 'abc' })
    log.debug('hidden')
    log.info('receipt issued', { orderId: 'o-1' })
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0])).toMatchObject({ level: 'info', message: 'receipt issued', cell: 'letok.receipts.v1', eventId: 'abc', orderId: 'o-1' })
  })
})

describe('createCell', () => {
  const make = () => createCell({ manifest, port: 0, host: '127.0.0.1', instance: '7f3a', drainMs: 0, vitalsEveryMs: 60_000, log: quiet, exit: () => undefined })

  it('refuses a manifest that breaks the schema or the rules', () => {
    expect(() => createCell({ manifest: { ...manifest, apiVersion: 'hive/v2' as 'hive/v1' }, log: quiet })).toThrow(/manifest.apiVersion/)
    expect(() => createCell({ manifest: { ...manifest, emits: [{ subject: 'app.letok.orders.created.v1', schema: 'x@1' }] }, log: quiet })).toThrow(/publishes only/)
  })

  it('names its instance and serves liveness, readiness, metrics and the manifest', async () => {
    const cell = make()
    expect(cell.source).toBe('cell://letok/receipts/7f3a')
    let databaseUp = false
    cell.check('database', async () => {
      if (!databaseUp) throw new Error('connection refused')
    })
    const { port } = await cell.start()
    const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`)
    try {
      expect(cell.state()).toBe('warming')
      expect((await get('/health/live')).status).toBe(200)
      const unready = await get('/health/ready')
      expect(unready.status).toBe(503)
      expect(await unready.json()).toMatchObject({ ready: false, checks: { database: 'connection refused' } })
      databaseUp = true
      expect((await get('/health/ready')).status).toBe(200)
      expect(await (await get('/manifest')).json()).toEqual(manifest)
      expect(await (await get('/metrics')).text()).toContain('event_loop_lag_p99_seconds')
      expect((await get('/nowhere')).status).toBe(404)
    } finally {
      await cell.stop()
    }
    expect(cell.state()).toBe('stopped')
  })

  it('drains: runs cleanups in reverse order on shutdown, past one that fails', async () => {
    const cell = make()
    const order: string[] = []
    cell.onShutdown('database', async () => void order.push('database'))
    cell.onShutdown('bus', async () => {
      order.push('bus')
      throw new Error('drain failed')
    })
    cell.onShutdown('consumers', async () => void order.push(`consumers while ${cell.state()}`))
    await cell.start()
    await cell.stop()
    expect(order).toEqual(['consumers while draining', 'bus', 'database'])
  })

  it('answers its supervisor’s paths only to the token it was started with, and drains when asked', async () => {
    process.env.HIVE_SUPERVISOR_TOKEN = 'token-of-7f3a'
    const cell = make()
    delete process.env.HIVE_SUPERVISOR_TOKEN
    const { port } = await cell.start()
    const post = (path: string, token?: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: token ? { 'x-hive-supervisor': token } : {} })
    try {
      expect((await post('/_hive/supervise')).status).toBe(404)
      expect((await post('/_hive/supervise', 'token-of-7f3b')).status).toBe(404)
      expect((await fetch(`http://127.0.0.1:${port}/_hive/supervise`, { headers: { 'x-hive-supervisor': 'token-of-7f3a' } })).status).toBe(404)
      const adopted = await post('/_hive/supervise', 'token-of-7f3a')
      expect(adopted.status).toBe(200)
      expect(await adopted.json()).toMatchObject({ instance: '7f3a', pid: process.pid, cell: manifest.id })
      expect((await post('/_hive/shutdown', 'token-of-7f3a')).status).toBe(202)
      while (cell.state() !== 'stopped') await new Promise((resolve) => setTimeout(resolve, 10))
    } finally {
      await cell.stop()
    }
  })

  it('without a token has no supervisor paths at all', async () => {
    const cell = make()
    const { port } = await cell.start()
    try {
      expect((await fetch(`http://127.0.0.1:${port}/_hive/shutdown`, { method: 'POST', headers: { 'x-hive-supervisor': '' } })).status).toBe(404)
      expect(cell.state()).not.toBe('draining')
    } finally {
      await cell.stop()
    }
  })
})
