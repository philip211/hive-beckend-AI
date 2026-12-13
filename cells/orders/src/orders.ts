import { join } from 'node:path'
import {
  connectBus,
  createCell,
  createPool,
  enqueue,
  KIT_MIGRATIONS,
  migrate,
  publishTo,
  readJson,
  reportHandoff,
  sendJson,
  serveCalls,
  startOutboxRelay,
  storageMigrations,
  withTransaction,
  type CellConfig,
} from '@hive/cell-kit'
import { newUuidV7, OrderCreated } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { Type, type Static } from 'typebox'
import { manifest } from './manifest.ts'

export { manifest }

/**
 * cells/orders: takes an order over HTTP, stores it and announces it on the bus.
 * The order row and its OrderCreated event commit in one transaction (outbox), so the bus never
 * hears about an order that was not stored, and never misses one that was.
 */

const MIGRATIONS = [
  ...KIT_MIGRATIONS,
  {
    id: 'orders_0001_orders',
    sql: `
      CREATE TABLE orders (
        id uuid PRIMARY KEY,
        customer_id text NOT NULL,
        total_minor bigint NOT NULL CHECK (total_minor >= 0),
        currency char(3) NOT NULL,
        items jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
  {
    // what the frontend tells about an order besides its items, as a document: a promo code, where it came from
    id: 'orders_0002_details',
    sql: `ALTER TABLE orders ADD COLUMN details jsonb NOT NULL DEFAULT '{}'::jsonb;`,
  },
]

/** The cell's own HTTP API. It is not a bus contract, so it lives here and not in @hive/contracts. */
const NewOrder = Type.Object(
  {
    customerId: Type.String({ minLength: 1, maxLength: 64 }),
    currency: Type.String({ pattern: '^[A-Z]{3}$' }),
    items: Type.Array(
      Type.Object(
        { sku: Type.String({ minLength: 1, maxLength: 64 }), quantity: Type.Integer({ minimum: 1, maximum: 1000 }), priceMinor: Type.Integer({ minimum: 0 }) },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 100 },
    ),
    details: Type.Optional(
      Type.Object(
        { promo: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })), channel: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })) },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false },
)
const checkNewOrder = compileCheck(NewOrder, 'order')

export const createOrdersCell = async (config: CellConfig) => {
  const cell = createCell({ manifest, port: config.port })
  const { log, metrics } = cell
  const created = metrics.counter('orders_created_total', 'Orders stored')

  const migrationPool = createPool(config.migrationDatabaseUrl, { max: 1, application: 'orders-migrate' })
  // what the live hive changed in this cell's tables comes after its own migrations (storage.migrations.json)
  const applied = await migrate(migrationPool, [...MIGRATIONS, ...storageMigrations(join(import.meta.dirname, '..'))]).finally(() => migrationPool.end())
  if (applied.length > 0) log.info('migrations applied', { applied })

  const pool = createPool(config.databaseUrl, { application: 'orders' })
  const nc = await connectBus({ ...config.nats, name: cell.source })
  cell.attachBus(nc)
  const relay = startOutboxRelay({
    pool,
    log,
    metrics,
    publish: async (topic, event) => void (await publishTo(nc, topic, event)),
    onBacklog: reportHandoff(cell),
  })

  // hive.call('orders.stats') from a frontend: counts only, no one's orders.
  const calls = serveCalls(
    nc,
    manifest,
    {
      stats: async () => {
        const { rows } = await pool.query<{ total: number; last_hour: number }>(
          "SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS last_hour FROM orders",
        )
        return { total: rows[0]!.total, lastHour: rows[0]!.last_hour }
      },
    },
    (line) => log.warn(line),
  )

  cell.check('database', () => pool.query('SELECT 1'))
  cell.check('bus', async () => {
    if (nc.isClosed()) throw new Error('NATS connection closed')
  })
  // stop order: the relay first (it uses both), then the bus, then the database
  cell.onShutdown('database', () => pool.end())
  cell.onShutdown('bus', () => nc.drain())
  cell.onShutdown('calls', async () => calls.stop())
  cell.onShutdown('outbox relay', () => relay.stop())

  cell.route(async (request, response, url) => {
    if (request.method === 'POST' && url.pathname === '/orders') {
      let body: unknown
      try {
        body = await readJson(request)
      } catch (error) {
        sendJson(response, (error as { status?: number }).status ?? 400, { error: (error as Error).message })
        return true
      }
      const problem = checkNewOrder(body)
      if (problem) {
        sendJson(response, 422, { error: problem })
        return true
      }
      const order = body as Static<typeof NewOrder>
      const orderId = newUuidV7()
      const totalMinor = order.items.reduce((sum, item) => sum + item.quantity * item.priceMinor, 0)
      const event = OrderCreated.create(
        { orderId, customerId: order.customerId, totalMinor, currency: order.currency, items: order.items },
        { source: cell.source, subject: `order:${orderId}` },
      )
      await withTransaction(pool, async (client) => {
        await client.query('INSERT INTO orders (id, customer_id, total_minor, currency, items, details) VALUES ($1, $2, $3, $4, $5, $6)', [
          orderId,
          order.customerId,
          totalMinor,
          order.currency,
          JSON.stringify(order.items),
          JSON.stringify(order.details ?? {}),
        ])
        await enqueue(client, OrderCreated, event)
      })
      relay.poke()
      created.inc({ currency: order.currency })
      log.info('order stored', { orderId, totalMinor, eventId: event.id, traceparent: event.traceparent })
      sendJson(response, 201, { orderId, totalMinor, eventId: event.id, traceparent: event.traceparent })
      return true
    }

    // A customer's latest orders, or the latest orders with a promo code. The migrations give neither an
    // index on purpose: the hive's storage rules find the slow read in the collector's snapshots and
    // propose one (ADR-0009); the promo code sits inside the JSONB document, so its index is on an expression.
    if (request.method === 'GET' && url.pathname === '/orders') {
      const customerId = url.searchParams.get('customerId')
      const promo = url.searchParams.get('promo')
      if (promo && !customerId) {
        const { rows } = await pool.query(
          "/* route: GET /orders */ SELECT id, customer_id, total_minor, currency, created_at FROM orders WHERE details->>'promo' = $1 ORDER BY created_at DESC LIMIT 50",
          [promo],
        )
        sendJson(response, 200, { orders: rows.map((row) => ({ ...row, total_minor: Number(row.total_minor) })) })
        return true
      }
      if (!customerId) {
        sendJson(response, 400, { error: 'customerId or promo is required' })
        return true
      }
      const { rows } = await pool.query(
        '/* route: GET /orders */ SELECT id, total_minor, currency, created_at FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50',
        [customerId],
      )
      sendJson(response, 200, { orders: rows.map((row) => ({ ...row, total_minor: Number(row.total_minor) })) })
      return true
    }

    const match = request.method === 'GET' ? /^\/orders\/([0-9a-f-]{36})$/.exec(url.pathname) : null
    if (match) {
      const { rows } = await pool.query('/* route: GET /orders/:id */ SELECT id, customer_id, total_minor, currency, items, details, created_at FROM orders WHERE id = $1', [match[1]])
      if (rows.length === 0) sendJson(response, 404, { error: 'order not found' })
      else sendJson(response, 200, { ...rows[0], total_minor: Number(rows[0].total_minor) })
      return true
    }
    return false
  })

  return cell
}
