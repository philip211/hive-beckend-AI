import { Type, type Static } from 'typebox'

/**
 * Storage evolution (ADR-0009), as hive.stream reports it (1.4): every change the hive proposed to how
 * an app keeps its data, with its checks, its forecast and, once applied, what was measured.
 */

const closed = { additionalProperties: false } as const
const nonEmpty = () => Type.String({ minLength: 1 })
const timestamp = () => Type.Number({ minimum: 0 })

/** Which rule found it: a hot read-mostly route, a slow filter, a fast-growing table, a JSONB filter. */
export const StorageRule = Type.Enum(['cache', 'index', 'partition', 'jsonb'])
export type StorageRule = Static<typeof StorageRule>

/**
 * What must pass before a change is applied. A rule's forecast is a guess: the hypothetical index gives the
 * planner's estimate, the masked copy and the traffic replay give real milliseconds, the compatibility guard
 * checks every client version the census has seen, and a person confirms what is hard to undo.
 */
export const StorageCheckKey = Type.Enum(['auto-rollback', 'hypothetical-index', 'masked-copy', 'traffic-replay', 'client-compat', 'human'])
export type StorageCheckKey = Static<typeof StorageCheckKey>

/** Where a forecast number comes from, so a guess never reads as a measurement; `copy` (1.9) is a run on the masked copy. */
export const ForecastSource = Type.Enum(['rule', 'planner', 'replay', 'copy'])
export type ForecastSource = Static<typeof ForecastSource>

/**
 * - advised: a rule found it in the measured snapshots, and nothing runs its checks yet (1.8): the live
 *   hive collects and advises, it does not apply storage changes
 * - checking: its checks are running
 * - waiting: the machines are done and a person has to decide (class C)
 * - applied, rolled-back (applied, then undone because the effect was not there), rejected (a check failed or a person said no)
 */
export const StorageChangeStatus = Type.Enum(['advised', 'checking', 'waiting', 'applied', 'rolled-back', 'rejected'])
export type StorageChangeStatus = Static<typeof StorageChangeStatus>

export const StorageChange = Type.Object(
  {
    /** The id of the queen's plan. */
    id: nonEmpty(),
    /** The app's database and the cell's schema it changes (ADR-0004). */
    app: nonEmpty(),
    cell: nonEmpty(),
    rule: StorageRule,
    title: nonEmpty(),
    risk: Type.Enum(['A', 'B', 'C']),
    status: StorageChangeStatus,
    explanation: Type.String(),
    proposedAt: timestamp(),
    decidedAt: Type.Optional(timestamp()),
    forecast: Type.Array(Type.Object({ metric: nonEmpty(), from: Type.Number(), to: Type.Number(), source: ForecastSource }, closed)),
    /** After it is applied: the same metrics, measured. */
    measured: Type.Optional(Type.Array(Type.Object({ metric: nonEmpty(), value: Type.Number() }, closed))),
    checks: Type.Array(Type.Object({ key: StorageCheckKey, state: Type.Enum(['pending', 'running', 'passed', 'failed']) }, closed)),
  },
  closed,
)
export type StorageChange = Static<typeof StorageChange>

/**
 * A snapshot of how one app's database is used (1.8), as the collector reads it from Postgres: the
 * statements from pg_stat_statements with their generic plans, and the tables from pg_stat_user_tables.
 * The counters are cumulative, as Postgres keeps them, so two snapshots give rates. Per ADR-0004 the
 * database is the app and a schema is one cell.
 */

/**
 * A column a statement filters on; `path` is set for a key inside JSONB (data->'a'->>'b' is ['a', 'b']).
 * `asText` (1.13) is true when the last step reads the key as text (->>): only such a filter can be
 * served by an index on the same expression, so only it gets one proposed.
 */
export const StorageFilter = Type.Object(
  { column: nonEmpty(), path: Type.Optional(Type.Array(nonEmpty(), { minItems: 1 })), asText: Type.Optional(Type.Boolean()) },
  closed,
)
export type Filter = Static<typeof StorageFilter>

/** One normalised statement, as pg_stat_statements counts it. */
export const StatementStat = Type.Object(
  {
    queryId: nonEmpty(),
    /** Normalised text with $1 placeholders: for people, never parsed. */
    query: Type.String({ maxLength: 4000 }),
    schema: nonEmpty(),
    table: nonEmpty(),
    kind: Type.Enum(['read', 'write']),
    /** The route the statement serves, when the cell tags it: a cache is kept per route. */
    route: Type.Optional(nonEmpty()),
    calls: Type.Number({ minimum: 0 }),
    totalMs: Type.Number({ minimum: 0 }),
    /** From the generic plan: the columns in WHERE, and whether the plan reads the whole table. */
    filters: Type.Array(StorageFilter),
    seqScan: Type.Boolean(),
  },
  closed,
)
export type StatementStat = Static<typeof StatementStat>

export const TableIndex = Type.Object({ name: nonEmpty(), columns: Type.Array(nonEmpty()) }, closed)
export type TableIndex = Static<typeof TableIndex>

export const TableStat = Type.Object(
  {
    schema: nonEmpty(),
    table: nonEmpty(),
    rows: Type.Number({ minimum: 0 }),
    bytes: Type.Number({ minimum: 0 }),
    inserts: Type.Number({ minimum: 0 }),
    updates: Type.Number({ minimum: 0 }),
    deletes: Type.Number({ minimum: 0 }),
    partitioned: Type.Boolean(),
    /** A timestamp column rows arrive in order of, if the table has one. */
    timeColumn: Type.Optional(nonEmpty()),
    indexes: Type.Array(TableIndex),
    /** Columns promoted from JSONB earlier, as `path` joined by '.', so the same field is not proposed twice. */
    promoted: Type.Optional(Type.Array(nonEmpty())),
  },
  closed,
)
export type TableStat = Static<typeof TableStat>

export const StorageSnapshot = Type.Object(
  {
    app: nonEmpty(),
    /** Epoch milliseconds. */
    at: timestamp(),
    statements: Type.Array(StatementStat, { maxItems: 500 }),
    tables: Type.Array(TableStat, { maxItems: 500 }),
  },
  closed,
)
export type StorageSnapshot = Static<typeof StorageSnapshot>

/**
 * What the orchestrator measured on a masked copy of a table (1.9), the canary of an index plan: the
 * slow filter (median over sampled values) and a batch of inserts, without the index and with it. The
 * copy is a table of the cell's own role in its own schema, created in a transaction that is rolled back.
 */
export const IndexTrial = Type.Object(
  {
    copiedRows: Type.Integer({ minimum: 0 }),
    /** Distinct filter values the read was measured with. */
    samples: Type.Integer({ minimum: 0 }),
    beforeMs: Type.Number({ minimum: 0 }),
    afterMs: Type.Number({ minimum: 0 }),
    insertRows: Type.Integer({ minimum: 0 }),
    insertBeforeMs: Type.Number({ minimum: 0 }),
    insertAfterMs: Type.Number({ minimum: 0 }),
    buildMs: Type.Number({ minimum: 0 }),
    indexBytes: Type.Integer({ minimum: 0 }),
    /** Columns whose values were replaced in the copy: everything the index does not need to see. */
    maskedColumns: Type.Array(nonEmpty()),
  },
  closed,
)
export type IndexTrial = Static<typeof IndexTrial>

/**
 * The planner's word on an index before anything is copied (1.11): HypoPG makes the index hypothetical
 * in one session, and EXPLAIN of the slow filter (a generic plan, no values read) is asked without it
 * and with it. `used` says whether the plan with it takes the index; costs are the planner's units.
 */
export const PlannerEstimate = Type.Object(
  { costBefore: Type.Number({ minimum: 0 }), costAfter: Type.Number({ minimum: 0 }), used: Type.Boolean() },
  closed,
)
export type PlannerEstimate = Static<typeof PlannerEstimate>
