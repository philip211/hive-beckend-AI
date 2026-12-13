import { describe, expect, it } from 'vitest'
import { databaseUrlOf } from './catalog.ts'
import { dropIndexMigration, indexMigration, keySql, maskedColumn, trialIndex, usesIndex } from './storage.ts'

const column = (name: string, typname: string, category: string, type = typname) => ({ name, type, typname, category })

describe('the masked copy', () => {
  const kept = new Set(['customer_id', 'id'])
  it('keeps what the indexes see and times, and hides the rest without changing its size', () => {
    expect(maskedColumn(column('customer_id', 'text', 'S'), kept)).toEqual({ sql: '"customer_id"', masked: false })
    expect(maskedColumn(column('created_at', 'timestamptz', 'D', 'timestamp with time zone'), kept)).toEqual({ sql: '"created_at"', masked: false })
    expect(maskedColumn(column('note', 'text', 'S'), kept)).toEqual({ sql: `(repeat('x', octet_length("note")))::text AS "note"`, masked: true })
    expect(maskedColumn(column('currency', 'bpchar', 'S', 'character(3)'), kept).sql).toBe(`(repeat('x', octet_length("currency")))::character(3) AS "currency"`)
    expect(maskedColumn(column('items', 'jsonb', 'U'), kept).sql).toContain(`to_jsonb(repeat('x', greatest(octet_length("items"::text) - 2, 0)))`)
    expect(maskedColumn(column('total_minor', 'int8', 'N', 'bigint'), kept).sql).toBe('(0)::bigint AS "total_minor"')
    expect(maskedColumn(column('payer', 'uuid', 'U'), kept).sql).toContain('gen_random_uuid()')
    expect(maskedColumn(column('photo', 'bytea', 'U'), kept)).toEqual({ sql: '(NULL)::bytea AS "photo"', masked: true })
  })
})

describe('an index on a JSONB key', () => {
  const change = { app: 'letok', schema: 'orders', table: 'orders', columns: ['details'], path: ['delivery', 'zone'], name: 'orders_details_delivery_zone_idx' }

  it('is the expression the read filters on, with the key read as text', () => {
    expect(keySql(change)).toEqual([`("details"->'delivery'->>'zone')`])
    expect(keySql({ columns: ['customer_id', 'created_at'] })).toEqual(['"customer_id"', '"created_at"'])
    expect(indexMigration('storage-index-letok.orders.orders.details.delivery.zone~mabc1', change, 0).sql).toBe(
      `CREATE INDEX IF NOT EXISTS "orders_details_delivery_zone_idx" ON "orders" (("details"->'delivery'->>'zone'))`,
    )
  })

  it('copies of the document only the key the index is on, at its depth', () => {
    const masked = maskedColumn(column('details', 'jsonb', 'U'), new Set(), new Map([['details', ['delivery', 'zone']]]))
    expect(masked).toEqual({
      sql: `(CASE WHEN "details" IS NULL THEN NULL ELSE jsonb_build_object('delivery', jsonb_build_object('zone', "details"::jsonb->'delivery'->'zone')) END)::jsonb AS "details"`,
      masked: true,
    })
    // another JSONB column of the table is masked as before
    expect(maskedColumn(column('items', 'jsonb', 'U'), new Set(), new Map([['details', ['promo']]])).sql).toContain("to_jsonb(repeat('x'")
  })
})

describe('the trial of a plain index on a JSON column', () => {
  it('is refused before any copy: a read by one key does not use an index on the whole document', async () => {
    const asked: string[] = []
    const client = {
      query: async (text: string) => {
        asked.push(text)
        if (text.includes('FROM pg_attribute')) return { rows: [column('id', 'uuid', 'U'), column('details', 'jsonb', 'U')] }
        return { rows: [] }
      },
      release: () => undefined,
    }
    const pool = { connect: async () => client } as unknown as Parameters<typeof trialIndex>[0]
    await expect(trialIndex(pool, { app: 'letok', schema: 'orders', table: 'orders', columns: ['details'], name: 'orders_details_idx' })).rejects.toThrow('документ JSON целиком')
    expect(asked.some((text) => text.includes('CREATE UNLOGGED TABLE'))).toBe(false)
    expect(asked.at(-1)).toBe('ROLLBACK')
  })
})

describe('a cell’s database address for index plans', () => {
  it('prefers the direct address to Postgres over PgBouncer', () => {
    expect(databaseUrlOf('DATABASE_URL=postgres://r:p@h:6432/letok\nMIGRATION_DATABASE_URL=postgres://r:p@h:5532/letok')).toBe('postgres://r:p@h:5532/letok')
    expect(databaseUrlOf('# pooled\nDATABASE_URL=postgres://r:p@h:6432/letok')).toBe('postgres://r:p@h:6432/letok')
    expect(databaseUrlOf('PORT=7101')).toBeNull()
  })
})

describe('what the live hive asks and leaves behind', () => {
  const change = { app: 'letok', schema: 'orders', table: 'orders', columns: ['customer_id', 'created_at'], name: 'orders_customer_id_idx' }
  const at = Date.parse('2026-12-10T08:00:00Z')

  it('finds the hypothetical index anywhere in the plan', () => {
    const plan = {
      'Total Cost': 909.5,
      Plans: [{ 'Total Cost': 6.1, 'Index Name': '<13664>btree_orders_orders_customer_id' }],
    }
    expect(usesIndex(plan, '<13664>btree_orders_orders_customer_id')).toBe(true)
    expect(usesIndex({ 'Total Cost': 8703, Plans: [{ 'Total Cost': 7676 }] }, '<13664>btree_orders_orders_customer_id')).toBe(false)
  })

  it('writes a built index as a migration of the cell, and its rollback as a second one', () => {
    expect(indexMigration('storage-index-letok.orders.orders.customer_id~mabc1', change, at)).toEqual({
      id: 'storage_storage_index_letok_orders_orders_customer_id_mabc1_add',
      plan: 'storage-index-letok.orders.orders.customer_id~mabc1',
      at: '2026-12-10T08:00:00.000Z',
      sql: 'CREATE INDEX IF NOT EXISTS "orders_customer_id_idx" ON "orders" ("customer_id", "created_at")',
    })
    expect(dropIndexMigration('storage-index-letok.orders.orders.customer_id~mabc1', change, at)).toMatchObject({
      id: 'storage_storage_index_letok_orders_orders_customer_id_mabc1_drop',
      sql: 'DROP INDEX IF EXISTS "orders_customer_id_idx"',
    })
  })
})
