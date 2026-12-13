/**
 * A snapshot of how one app's database is used. The counters are cumulative, as Postgres keeps them,
 * so two snapshots give rates. The collector (collect.ts, apps/collector) builds it from
 * pg_stat_statements, pg_stat_user_tables and EXPLAIN (GENERIC_PLAN); the demo builds it from its scenario.
 *
 * Per ADR-0004 the database is the app and a schema is one cell.
 */

import type { StatementStat, StorageSnapshot, TableStat } from '@hive/contracts'

// The shapes live in the contract: the collector publishes them on the bus (hive.sys.storage.snapshot).
export type { Filter, StatementStat, StorageSnapshot, TableIndex, TableStat } from '@hive/contracts'

/** Rates between two snapshots of the same app. */
export type StatementRate = StatementStat & { perSecond: number; meanMs: number }
export type TableRate = TableStat & { writesPerSecond: number; insertsPerWeek: number }

const WEEK_SECONDS = 7 * 24 * 3600

export const statementKey = (statement: Pick<StatementStat, 'schema' | 'queryId'>) => `${statement.schema}:${statement.queryId}`
export const tableKey = (table: Pick<TableStat, 'schema' | 'table'>) => `${table.schema}.${table.table}`

/**
 * Rates from the counters of two snapshots. A statement or table missing from the earlier one, or a
 * counter that went down (stats were reset), is measured from zero over the same window.
 */
export const measure = (previous: StorageSnapshot, current: StorageSnapshot) => {
  const seconds = (current.at - previous.at) / 1000
  if (!(seconds > 0)) throw new Error('the current snapshot must be later than the previous one')
  const before = new Map(previous.statements.map((statement) => [statementKey(statement), statement]))
  const beforeTables = new Map(previous.tables.map((table) => [tableKey(table), table]))
  const grown = (now: number, then: number | undefined) => (then === undefined || then > now ? now : now - then)

  const statements: StatementRate[] = current.statements.map((statement) => {
    const old = before.get(statementKey(statement))
    const calls = grown(statement.calls, old?.calls)
    const totalMs = grown(statement.totalMs, old?.totalMs)
    return { ...statement, perSecond: calls / seconds, meanMs: calls ? totalMs / calls : 0 }
  })
  const tables: TableRate[] = current.tables.map((table) => {
    const old = beforeTables.get(tableKey(table))
    const inserts = grown(table.inserts, old?.inserts)
    const writes = inserts + grown(table.updates, old?.updates) + grown(table.deletes, old?.deletes)
    return { ...table, writesPerSecond: writes / seconds, insertsPerWeek: (inserts / seconds) * WEEK_SECONDS }
  })
  return { seconds, statements, tables }
}
