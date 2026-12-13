import { join } from 'node:path'
import {
  connectBus,
  consume,
  createCell,
  createPool,
  enqueue,
  handleOnce,
  KIT_MIGRATIONS,
  migrate,
  publishTo,
  reportHandoff,
  sendJson,
  startOutboxRelay,
  storageMigrations,
  type CellConfig,
} from '@hive/cell-kit'
import { newUuidV7, OrderCreated, ReceiptIssued } from '@hive/contracts'
import { manifest } from './manifest.ts'

export { manifest }

/**
 * cells/receipts: issues a receipt for every order. It shows the other half of reliable delivery:
 * the receipt row, the processed-event record and the ReceiptIssued event commit in one transaction,
 * so a redelivered OrderCreated never makes a second receipt, and the receipt's own event is never lost.
 */

const MIGRATIONS = [
  ...KIT_MIGRATIONS,
  {
    id: 'receipts_0001_receipts',
    sql: `
      CREATE TABLE receipts (
        id uuid PRIMARY KEY,
        order_id text NOT NULL UNIQUE,
        total_minor bigint NOT NULL,
        currency char(3) NOT NULL,
        issued_at timestamptz NOT NULL DEFAULT now()
      );
    `,
  },
]

export const createReceiptsCell = async (config: CellConfig) => {
  const cell = createCell({ manifest, port: config.port })
  const { log, metrics } = cell
  const issued = metrics.counter('receipts_issued_total', 'Receipts issued, and repeats skipped')

  const migrationPool = createPool(config.migrationDatabaseUrl, { max: 1, application: 'receipts-migrate' })
  // what the live hive changed in this cell's tables comes after its own migrations (storage.migrations.json)
  const applied = await migrate(migrationPool, [...MIGRATIONS, ...storageMigrations(join(import.meta.dirname, '..'))]).finally(() => migrationPool.end())
  if (applied.length > 0) log.info('migrations applied', { applied })

  const pool = createPool(config.databaseUrl, { application: 'receipts' })
  const nc = await connectBus({ ...config.nats, name: cell.source })
  cell.attachBus(nc)
  const relay = startOutboxRelay({
    pool,
    log,
    metrics,
    publish: async (topic, event) => void (await publishTo(nc, topic, event)),
    onBacklog: reportHandoff(cell),
  })

  const consumer = await consume({
    nc,
    manifest,
    definition: OrderCreated,
    log,
    metrics,
    vitals: cell.vitals,
    handle: async (order, { log: eventLog }) => {
      const outcome = await handleOnce(pool, manifest.id, order.id, async (client) => {
        const receiptId = newUuidV7()
        const { orderId, totalMinor, currency } = order.data
        await client.query('INSERT INTO receipts (id, order_id, total_minor, currency) VALUES ($1, $2, $3, $4)', [receiptId, orderId, totalMinor, currency])
        const receipt = ReceiptIssued.create({ receiptId, orderId, totalMinor, currency }, { source: cell.source, causedBy: order, subject: `order:${orderId}` })
        await enqueue(client, ReceiptIssued, receipt)
      })
      issued.inc({ outcome })
      if (outcome === 'processed') relay.poke()
      eventLog.info(outcome === 'processed' ? 'receipt issued' : 'repeat delivery skipped', { orderId: order.data.orderId })
    },
  })

  cell.check('database', () => pool.query('SELECT 1'))
  cell.check('bus', async () => {
    if (nc.isClosed()) throw new Error('NATS connection closed')
  })
  cell.onShutdown('database', () => pool.end())
  cell.onShutdown('bus', () => nc.drain())
  cell.onShutdown('outbox relay', () => relay.stop())
  cell.onShutdown('consumer', () => consumer.stop())

  cell.route(async (request, response, url) => {
    const match = request.method === 'GET' ? /^\/receipts\/by-order\/([^/]{1,64})$/.exec(url.pathname) : null
    if (!match) return false
    const { rows } = await pool.query('/* route: GET /receipts/by-order/:orderId */ SELECT id, order_id, total_minor, currency, issued_at FROM receipts WHERE order_id = $1', [match[1]])
    if (rows.length === 0) sendJson(response, 404, { error: 'no receipt for this order yet' })
    else sendJson(response, 200, { ...rows[0], total_minor: Number(rows[0].total_minor) })
    return true
  })

  return cell
}
