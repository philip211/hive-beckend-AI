import type { Plan, StorageSnapshot } from '@hive/contracts'
import { INDEX_CHECK_NOTE, type StorageProposal } from './advise.ts'
import { JSON_KEY, MAX_INDEX_PATH, type IndexChange } from './indexKey.ts'
import { measure } from './snapshot.ts'

export type { IndexChange } from './indexKey.ts'

/**
 * Storage plans on the live hive (ADR-0009, protocol 1.9): what the queen, the quorum, the
 * orchestrator and hive.stream share about them. The collector publishes a snapshot of each app's
 * database every minute; rates need two of them, so every reader keeps a short history per app.
 *
 * Two rules run live: an index (built in the cell's schema; since 1.13 also on a key inside JSONB,
 * as an index on the expression the read filters on) and a cache (1.12: GET answers of a route kept by
 * the cell's front for a while). A partition or a JSONB field moved into a column stays advice:
 * changing a table's shape needs the cell's code to change too, and that is a person's decision.
 */

/** Rates over up to an hour: long enough that a short burst does not decide alone. */
export const WINDOW_MS = 60 * 60_000
/** Shorter than this, two snapshots say little. */
export const MIN_WINDOW_MS = 5 * 60_000
/** How long a reader keeps snapshots: the window, and a check that runs late. */
const KEPT_MS = 2 * WINDOW_MS

/** Snapshots per app, oldest first; a snapshot older than the newest one kept is dropped. */
export const createSnapshotHistory = ({ keptMs = KEPT_MS } = {}) => {
  const byApp = new Map<string, StorageSnapshot[]>()
  return {
    /** Keeps a snapshot; false when it is not newer than the last one (a replay, or a duplicate). */
    add: (snapshot: StorageSnapshot) => {
      const kept = byApp.get(snapshot.app) ?? []
      if (kept.length && kept.at(-1)!.at >= snapshot.at) return false
      byApp.set(snapshot.app, [...kept.filter((old) => snapshot.at - old.at <= keptMs), snapshot])
      return true
    },
    of: (app: string): readonly StorageSnapshot[] => byApp.get(app) ?? [],
    latest: (app: string) => byApp.get(app)?.at(-1) ?? null,
    /**
     * The pair the rules compare: the newest snapshot and the oldest one at least minWindowMs older and
     * at most windowMs, or null while there is none.
     */
    window: (app: string, { windowMs = WINDOW_MS, minWindowMs = MIN_WINDOW_MS } = {}) => {
      const kept = byApp.get(app) ?? []
      const current = kept.at(-1)
      const previous = current && kept.find((old) => current.at - old.at <= windowMs && current.at - old.at >= minWindowMs)
      return current && previous ? { previous, current } : null
    },
  }
}
export type SnapshotHistory = ReturnType<typeof createSnapshotHistory>

/**
 * The queen gives every proposal an id of its own: a plan the quorum rejected is decided for good, so
 * the same finding proposed later is a new plan. The rule's id stays its first part.
 */
export const livePlanId = (ruleId: string, at: number) => `${ruleId}~${at.toString(36)}`
export const ruleIdOf = (planId: string) => planId.split('~')[0]!

/** An index works as soon as it is built: ten minutes of snapshots after it tell whether the read got faster. */
export const LIVE_INDEX_VERIFY_MIN = 10

export const LIVE_INDEX_NOTE =
  'Это оценка правила. Кворум проверит её свежим снимком, оркестратор построит индекс на маскированной копии таблицы и замерит чтение и запись до и после; ' +
  'только потом индекс строится в самой таблице без её блокировки, а через десять минут кворум сверит прогноз с тем, что вышло.'

/** A rule's index proposal as the queen puts it on the live hive: an id of its own, the live checks in its words, a forecast due in ten minutes. */
export const liveIndexPlan = (proposal: StorageProposal, at: number): Plan => ({
  ...proposal.plan,
  id: livePlanId(proposal.plan.id, at),
  createdAt: new Date(at).toISOString(),
  expiresAt: new Date(Math.max(at, Date.parse(proposal.plan.expiresAt))).toISOString(),
  explanation: proposal.plan.explanation.replace(INDEX_CHECK_NOTE, LIVE_INDEX_NOTE),
  expected: proposal.plan.expected.map((entry) => ({ ...entry, withinMin: LIVE_INDEX_VERIFY_MIN })),
})

/** A cache works as soon as it is on: five minutes of snapshots after it tell whether the route left the database. */
export const LIVE_CACHE_VERIFY_MIN = 5

export const LIVE_CACHE_NOTE =
  'Кэш держит фронт соты: только ответы 200 на GET без авторизации и кук, не больше 256 КБ. Кворум проверит план свежим снимком, ' +
  'а через пять минут сверит, ушли ли чтения маршрута из базы; не ушли — кэш выключается сам.'

/** A rule's cache proposal as the queen puts it on the live hive: an id of its own and the front's terms in its words. */
export const liveCachePlan = (proposal: StorageProposal, at: number): Plan => ({
  ...proposal.plan,
  id: livePlanId(proposal.plan.id, at),
  createdAt: new Date(at).toISOString(),
  expiresAt: new Date(Math.max(at, Date.parse(proposal.plan.expiresAt))).toISOString(),
  explanation: `${proposal.plan.explanation} ${LIVE_CACHE_NOTE}`,
  expected: proposal.plan.expected.map((entry) => ({ ...entry, withinMin: LIVE_CACHE_VERIFY_MIN })),
})

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/

/**
 * The one change an index plan makes, or why the live hive cannot take it: kind storage, a single
 * add-index on `<app>.<schema>` with plain lower-case names (they go into SQL, quoted, but a name that
 * needs quoting is not one a rule writes), built without locking the table, and its exact rollback.
 * With `path` the index is on one key of one JSONB column; the path's keys are plain words.
 */
export const indexChangeOf = (plan: Plan): IndexChange | { problem: string } => {
  const fail = (problem: string) => ({ problem })
  if (plan.kind !== 'storage') return fail(`это план «${plan.kind}», а не хранилища`)
  if (plan.ops.length !== 1) return fail('план хранилища меняет одно за раз')
  const [op] = plan.ops
  if (op!.op !== 'add-index') return fail(`оркестратор живого улья из изменений хранилища умеет только add-index, а это ${op!.op}`)
  const [app, schema, ...rest] = op!.target.split('.')
  if (!app || !schema || rest.length || !IDENTIFIER.test(app) || !IDENTIFIER.test(schema)) return fail(`цель ${op!.target}: ожидалось <приложение>.<схема>`)
  if (plan.target.app !== app || plan.target.cell !== schema) return fail(`операция меняет ${op!.target}, а план заявлен для ${plan.target.app ?? '?'}.${plan.target.cell ?? '?'}`)
  const { table, columns, name, concurrently, path } = op!.params
  if (typeof table !== 'string' || !IDENTIFIER.test(table)) return fail('у операции нет таблицы с простым именем')
  if (typeof name !== 'string' || !IDENTIFIER.test(name)) return fail('у индекса нет простого имени')
  if (!Array.isArray(columns) || columns.length < 1 || columns.length > 2 || !columns.every((column) => typeof column === 'string' && IDENTIFIER.test(column))) {
    return fail('индекс строится по одной или двум колонкам с простыми именами')
  }
  if (new Set(columns).size !== columns.length) return fail('колонка в индексе повторяется')
  if (path !== undefined) {
    if (columns.length !== 1) return fail('индекс по ключу JSONB строится по одной колонке')
    if (!Array.isArray(path) || path.length < 1 || path.length > MAX_INDEX_PATH || !path.every((step) => typeof step === 'string' && JSON_KEY.test(step))) {
      return fail(`путь в JSONB — от 1 до ${MAX_INDEX_PATH} ключей из букв, цифр и _`)
    }
  }
  if (concurrently !== true) return fail('индекс строится только без блокировки таблицы (concurrently)')
  const [back] = plan.rollback
  const exact = plan.rollback.length === 1 && back?.op === 'drop-index' && back.target === op!.target && back.params.name === name && back.params.concurrently === true
  if (!exact) return fail('откат должен удалять этот же индекс без блокировки таблицы')
  return { app, schema, table, columns: columns as string[], name, ...(path ? { path: path as string[] } : {}) }
}

/**
 * The reads of one table that filter on a column (or, with `path`, on that key of a JSONB column read
 * as text), between two snapshots: how often they ran, how long one took on average, whether any of
 * them still read the whole table, and what share of the calls did. Only statements called in the
 * window count: one left in pg_stat_statements from an hour ago, or someone's single query by hand,
 * must not speak for the cell's reads.
 */
export const filterRate = (
  previous: StorageSnapshot,
  current: StorageSnapshot,
  { schema, table, column, path }: { schema: string; table: string; column: string; path?: readonly string[] },
) => {
  const { statements } = measure(previous, current)
  const seconds = (current.at - previous.at) / 1000
  const wanted = path?.join('.')
  const matches = (filter: { column: string; path?: string[]; asText?: boolean }) =>
    filter.column === column && (wanted === undefined ? !filter.path : filter.asText === true && filter.path?.join('.') === wanted)
  const reads = statements.filter(
    (statement) => statement.kind === 'read' && statement.perSecond > 0 && statement.schema === schema && statement.table === table && statement.filters.some(matches),
  )
  const calls = reads.reduce((sum, statement) => sum + statement.perSecond, 0) * seconds
  const totalMs = reads.reduce((sum, statement) => sum + statement.meanMs * statement.perSecond, 0) * seconds
  const scanning = reads.filter((statement) => statement.seqScan).reduce((sum, statement) => sum + statement.perSecond, 0) * seconds
  return { calls: Math.round(calls), meanMs: calls ? totalMs / calls : 0, seqScan: scanning > 0, seqShare: calls ? scanning / calls : 0 }
}

/** A route a cell names in its SQL: GET and a path whose segments are plain or :parameters. Only GET answers are kept. */
const ROUTE = /^GET \/(?:[A-Za-z0-9_.-]+|:[a-z][A-Za-z0-9_]*)(?:\/(?:[A-Za-z0-9_.-]+|:[a-z][A-Za-z0-9_]*))*$|^GET \/$/
export const MAX_CACHE_TTL_SECONDS = 3600

export type CacheChange = { app: string; schema: string; route: string; ttlSeconds: number }

/**
 * The one change a cache plan makes, or why the live hive cannot take it: kind storage, a single
 * set-cache on `<app>.<schema>` for a GET route, a whole number of seconds up to an hour, and the exact
 * rollback, which turns the same route's cache off (ttlSeconds 0).
 */
export const cacheChangeOf = (plan: Plan): CacheChange | { problem: string } => {
  const fail = (problem: string) => ({ problem })
  if (plan.kind !== 'storage') return fail(`это план «${plan.kind}», а не хранилища`)
  if (plan.ops.length !== 1) return fail('план хранилища меняет одно за раз')
  const [op] = plan.ops
  if (op!.op !== 'set-cache') return fail(`это ${op!.op}, а не set-cache`)
  const [app, schema, ...rest] = op!.target.split('.')
  if (!app || !schema || rest.length || !IDENTIFIER.test(app) || !IDENTIFIER.test(schema)) return fail(`цель ${op!.target}: ожидалось <приложение>.<схема>`)
  if (plan.target.app !== app || plan.target.cell !== schema) return fail(`операция меняет ${op!.target}, а план заявлен для ${plan.target.app ?? '?'}.${plan.target.cell ?? '?'}`)
  const { route, ttlSeconds } = op!.params
  if (typeof route !== 'string' || !ROUTE.test(route)) return fail('кэшируется только маршрут GET с простым путём')
  if (typeof ttlSeconds !== 'number' || !Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_CACHE_TTL_SECONDS) {
    return fail(`время жизни кэша — целое число секунд от 1 до ${MAX_CACHE_TTL_SECONDS}`)
  }
  const [back] = plan.rollback
  const exact = plan.rollback.length === 1 && back?.op === 'set-cache' && back.target === op!.target && back.params.route === route && back.params.ttlSeconds === 0
  if (!exact) return fail('откат должен выключать кэш этого же маршрута (ttlSeconds 0)')
  return { app, schema, route, ttlSeconds }
}

/** Which live rule a storage plan is, by its operation: an index, a cache, or neither. */
export const liveRuleOf = (plan: Plan): 'index' | 'cache' | null => {
  if (plan.kind !== 'storage' || plan.ops.length !== 1) return null
  return plan.ops[0]!.op === 'add-index' ? 'index' : plan.ops[0]!.op === 'set-cache' ? 'cache' : null
}

/**
 * A route's reads that reached the database between two snapshots, per second, and how often the
 * tables under it were written: what a cache is for, and what tells whether it works.
 */
export const routeRate = (previous: StorageSnapshot, current: StorageSnapshot, { schema, route }: { schema: string; route: string }) => {
  const { statements, tables } = measure(previous, current)
  const reads = statements.filter((statement) => statement.kind === 'read' && statement.schema === schema && statement.route === route)
  const under = new Set(reads.map((statement) => `${statement.schema}.${statement.table}`))
  const writesPerSecond = tables.filter((table) => under.has(`${table.schema}.${table.table}`)).reduce((sum, table) => sum + table.writesPerSecond, 0)
  return { readsPerSecond: reads.reduce((sum, statement) => sum + statement.perSecond, 0), writesPerSecond, statements: reads.length }
}
