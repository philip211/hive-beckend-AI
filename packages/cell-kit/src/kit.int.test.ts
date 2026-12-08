import { cellSource, deadLetterTopic, OrderCreated, Tremble, type HiveEvent } from '@hive/contracts'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'
import type { NatsConnection } from '@nats-io/transport-node'
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql'
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { APP_STREAM, connectBus, consume, DEAD_LETTER_STREAM, ensureStreams, listenSignals, publishSignal, publishTo } from './bus.ts'
import { createPool, migrate, withTransaction, type Pool } from './db.ts'
import { handleOnce } from './inbox.ts'
import { KIT_MIGRATIONS } from './index.ts'
import { manifest as receipts } from './fixtures.ts'
import { cellPrincipal, databaseName, postgresSetup } from './permissions.ts'
import { createLog } from './log.ts'
import { enqueue, relayBatch } from './outbox.ts'

/**
 * Integration tests on a real Postgres and a real NATS with JetStream, started by Testcontainers.
 * Needs a running Docker: npm run test:integration.
 */

const order = { orderId: 'o-1', customerId: 'c-1', totalMinor: 129900, currency: 'RUB', items: [{ sku: 'honey', quantity: 1, priceMinor: 129900 }] }
const orders = cellSource('letok', 'orders', 'it01')
const log = createLog({ test: 'cell-kit' }, { write: () => undefined })

let postgres: StartedPostgreSqlContainer
let nats: StartedTestContainer
let pool: Pool
let nc: NatsConnection

const waitFor = async (condition: () => Promise<boolean>, timeoutMs = 10_000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error('condition not met in time')
}

const relay = () => relayBatch(pool, async (topic, event) => void (await publishTo(nc, topic, event)))

beforeAll(async () => {
  ;[postgres, nats] = await Promise.all([
    new PostgreSqlContainer('postgres:17-alpine').start(),
    new GenericContainer('nats:2.15-alpine').withCommand(['-js']).withExposedPorts(4222).withWaitStrategy(Wait.forLogMessage(/Server is ready/)).start(),
  ])
  pool = createPool(postgres.getConnectionUri())
  await migrate(pool, [...KIT_MIGRATIONS, { id: 'test_0001_receipts', sql: 'CREATE TABLE receipts (order_id text PRIMARY KEY, total_minor bigint NOT NULL)' }])
  nc = await connectBus({ servers: `${nats.getHost()}:${nats.getMappedPort(4222)}`, name: 'cell-kit-test' })
  await ensureStreams(nc)
}, 120_000)

afterAll(async () => {
  await nc?.drain()
  await pool?.end()
  await Promise.all([postgres?.stop(), nats?.stop()])
})

describe('outbox', () => {
  it('keeps an event only if its transaction commits', async () => {
    const rolledBack = OrderCreated.create(order, { source: orders })
    await expect(
      withTransaction(pool, async (client) => {
        await enqueue(client, OrderCreated, rolledBack)
        throw new Error('order rejected')
      }),
    ).rejects.toThrow('order rejected')
    const committed = OrderCreated.create(order, { source: orders })
    await withTransaction(pool, (client) => enqueue(client, OrderCreated, committed))
    const { rows } = await pool.query('SELECT event_id, topic FROM outbox')
    expect(rows).toEqual([{ event_id: committed.id, topic: 'app.letok.orders.created.v1' }])
  })

  it('publishes each event once, and the bus drops a replay of the same id', async () => {
    expect((await relay()).sent).toBe(1)
    expect((await relay()).sent).toBe(0)

    // the relay died after publishing but before marking the row: the event goes out again
    await pool.query('UPDATE outbox SET published_at = NULL')
    const replays: boolean[] = []
    await relayBatch(pool, async (topic, event) => void replays.push((await publishTo(nc, topic, event)).duplicate))
    expect(replays).toEqual([true])
    expect((await (await jetstreamManager(nc)).streams.info(APP_STREAM)).state.messages).toBe(1)
  })
})

describe('consumer', () => {
  it('processes an event once through redelivery, and sends a malformed one to dead letters', async () => {
    let attempts = 0
    const consumer = await consume({
      nc,
      manifest: receipts,
      definition: OrderCreated,
      log,
      maxDeliver: 3,
      backoffMs: [100],
      handle: async (event) => {
        attempts += 1
        await handleOnce(pool, 'receipts', event.id, async (client) => {
          await client.query('INSERT INTO receipts (order_id, total_minor) VALUES ($1, $2)', [event.data.orderId, event.data.totalMinor])
          // the first attempt crashes after writing: its transaction rolls back with the processed record
          if (attempts === 1) throw new Error('crashed mid-handler')
        })
      },
    })
    try {
      await waitFor(async () => (await pool.query('SELECT 1 FROM receipts')).rowCount === 1)
      expect(attempts).toBe(2)

      const event = OrderCreated.create({ ...order, orderId: 'o-2' }, { source: orders })
      expect(await handleOnce(pool, 'receipts', event.id, async () => undefined)).toBe('processed')
      expect(await handleOnce(pool, 'receipts', event.id, async () => undefined)).toBe('duplicate')

      // data the contract does not describe is never retried
      const malformed = { ...OrderCreated.create(order, { source: orders }), data: { ...order, totalMinor: 12.5 } }
      await jetstream(nc).publish(OrderCreated.topic, JSON.stringify(malformed))
      const jsm = await jetstreamManager(nc)
      await waitFor(async () => (await jsm.streams.info(DEAD_LETTER_STREAM)).state.messages === 1)
      const dead = await jsm.streams.getMessage(DEAD_LETTER_STREAM, { last_by_subj: deadLetterTopic(OrderCreated.topic) })
      expect(dead?.header.get('Hive-Dead-Reason')).toMatch(/invalid: .*totalMinor/)
    } finally {
      await consumer.stop()
    }
  })
})

describe('signals', () => {
  it('reach listeners now and are not stored anywhere', async () => {
    const heard: HiveEvent[] = []
    const listener = listenSignals(nc, Tremble, (signal) => heard.push(signal), log)
    await nc.flush()
    publishSignal(nc, Tremble, Tremble.create({ handoffWaitMs: 840, limitMs: 250 }, { source: orders, intensity: 0.8 }))
    await waitFor(async () => heard.length === 1)
    expect(heard[0]).toMatchObject({ type: 'hive.sig.tremble', intensity: 0.8 })
    listener.stop()
    const jsm = await jetstreamManager(nc)
    const streams = await Promise.all((await jsm.streams.names().next()).map((name) => jsm.streams.info(name)))
    expect(streams.every((stream) => !stream.config.subjects.some((subject) => subject.startsWith('hive.sig')))).toBe(true)
  })
})

describe('postgres layout (ADR-0004)', () => {
  const ordersCell = { ...receipts, id: 'letok.orders.v1', data: { tables: [{ name: 'orders', access: 'rw' as const }], personalData: false } }
  const otherApp = { ...receipts, id: 'mafia.rooms.v1', app: 'mafia' }
  const password = (cell: typeof receipts) => `${cellPrincipal(cell)}-it`
  const uri = (user: string, pass: string, database: string) =>
    `postgres://${encodeURIComponent(user)}:${encodeURIComponent(pass)}@${postgres.getHost()}:${postgres.getPort()}/${database}`
  const asCell = (cell: typeof receipts) => createPool(uri(cellPrincipal(cell), password(cell), databaseName(cell)), { max: 1 })

  beforeAll(async () => {
    const { cluster, databases } = postgresSetup([ordersCell, receipts, otherApp], password)
    for (const statement of cluster) await pool.query(statement)
    for (const [database, statements] of Object.entries(databases)) {
      const admin = createPool(uri(postgres.getUsername(), postgres.getPassword(), database), { max: 1 })
      for (const statement of statements) await admin.query(statement)
      await admin.end()
    }
  })

  it('puts a cell\'s tables in its own schema and keeps it out of its neighbour\'s', async () => {
    const ordersPool = asCell(ordersCell)
    const receiptsPool = asCell(receipts)
    try {
      await migrate(ordersPool, [...KIT_MIGRATIONS, { id: 'orders_0001', sql: 'CREATE TABLE orders (id text PRIMARY KEY)' }])
      await migrate(receiptsPool, [...KIT_MIGRATIONS, { id: 'receipts_0001', sql: 'CREATE TABLE receipts (order_id text PRIMARY KEY)' }])
      const { rows } = await receiptsPool.query<{ schema: string }>("SELECT table_schema AS schema FROM information_schema.tables WHERE table_name = 'outbox'")
      expect(rows).toEqual([{ schema: 'receipts' }])
      await expect(receiptsPool.query('SELECT * FROM orders.orders')).rejects.toThrow(/permission denied for schema orders/)
      await expect(receiptsPool.query('CREATE TABLE public.sneaky (id int)')).rejects.toThrow(/permission denied for schema public/)
    } finally {
      await Promise.all([ordersPool.end(), receiptsPool.end()])
    }
  })

  it('lets only the app\'s own cells connect to its database', async () => {
    const intruder = createPool(uri(cellPrincipal(otherApp), password(otherApp), 'letok'), { max: 1 })
    await expect(intruder.query('SELECT 1')).rejects.toThrow(/permission denied for database "?letok"?/)
    await intruder.end()
  })
})
