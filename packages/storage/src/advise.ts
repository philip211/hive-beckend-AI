import { planRisk, type ForecastSource, type Plan, type RiskClass, type StorageChange, type StorageCheckKey, type StorageRule } from '@hive/contracts'
import { indexKeyLabel, indexStartsWith, JSON_KEY, MAX_INDEX_PATH } from './indexKey.ts'
import { measure, tableKey, type StatementRate, type StorageSnapshot, type TableRate } from './snapshot.ts'

/** What must pass before a proposal is applied, in order (see StorageCheckKey in the contract). */
export type StorageCheck = StorageCheckKey
export type { ForecastSource, StorageRule }

export type StorageProposal = {
  rule: StorageRule
  /** Short, for a list. */
  title: string
  plan: Plan
  risk: RiskClass
  source: ForecastSource
  checks: StorageCheck[]
}

export type AdviseOptions = {
  /** Reads per second of one route that make it worth a cache. */
  hotReadsPerSecond: number
  /** A cached table must change no more often than once in this many seconds. */
  minSecondsBetweenWrites: number
  /** Mean time of a filtered read that makes an index worth checking. */
  slowMs: number
  /** Below this a whole-table read is cheap and an index not worth its writes. */
  minRowsForIndex: number
  /** Rows a week that make a table with a time column worth partitioning. */
  partitionRowsPerWeek: number
  /** Calls per second, or mean time, of a JSONB filter that make the field worth a column. */
  jsonbPerSecond: number
  jsonbSlowMs: number
  /** Ids of plans already proposed and not yet decided: they are not proposed again. */
  pending: ReadonlySet<string>
}

export const DEFAULT_ADVISE_OPTIONS: AdviseOptions = {
  hotReadsPerSecond: 200,
  minSecondsBetweenWrites: 600,
  slowMs: 100,
  minRowsForIndex: 10_000,
  partitionRowsPerWeek: 1_000_000,
  jsonbPerSecond: 20,
  jsonbSlowMs: 50,
  pending: new Set(),
}

const CHECKS: Record<StorageRule, StorageCheck[]> = {
  cache: ['auto-rollback'],
  index: ['hypothetical-index', 'masked-copy', 'traffic-replay'],
  partition: ['masked-copy', 'traffic-replay', 'client-compat', 'human'],
  jsonb: ['masked-copy', 'traffic-replay', 'client-compat', 'human'],
}

const PLAN_TTL_MS = 24 * 3600 * 1000

/** The last sentence of an index plan: how it is checked. The live hive checks it its own way (live.ts) and says so instead. */
export const INDEX_CHECK_NOTE =
  'Это оценка правила: сначала индекс проверяется как гипотетический, потом на маскированной копии и записанном трафике, и только затем строится без блокировки таблицы.'
const round = (value: number, digits = 0) => Number(value.toFixed(digits))
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
const formatCount = (value: number) => Math.round(value).toLocaleString('ru-RU')

type Draft = Omit<StorageProposal, 'plan' | 'risk' | 'source' | 'checks'> &
  Pick<Plan, 'ops' | 'rollback' | 'rationale' | 'expected' | 'explanation'> & { schema: string; key: string }

const toProposal = (snapshot: StorageSnapshot, draft: Draft): StorageProposal => {
  const id = `storage-${draft.rule}-${snapshot.app}.${draft.key}`
  const plan: Plan = {
    id,
    createdAt: new Date(snapshot.at).toISOString(),
    expiresAt: new Date(snapshot.at + PLAN_TTL_MS).toISOString(),
    kind: 'storage',
    target: { app: snapshot.app, cell: draft.schema },
    ops: draft.ops,
    rationale: draft.rationale,
    expected: draft.expected,
    risk: 'A',
    rollback: draft.rollback,
    explanation: draft.explanation,
  }
  // The class comes from the operations (the quorum would raise it anyway), so the queen never under-claims.
  plan.risk = planRisk(plan)
  return { rule: draft.rule, title: draft.title, plan, risk: plan.risk, source: 'rule', checks: CHECKS[draft.rule] }
}

const target = (snapshot: StorageSnapshot, schema: string) => `${snapshot.app}.${schema}`

/** A route read far more often than its table changes: answer it from a cache for a while. */
const cacheRule = (snapshot: StorageSnapshot, statements: StatementRate[], tables: Map<string, TableRate>, options: AdviseOptions) => {
  const routes = new Map<string, { schema: string; route: string; perSecond: number; tables: Set<string> }>()
  for (const statement of statements) {
    if (statement.kind !== 'read' || !statement.route) continue
    const key = `${statement.schema}:${statement.route}`
    const entry = routes.get(key) ?? { schema: statement.schema, route: statement.route, perSecond: 0, tables: new Set<string>() }
    entry.perSecond += statement.perSecond
    entry.tables.add(tableKey(statement))
    routes.set(key, entry)
  }

  const drafts: Draft[] = []
  for (const entry of routes.values()) {
    if (entry.perSecond < options.hotReadsPerSecond) continue
    const writes = [...entry.tables].reduce((sum, key) => sum + (tables.get(key)?.writesPerSecond ?? Infinity), 0)
    const secondsBetweenWrites = writes > 0 ? 1 / writes : Infinity
    if (secondsBetweenWrites < options.minSecondsBetweenWrites) continue
    // A tenth of the quiet time between changes, so a change shows within minutes, and never more than an hour.
    const ttlSeconds = round(clamp(secondsBetweenWrites / 10, 30, 3600))
    const read = round(entry.perSecond)
    const every = Number.isFinite(secondsBetweenWrites) ? `меняются примерно раз в ${describeSeconds(secondsBetweenWrites)}` : 'за окно наблюдения не менялись'
    drafts.push({
      rule: 'cache',
      key: `${entry.schema}.${entry.route}`,
      schema: entry.schema,
      title: `Кэш для ${entry.route} на ${describeSeconds(ttlSeconds)}`,
      ops: [{ op: 'set-cache', target: target(snapshot, entry.schema), params: { route: entry.route, ttlSeconds } }],
      rollback: [{ op: 'set-cache', target: target(snapshot, entry.schema), params: { route: entry.route, ttlSeconds: 0 } }],
      rationale: [
        { signal: 'route_reads_per_s', value: read, baseline: options.hotReadsPerSecond },
        { signal: 'seconds_between_writes', value: Number.isFinite(secondsBetweenWrites) ? round(secondsBetweenWrites) : 0, baseline: options.minSecondsBetweenWrites },
      ],
      // With one cached copy per TTL, the database sees one read per expiry instead of every request.
      expected: [{ metric: 'route_db_reads_per_s', from: read, to: round(Math.max(1 / ttlSeconds, read * 0.02), 2), withinMin: 5 }],
      explanation:
        `${entry.route} читают ${formatCount(read)} раз в секунду, а данные под ним ${every}. ` +
        `Кэш на ${describeSeconds(ttlSeconds)} снимет почти все эти чтения с базы; ответ может отставать от изменений не больше чем на это время. ` +
        'Откат мгновенный: кэш выключается, если ошибки или задержка маршрута выросли.',
    })
  }
  return drafts
}

/** The key a slow read could use an index on: up to two plain columns, or else one JSONB key read as text. */
const indexKeyOf = (statement: StatementRate): { columns: string[]; path?: string[] } | null => {
  const columns = [...new Set(statement.filters.filter((filter) => !filter.path).map((filter) => filter.column))].slice(0, 2)
  if (columns.length) return { columns }
  const field = statement.filters.find((filter) => filter.path && filter.asText && filter.path.length <= MAX_INDEX_PATH && filter.path.every((step) => JSON_KEY.test(step)))
  return field ? { columns: [field.column], path: field.path! } : null
}

/** An index name Postgres keeps whole: at most 63 bytes, the ending _idx always there. */
const indexName = (table: string, key: { columns: string[]; path?: string[] }) => `${[table, ...key.columns, ...(key.path ?? [])].join('_').slice(0, 59)}_idx`

/**
 * A slow read that scans the whole of a big table by plain columns no index starts with, or (1.13) by a
 * key inside a JSONB column read as text: that one gets an index on the expression, which the read
 * uses as it is written, with no change to the cell's code.
 */
const indexRule = (snapshot: StorageSnapshot, statements: StatementRate[], tables: Map<string, TableRate>, options: AdviseOptions) => {
  const drafts: Draft[] = []
  const proposed = new Set<string>()
  for (const statement of statements) {
    if (statement.kind !== 'read' || !statement.seqScan || statement.meanMs < options.slowMs) continue
    const table = tables.get(tableKey(statement))
    if (!table || table.rows < options.minRowsForIndex) continue
    const key = indexKeyOf(statement)
    if (!key || table.indexes.some((index) => indexStartsWith(index.columns, key))) continue
    const findingKey = key.path ? `${tableKey(table)}.${key.columns[0]}.${key.path.join('.')}` : `${tableKey(table)}.${key.columns.join('_')}`
    if (proposed.has(findingKey)) continue
    proposed.add(findingKey)

    const name = indexName(table.table, key)
    const label = indexKeyLabel(key)
    const indexTarget = target(snapshot, table.schema)
    const mean = round(statement.meanMs)
    // Every index is one more structure each insert and update touches: more for tables written often.
    const writeCost = round(clamp(1 + table.writesPerSecond / 100, 1, 8), 1)
    const by = key.path ? `по ключу ${label}` : `по ${key.columns.join(' и ')}`
    drafts.push({
      rule: 'index',
      key: findingKey,
      schema: table.schema,
      title: `Индекс ${table.table} (${label})`,
      ops: [{ op: 'add-index', target: indexTarget, params: { table: table.table, columns: key.columns, ...(key.path ? { path: key.path } : {}), name, concurrently: true } }],
      rollback: [{ op: 'drop-index', target: indexTarget, params: { name, concurrently: true } }],
      rationale: [
        { signal: 'statement_mean_ms', value: mean, baseline: options.slowMs },
        { signal: 'table_rows', value: table.rows, baseline: options.minRowsForIndex },
      ],
      expected: [
        { metric: 'statement_mean_ms', from: mean, to: round(Math.max(1, statement.meanMs * 0.05), 1), withinMin: 30 },
        { metric: 'write_overhead_percent', from: 0, to: writeCost, withinMin: 30 },
      ],
      explanation:
        `Запрос к ${table.table} ${by} идёт в среднем ${mean} мс и читает всю таблицу (${formatCount(table.rows)} строк). ` +
        (key.path ? `Индекс по этому выражению запрос возьмёт как есть, код соты менять не нужно. ` : '') +
        `Индекс должен сократить это в десятки раз, а запись в таблицу замедлит примерно на ${writeCost}%. ` +
        INDEX_CHECK_NOTE,
    })
  }
  return drafts
}

/** A table that grows by millions of rows a week, in time order: split it by month. */
const partitionRule = (snapshot: StorageSnapshot, tables: TableRate[], options: AdviseOptions) =>
  tables
    .filter((table) => table.timeColumn && !table.partitioned && table.insertsPerWeek >= options.partitionRowsPerWeek)
    .map((table): Draft => {
      const perWeek = round(table.insertsPerWeek)
      const perMonth = round(table.insertsPerWeek * 4.35)
      const tableTarget = target(snapshot, table.schema)
      return {
        rule: 'partition',
        key: tableKey(table),
        schema: table.schema,
        title: `Партиции ${table.table} по месяцам`,
        ops: [{ op: 'partition-table', target: tableTarget, params: { table: table.table, column: table.timeColumn, interval: 'month' } }],
        rollback: [{ op: 'revert-expand', target: tableTarget, params: { table: table.table, change: 'partition-table' } }],
        rationale: [
          { signal: 'table_inserts_per_week', value: perWeek, baseline: options.partitionRowsPerWeek },
          { signal: 'table_rows', value: table.rows, baseline: 0 },
        ],
        expected: [{ metric: 'rows_in_newest_partition', from: table.rows, to: perMonth, withinMin: 60 * 24 }],
        explanation:
          `В ${table.table} прибавляется ${formatCount(perWeek)} строк в неделю, сейчас их ${formatCount(table.rows)}. ` +
          `Партиции по месяцам по ${table.timeColumn} оставят свежим запросам одну партицию, а старые месяцы можно будет архивировать целиком. ` +
          'Существующую таблицу нельзя разбить на месте: это новая таблица, перенос данных и переключение по expand/contract, поэтому решение за человеком.',
      }
    })

/** A key inside JSONB filtered on often or slowly: give it a column of its own, with an index. */
const jsonbRule = (snapshot: StorageSnapshot, statements: StatementRate[], tables: Map<string, TableRate>, options: AdviseOptions, indexed: ReadonlySet<string>) => {
  const fields = new Map<string, { schema: string; table: string; column: string; path: string[]; perSecond: number; worstMs: number }>()
  for (const statement of statements) {
    if (statement.kind !== 'read') continue
    for (const filter of statement.filters) {
      if (!filter.path?.length) continue
      const key = `${tableKey(statement)}.${filter.column}.${filter.path.join('.')}`
      const field = fields.get(key) ?? { schema: statement.schema, table: statement.table, column: filter.column, path: filter.path, perSecond: 0, worstMs: 0 }
      field.perSecond += statement.perSecond
      field.worstMs = Math.max(field.worstMs, statement.meanMs)
      fields.set(key, field)
    }
  }

  const drafts: Draft[] = []
  for (const [key, field] of fields) {
    if (field.perSecond < options.jsonbPerSecond && field.worstMs < options.jsonbSlowMs) continue
    const table = tables.get(`${field.schema}.${field.table}`)
    if (table?.promoted?.includes(field.path.join('.'))) continue
    // an index on the expression comes first: it needs no change to the cell's code; the column is for when it is not enough
    if (indexed.has(key)) continue
    const column = field.path.join('_')
    const fieldTarget = target(snapshot, field.schema)
    const accessor = `${field.column}${field.path.map((step, i) => (i === field.path.length - 1 ? `->>'${step}'` : `->'${step}'`)).join('')}`
    const worst = round(field.worstMs)
    drafts.push({
      rule: 'jsonb',
      key,
      schema: field.schema,
      title: `Колонка ${column} из ${field.column} в ${field.table}`,
      ops: [{ op: 'promote-jsonb-field', target: fieldTarget, params: { table: field.table, from: field.column, path: field.path, column, type: 'text', index: true } }],
      rollback: [{ op: 'revert-expand', target: fieldTarget, params: { table: field.table, change: 'promote-jsonb-field', column } }],
      rationale: [
        { signal: 'jsonb_filter_per_s', value: round(field.perSecond, 1), baseline: options.jsonbPerSecond },
        { signal: 'statement_mean_ms', value: worst, baseline: options.jsonbSlowMs },
      ],
      expected: [{ metric: 'statement_mean_ms', from: worst, to: round(Math.max(1, field.worstMs * 0.1), 1), withinMin: 60 }],
      explanation:
        `По ${accessor} в ${field.table} фильтруют ${round(field.perSecond, 1)} раз в секунду, самый медленный такой запрос идёт ${worst} мс. ` +
        `Отдельная колонка ${column} с индексом ускорит эти запросы. По expand/contract: колонка добавляется и заполняется, запись идёт в оба места, ` +
        'чтение переключается, и только когда старые клиенты перестанут читать поле из JSONB, его можно убрать.',
    })
  }
  return drafts
}

const describeSeconds = (seconds: number) => {
  if (seconds >= 2 * 86400) return `${Math.round(seconds / 86400)} дн.`
  if (seconds >= 2 * 3600) return `${Math.round(seconds / 3600)} ч`
  if (seconds >= 120) return `${Math.round(seconds / 60)} мин`
  return `${Math.round(seconds)} с`
}

const RISK_ORDER: Record<RiskClass, number> = { A: 0, B: 1, C: 2 }

/**
 * Storage proposals from two snapshots of one app (ADR-0009). Rules find the problem and write a
 * plan from the operation catalogue, with its forecast and its rollback; the forecast is the rule's
 * guess until the checks replace it. Most reversible first.
 */
export const adviseStorage = (previous: StorageSnapshot, current: StorageSnapshot, options: Partial<AdviseOptions> = {}): StorageProposal[] => {
  const settings = { ...DEFAULT_ADVISE_OPTIONS, ...options }
  const { statements, tables } = measure(previous, current)
  const byTable = new Map(tables.map((table) => [tableKey(table), table]))
  const indexes = indexRule(current, statements, byTable, settings)
  const drafts = [
    ...cacheRule(current, statements, byTable, settings),
    ...indexes,
    ...partitionRule(current, tables, settings),
    ...jsonbRule(current, statements, byTable, settings, new Set(indexes.map((draft) => draft.key))),
  ]
  return drafts
    .map((draft) => toProposal(current, draft))
    .filter((proposal) => !settings.pending.has(proposal.plan.id))
    .sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || a.plan.id.localeCompare(b.plan.id))
}

/** A fresh proposal as hive.stream reports it: checking, every check still ahead. */
export const toStorageChange = (proposal: StorageProposal): StorageChange => ({
  id: proposal.plan.id,
  app: proposal.plan.target.app ?? '',
  cell: proposal.plan.target.cell ?? '',
  rule: proposal.rule,
  title: proposal.title,
  risk: proposal.risk,
  status: 'checking',
  explanation: proposal.plan.explanation,
  proposedAt: Date.parse(proposal.plan.createdAt),
  forecast: proposal.plan.expected.map(({ metric, from, to }) => ({ metric, from, to, source: proposal.source })),
  checks: proposal.checks.map((key) => ({ key, state: 'pending' })),
})
