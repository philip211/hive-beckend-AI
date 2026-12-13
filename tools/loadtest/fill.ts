/**
 * Fills the orders cell's table up to a number of rows, shaped like the orders the load generator creates
 * (worker.ts): customer-1…1000, PROMO-1…400, honey-1 × 1–3 at 45 000, web or app. A run reads by id and by
 * promo code, so how big the table is changes what it measures: to compare two machines, start both from
 * the same size (the Windows full run 113624 started at 424 399 rows, 104 MB).
 *
 *   node tools/loadtest/fill.ts --rows 424399
 *
 * Rows go straight into Postgres (127.0.0.1:5532, the hive's superuser), in batches, then ANALYZE. No
 * events are sent: the receipts cell does not hear of these orders. A table already that big is left alone.
 */
import pg from 'pg'

const option = (name: string, fallback: string) => {
  const at = process.argv.indexOf(`--${name}`)
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1]! : fallback
}

const target = Number(option('rows', '424399'))
const batch = Number(option('batch', '50000'))
if (!Number.isInteger(target) || target < 0 || !Number.isInteger(batch) || batch < 1) {
  console.error('usage: node tools/loadtest/fill.ts --rows <total rows> [--batch 50000]')
  process.exit(2)
}

const client = new pg.Client({ host: '127.0.0.1', port: Number(process.env.HIVE_POSTGRES_PORT ?? 5532), user: 'hive', password: process.env.HIVE_POSTGRES_PASSWORD ?? 'hive-dev', database: 'letok' })
await client.connect()
try {
  const exists = await client.query(`SELECT to_regclass('orders.orders') AS table`)
  if (!exists.rows[0]?.table) throw new Error('orders.orders does not exist yet: start the hive first, the orders cell creates its table')
  const count = async () => Number((await client.query<{ n: string }>('SELECT count(*) AS n FROM orders.orders')).rows[0]!.n)
  let rows = await count()
  console.log(`orders.orders: ${rows.toLocaleString('ru-RU')} строк, нужно ${target.toLocaleString('ru-RU')}`)
  while (rows < target) {
    const n = Math.min(batch, target - rows)
    await client.query(
      `INSERT INTO orders.orders (id, customer_id, total_minor, currency, items, details, created_at)
       SELECT gen_random_uuid(),
              'customer-' || (1 + floor(random() * 1000))::int,
              45000 * q,
              'RUB',
              jsonb_build_array(jsonb_build_object('sku', 'honey-1', 'quantity', q, 'priceMinor', 45000)),
              jsonb_build_object('promo', 'PROMO-' || (1 + floor(random() * 400))::int, 'channel', CASE WHEN random() < 0.5 THEN 'web' ELSE 'app' END),
              now() - random() * interval '4 days'
         FROM (SELECT 1 + floor(random() * 3)::int AS q FROM generate_series(1, $1)) AS g`,
      [n],
    )
    rows += n
    console.log(`  +${n.toLocaleString('ru-RU')} → ${rows.toLocaleString('ru-RU')}`)
  }
  await client.query('ANALYZE orders.orders')
  const size = Number((await client.query<{ size: string }>(`SELECT pg_total_relation_size('orders.orders') AS size`)).rows[0]!.size)
  console.log(`готово: ${(await count()).toLocaleString('ru-RU')} строк, ${(size / 2 ** 20).toFixed(0)} МБ с индексами`)
} finally {
  await client.end()
}
