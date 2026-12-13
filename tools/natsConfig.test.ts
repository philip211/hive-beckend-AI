import assert from 'node:assert/strict'
import { test } from 'node:test'
import { manifest as orders } from '@hive/cell-orders/manifest'
import { manifest as receipts } from '@hive/cell-receipts/manifest'
import type { CellManifest } from '@hive/contracts'
import { accountName, APP_BUS, busBudget, renderNatsConfig, SERVER_JETSTREAM } from './natsConfig.ts'

/** The text between `  NAME {` and its closing `  }` at the same depth. */
const accountBlock = (config: string, name: string) => {
  const start = config.indexOf(`\n  ${name} {\n`)
  assert.notEqual(start, -1, `${name} is missing`)
  return config.slice(start, config.indexOf('\n  }', start) + 4)
}

test('thirty apps share the JetStream disk: each its floor, all within the apps half', () => {
  const apps = Array.from({ length: 30 }, (_, index) => `app${index}`)
  const budget = busBudget(apps)
  assert.deepEqual(budget.problems, [])
  const total = Object.values(budget.perApp).reduce((sum, { fileMb }) => sum + fileMb, 0)
  assert.ok(total <= SERVER_JETSTREAM.fileMb / 2, `${total} MB`)
  for (const { fileMb } of Object.values(budget.perApp)) assert.ok(fileMb >= APP_BUS.minFileMb)
})

test('a lone app is capped, and too many apps are reported instead of overcommitting the disk', () => {
  assert.equal(busBudget(['letok']).perApp.letok!.fileMb, APP_BUS.maxFileMb)
  assert.match(busBudget(Array.from({ length: 40 }, (_, index) => `app${index}`)).problems.join(), /raise max_file_store/)
})

test('every app gets its own account; its cells live there, and only declared subjects cross', () => {
  const other = { ...receipts, id: 'shop.receipts.v1', app: 'shop' } as CellManifest
  const config = renderNatsConfig([orders, receipts, other])
  const letok = accountBlock(config, accountName('letok'))
  const shop = accountBlock(config, accountName('shop'))
  const hive = accountBlock(config, 'HIVE')

  assert.match(letok, /user: "letok-orders"/)
  assert.match(letok, /user: "letok-receipts"/)
  assert.match(letok, /user: "admin-letok"/)
  assert.doesNotMatch(letok, /shop-receipts/)
  assert.match(shop, /user: "shop-receipts"/)
  assert.doesNotMatch(hive, /letok-orders|shop-receipts/)
  assert.match(letok, /max_file: \d+M/)

  // letok can hand the hive its own vitals and nobody else's
  assert.match(letok, /service: \{ account: HIVE, subject: "hive.sys.cell.vitals.letok.>" \}/)
  assert.match(hive, /service: "hive.sys.cell.vitals.letok.>", accounts: \[APP_LETOK\]/)
  assert.match(hive, /service: "hive.sys.cell.vitals.shop.>", accounts: \[APP_SHOP\]/)
  // the entrance reaches each app's server functions; the threat level reaches every app
  assert.match(hive, /service: \{ account: APP_LETOK, subject: "hive.call.letok.>" \}/)
  assert.match(hive, /stream: "hive.sys.threat.level", accounts: \[APP_LETOK, APP_SHOP\]/)
  // business events, signals and dead letters never leave the app's account
  const crossings = config.split('\n').filter((line) => /\{ (stream|service):/.test(line))
  assert.ok(crossings.length > 0)
  for (const line of crossings) assert.doesNotMatch(line, /"app\.|"hive\.sig|"dlq\./)
})
