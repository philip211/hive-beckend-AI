import assert from 'node:assert/strict'
import { test } from 'node:test'
import { APP_CONNECTIONS, connectionBudget, POSTGRES_MAX_CONNECTIONS, renderPgbouncerIni, renderSystemSql } from './postgresConfig.ts'

const pool = Math.floor(POSTGRES_MAX_CONNECTIONS * 0.8) - 5

test('thirty apps fit in one Postgres: shares by rpsApp, never below the floor or above the cap', () => {
  const apps = Array.from({ length: 30 }, (_, index) => ({ name: `app${index}`, rpsApp: index === 0 ? 5000 : 100 }))
  const budget = connectionBudget(apps)
  assert.equal(budget.pool, pool)
  assert.deepEqual(budget.problems, [])
  assert.ok(budget.total <= pool, `${budget.total} > ${pool}`)
  assert.equal(budget.perApp.app0, APP_CONNECTIONS.max)
  for (let index = 1; index < 30; index += 1) assert.ok(budget.perApp[`app${index}`]! >= APP_CONNECTIONS.min)
})

test('a fixed share is kept as it is, and an impossible sum is a problem to fix', () => {
  const budget = connectionBudget([
    { name: 'big', rpsApp: 100, dbConnections: 40 },
    { name: 'small', rpsApp: 100 },
  ])
  assert.equal(budget.perApp.big, 40)
  assert.equal(budget.perApp.small, APP_CONNECTIONS.max)
  const over = connectionBudget([{ name: 'greedy', rpsApp: 1, dbConnections: 100 }, { name: 'greedier', rpsApp: 1, dbConnections: 100 }])
  assert.equal(over.problems.length, 1)
  assert.match(over.problems[0]!, /200/)
})

test('PgBouncer caps each app at its share; system.sql limits every role it knows', () => {
  const ini = renderPgbouncerIni([], ['shop', 'blog'], { shop: 12 })
  assert.match(ini, /^shop = .* max_db_connections=12$/m)
  assert.match(ini, new RegExp(`^blog = .* max_db_connections=${APP_CONNECTIONS.min}$`, 'm'))
  const sql = renderSystemSql([], ['shop'])
  assert.match(sql, /ALTER ROLE "shop-data" SET statement_timeout = ''15s''/)
  assert.match(sql, /ALTER ROLE "hive-entrance" SET idle_in_transaction_session_timeout = ''60s''/)
  // A role that does not exist yet is skipped, not an error that stops `hive up`.
  assert.ok(sql.includes("WHERE EXISTS (SELECT FROM pg_roles WHERE rolname = 'shop-data') \\gexec"))
})

test('every app database gets pg_stat_statements and HypoPG in hive_stats, open only to its cells', async () => {
  const { manifest } = await import('../cells/orders/src/manifest.ts')
  const sql = renderSystemSql([manifest])
  assert.ok(sql.includes(['CREATE SCHEMA IF NOT EXISTS hive_stats;', 'CREATE EXTENSION IF NOT EXISTS pg_stat_statements SCHEMA hive_stats;', 'CREATE EXTENSION IF NOT EXISTS hypopg SCHEMA hive_stats;', 'REVOKE ALL ON SCHEMA hive_stats FROM PUBLIC;', 'GRANT USAGE ON SCHEMA hive_stats TO "letok-orders";'].join('\n')))
})
