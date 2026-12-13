import { Type, type Static } from 'typebox'

/**
 * The cell manifest, hive/v1: what a cell can do, which data it touches, which rights and resources
 * it needs. The hive knows about a cell exactly what its manifest says and what its vitals report.
 * Rights are derived from it and nothing is added on top: NATS permissions from consumes/emits,
 * the Postgres role from data.tables, outbound proxy rules from egress. A change that widens rights
 * always goes through the quorum and a person.
 */

const NAME = '^[a-z][a-z0-9_-]*$'
const SEMVER = '^\\d+\\.\\d+\\.\\d+$'
const QUANTITY = '^\\d+(\\.\\d+)?(m|Mi|Gi)?$'

/** A JSON Schema of a request or response, kept as data. */
const JsonSchema = Type.Record(Type.String(), Type.Unknown())

export const CellRole = Type.Enum(['data', 'logic', 'stream', 'ai', 'files', 'auth', 'gateway'])
export type CellRole = Static<typeof CellRole>

/**
 * - system: gateway, guard, registry, orchestrator, homeostasis; never sleeps, resources reserved
 * - core: auth, data, realtime, payments; works to the last, strict SLO
 * - mantle: AI enrichment, analytics, background pipelines, the queen; sleeps first, tasks wait in the queue
 */
export const CellClass = Type.Enum(['core', 'mantle', 'system'])
export type CellClass = Static<typeof CellClass>

/** A GET route as a cell names it: plain segments and :parameters. */
const PRESSURE_ROUTE = '^GET /(?:(?:[A-Za-z0-9_.-]+|:[a-z][A-Za-z0-9_]*)(?:/(?:[A-Za-z0-9_.-]+|:[a-z][A-Za-z0-9_]*))*)?$'

export const CellManifest = Type.Object(
  {
    apiVersion: Type.Literal('hive/v1'),
    kind: Type.Literal('Cell'),
    /** `<app>.<cell>.v<major>`, e.g. letok.orders.v1. */
    id: Type.String({ pattern: '^(_system|[a-z][a-z0-9_-]*)\\.[a-z][a-z0-9_-]*\\.v[1-9][0-9]*$' }),
    /** The signed image the cell runs; an image whose digest does not match the catalogue never starts. */
    template: Type.Object(
      { name: Type.String({ pattern: NAME }), version: Type.String({ pattern: SEMVER }), digest: Type.String({ pattern: '^sha256:[0-9a-f]{64}$' }) },
      { additionalProperties: false },
    ),
    /** Owning application; "_system" for the hive's own cells. */
    app: Type.String({ pattern: '^(_system|[a-z][a-z0-9_-]*)$' }),
    role: CellRole,
    class: CellClass,
    provides: Type.Array(
      Type.Object(
        {
          /** e.g. data.orders */
          capability: Type.String({ pattern: '^[a-z][a-z0-9_-]*\\.[a-z][a-z0-9_.-]*$' }),
          version: Type.String({ pattern: SEMVER }),
          input: JsonSchema,
          output: JsonSchema,
          idempotent: Type.Boolean(),
        },
        { additionalProperties: false },
      ),
    ),
    consumes: Type.Array(Type.Object({ subject: Type.String({ minLength: 1 }), schema: Type.String({ minLength: 1 }) }, { additionalProperties: false })),
    /**
     * Server functions the cell answers (`hive.call('<cell>.<name>', args)` from a frontend): the entrance
     * asks over the bus, on hive.call.<app>.<cell>.<name>, and NATS lets the cell hear only these.
     */
    calls: Type.Optional(
      Type.Array(Type.Object({ name: Type.String({ pattern: '^[a-z][a-zA-Z0-9_-]{0,40}$' }), summary: Type.String({ minLength: 1, maxLength: 200 }) }, { additionalProperties: false }), { maxItems: 64 }),
    ),
    emits: Type.Array(Type.Object({ subject: Type.String({ minLength: 1 }), schema: Type.String({ minLength: 1 }) }, { additionalProperties: false })),
    data: Type.Object(
      {
        tables: Type.Array(Type.Object({ name: Type.String({ pattern: NAME }), access: Type.Enum(['r', 'rw']) }, { additionalProperties: false })),
        /** Personal data: encrypted fields and an audit trail. */
        personalData: Type.Boolean(),
      },
      { additionalProperties: false },
    ),
    /** External domains the cell may call; empty means nowhere. Private addresses are refused always. */
    egress: Type.Array(Type.String({ pattern: '^([a-z0-9-]+\\.)+[a-z]{2,}$' })),
    resources: Type.Object(
      {
        cpu: Type.String({ pattern: QUANTITY }),
        memory: Type.String({ pattern: QUANTITY }),
        maxInstances: Type.Integer({ minimum: 1 }),
        minInstances: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
    slo: Type.Object({ p95Ms: Type.Number({ exclusiveMinimum: 0 }), errorRate: Type.Number({ minimum: 0, maximum: 1 }) }, { additionalProperties: false }),
    /** Range of the reaction thresholds of this cell's workers (1). */
    threshold: Type.Object({ min: Type.Number({ minimum: 0, maximum: 1 }), max: Type.Number({ minimum: 0, maximum: 1 }) }, { additionalProperties: false }),
    /** AI cells only: a budget is mandatory. */
    budget: Type.Optional(Type.Object({ aiTokensPerDay: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })),
    /**
     * What the cell lets the hive do when it is pressed (protocol 1.14): GET routes whose answers may
     * be up to ttlSeconds old. While the cell's project is on the homeostasis ladder's cache step or
     * higher, its front answers them from a cache. Only the cell's author knows which answers may be
     * stale, so the hive caches nothing the cell has not named here.
     */
    pressure: Type.Optional(
      Type.Object(
        {
          cache: Type.Array(
            Type.Object(
              { route: Type.String({ pattern: PRESSURE_ROUTE }), ttlSeconds: Type.Integer({ minimum: 1, maximum: 300 }) },
              { additionalProperties: false },
            ),
            { maxItems: 32 },
          ),
        },
        { additionalProperties: false },
      ),
    ),
  },
  { additionalProperties: false, $id: 'hive/v1/Cell' },
)
export type CellManifest = Static<typeof CellManifest>

/** The cell name inside its app: `orders` for `letok.orders.v1`. */
export const cellName = (manifest: Pick<CellManifest, 'id'>) => manifest.id.split('.')[1]

/** The major version from the id: 1 for `letok.orders.v1`. */
export const cellMajor = (manifest: Pick<CellManifest, 'id'>) => Number(manifest.id.split('.')[2].slice(1))

/**
 * Rules a schema cannot express. A manifest that breaks one is refused like a malformed one.
 * Returns every problem found, empty for a sound manifest.
 */
export const manifestProblems = (manifest: CellManifest) => {
  const problems: string[] = []
  const [idApp] = manifest.id.split('.')
  const cell = cellName(manifest)
  if (idApp !== manifest.app) problems.push(`id ${manifest.id} does not start with its app ${manifest.app}`)
  for (const { subject } of manifest.emits) {
    if (!subject.startsWith(`app.${manifest.app}.${cell}.`)) problems.push(`emits ${subject}: a cell publishes only app.${manifest.app}.${cell}.*`)
  }
  for (const { subject } of manifest.consumes) {
    if (!/^app\.[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*\.[a-z][a-z0-9_-]*\.v[1-9][0-9]*$/.test(subject)) problems.push(`consumes ${subject}: not a business event topic`)
  }
  if (manifest.class === 'system' && manifest.app !== '_system') problems.push('class system is only for the hive’s own cells (app _system)')
  if (manifest.role === 'ai' && !manifest.budget) problems.push('an ai cell must declare a budget')
  if (manifest.role !== 'ai' && manifest.budget) problems.push('only ai cells have a budget')
  if (manifest.resources.minInstances > manifest.resources.maxInstances) problems.push('resources.minInstances is above maxInstances')
  if (manifest.class === 'core' && manifest.resources.minInstances < 1) problems.push('a core cell keeps at least one instance')
  if (manifest.threshold.min > manifest.threshold.max) problems.push('threshold.min is above threshold.max')
  const tables = manifest.data.tables.map((table) => table.name)
  if (new Set(tables).size !== tables.length) problems.push('a table is listed twice in data.tables')
  return problems
}

/**
 * Whether a new manifest widens the rights of the approved one: more topics, tables, write access,
 * outbound domains, personal data or a bigger budget. Such a change needs the quorum and a person.
 */
export const widensRights = (approved: CellManifest, next: CellManifest) => {
  const subjects = (list: { subject: string }[]) => new Set(list.map((entry) => entry.subject))
  const added = <Item>(before: Set<Item>, after: Set<Item>) => [...after].some((item) => !before.has(item))
  const access = new Map(approved.data.tables.map((table) => [table.name, table.access]))
  return (
    added(subjects(approved.emits), subjects(next.emits)) ||
    added(subjects(approved.consumes), subjects(next.consumes)) ||
    added(new Set(approved.egress), new Set(next.egress)) ||
    next.data.tables.some((table) => !access.has(table.name) || (table.access === 'rw' && access.get(table.name) === 'r')) ||
    (next.data.personalData && !approved.data.personalData) ||
    (next.budget?.aiTokensPerDay ?? 0) > (approved.budget?.aiTokensPerDay ?? 0) ||
    next.resources.maxInstances > approved.resources.maxInstances
  )
}
