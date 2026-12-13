import { Type, type Static } from 'typebox'
import { defineSystemEvent } from './bus.ts'

/**
 * Pollen (ADR-0010): what every request leaves behind for the hive to read, off its path.
 *
 * The door (a cell's front, or the entrance on the direct path) stamps each request with a marker:
 * app, cell, route, the caller's key and a trace id, signed with the hive's secret (HMAC). A marker a
 * client sent is wiped first, so nobody outside forges "trusted pollen". The door and each instance count
 * what passed, by route and key, and every POLLEN_EVERY_MS send a summary on core NATS: no storage, no
 * acknowledgement, a lost summary is a lost five seconds of statistics and nothing else. Errors, slow,
 * suspicious and refused requests are kept as traces in full; ordinary ones only as a sample.
 *
 * The guard (apps/guard) reads the summaries, learns each route's and key's usual and raises anomalies
 * (hive.sys.guard.anomaly). From 1.16 it also sets targeted rules on the doors (RuleBook): the one who
 * misbehaves is limited, not everyone. From 1.17 the orchestrator publishes each cell's routing table
 * (CellRouting), and the entrance serves a cell's HTTP directly from it, with the orchestrator out of the path.
 */

export const POLLEN_HEADER = 'x-hive-pollen'
/** The caller's key as the caller states it; with none, the door counts the caller by address. */
export const KEY_HEADER = 'x-hive-key'
export const TRACEPARENT_HEADER = 'traceparent'
export const POLLEN_EVERY_MS = 5_000
/** Keys named one by one in a summary line, the busiest; the rest are folded into key `*`. */
export const POLLEN_TOP_KEYS = 20
/** Traces kept in full in one summary. */
export const POLLEN_TRACES = 20

const ID_SEGMENT = /^(?:[0-9a-f]{8,}(?:-[0-9a-f]{4,})*|\d+)$/i

/** `GET /orders/:id` for GET /orders/3f0c…?x=1: ids folded, the query dropped. */
export const routeKey = (method: string | undefined, url: string | undefined) => {
  const path = (url ?? '/').split('?')[0]!
  return `${method ?? 'GET'} ${path
    .split('/')
    .map((segment) => (ID_SEGMENT.test(segment) ? ':id' : segment))
    .join('/')}`
}

export const pollenTopic = (app: string, cell: string) => `hive.sys.pollen.${app}.${cell}`
export const rulesTopic = (app: string) => `hive.sys.rules.${app}`
export const routingTopic = (app: string, cell: string) => `hive.sys.routing.${app}.${cell}`

const ISO_TIME = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$'
const Name = Type.String({ pattern: '^[a-z][a-z0-9-]*$' })
const Count = Type.Integer({ minimum: 0 })
const Ms = Type.Number({ minimum: 0 })

/** What the door says about a request, signed: cells and the guard trust these fields only with the signature. */
export const PollenMarker = Type.Object(
  {
    app: Name,
    cell: Name,
    route: Type.String({ minLength: 1 }),
    key: Type.String({ minLength: 1, maxLength: 128 }),
    trace: Type.String({ pattern: '^[0-9a-f]{32}$' }),
    at: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
)
export type PollenMarker = Static<typeof PollenMarker>

/** One route and key over a summary's window. Status classes are the cell's answers; `refused` the door's own. */
export const PollenLine = Type.Object(
  {
    route: Type.String({ minLength: 1 }),
    key: Type.String({ minLength: 1 }),
    requests: Count,
    /** 5xx the cell gave (not the door's 503). */
    errors: Count,
    notFound: Count,
    /** 401 and 403. */
    denied: Count,
    /** Answered by the door itself: 429 over a quota or a rule, 503 to keep the SLO, 403 by a rule. */
    refused: Count,
    /** Of those refused, the ones the fuse turned away to keep the SLO (503): the cell is full. */
    shed: Count,
    cached: Count,
    /** Rows the database gave back while answering (instances only; the door does not see them). */
    rows: Count,
    p50Ms: Ms,
    p95Ms: Ms,
    maxMs: Ms,
  },
  { additionalProperties: false },
)
export type PollenLine = Static<typeof PollenLine>

export const TraceReason = Type.Enum(['error', 'slow', 'suspicious', 'refused', 'sample'])
export type TraceReason = Static<typeof TraceReason>

export const PollenTrace = Type.Object(
  {
    trace: Type.String({ pattern: '^[0-9a-f]{32}$' }),
    route: Type.String({ minLength: 1 }),
    key: Type.String({ minLength: 1 }),
    status: Type.Integer({ minimum: 0 }),
    ms: Ms,
    rows: Type.Optional(Count),
    at: Type.String({ pattern: ISO_TIME }),
    why: TraceReason,
  },
  { additionalProperties: false },
)
export type PollenTrace = Static<typeof PollenTrace>

export const PollenSummary = Type.Object(
  {
    app: Name,
    cell: Name,
    source: Type.Enum(['door', 'instance']),
    /** The instance id, or the door's name (`front`, `entrance`). */
    from: Type.String({ minLength: 1 }),
    windowMs: Type.Integer({ minimum: 1 }),
    ts: Type.String({ pattern: ISO_TIME }),
    lines: Type.Array(PollenLine),
    traces: Type.Array(PollenTrace, { maxItems: POLLEN_TRACES }),
    /** Requests that reached an instance without a valid marker: past the door, or a forged one. */
    unsigned: Count,
  },
  { additionalProperties: false },
)
export type PollenSummary = Static<typeof PollenSummary>

export const PollenReported = defineSystemEvent('pollen', 'summary', PollenSummary, (summary) => pollenTopic(summary.app, summary.cell))

/** What the guard can tell from pollen. */
export const AnomalyKind = Type.Enum(['enumeration', 'error-spike', 'heavy-read', 'slowdown', 'flood'])
export type AnomalyKind = Static<typeof AnomalyKind>

export const RuleAction = Type.Enum(['limit', 'block'])
export type RuleAction = Static<typeof RuleAction>

/**
 * A targeted rule on the doors: a key (and optionally a route) is limited to `perSecond` or blocked,
 * until `until`. Light rules (a limit, or a block of at most RULE_LIGHT_SECONDS) the guard sets by itself;
 * a heavier one is a person's (npm run hive -- rules).
 */
export const GuardRule = Type.Object(
  {
    id: Type.String({ pattern: '^[a-z0-9-]+$' }),
    app: Name,
    cell: Type.Optional(Name),
    key: Type.String({ minLength: 1, maxLength: 128 }),
    route: Type.Optional(Type.String({ minLength: 1 })),
    action: RuleAction,
    perSecond: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    until: Type.String({ pattern: ISO_TIME }),
    reason: Type.String({ minLength: 1 }),
    by: Type.Enum(['guard', 'human']),
    anomaly: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
)
export type GuardRule = Static<typeof GuardRule>
export const RULE_LIGHT_SECONDS = 15 * 60

export const GuardAnomaly = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    app: Name,
    cell: Name,
    kind: AnomalyKind,
    route: Type.Optional(Type.String()),
    key: Type.Optional(Type.String()),
    severity: Type.Enum(['low', 'high']),
    observed: Type.Number(),
    usual: Type.Union([Type.Number(), Type.Null()]),
    explanation: Type.String({ minLength: 1 }),
    traces: Type.Array(Type.String()),
    /** What the guard did about it: a rule it set, or nothing (observation only, or a person's to decide). */
    rule: Type.Optional(Type.String()),
  },
  { additionalProperties: false },
)
export type GuardAnomaly = Static<typeof GuardAnomaly>

export const GuardAnomalyRaised = defineSystemEvent('guard', 'anomaly', GuardAnomaly)
export const GuardRuleSet = defineSystemEvent('guard', 'rule-set', GuardRule)
export const GuardRuleCleared = defineSystemEvent(
  'guard',
  'rule-cleared',
  Type.Object({ id: Type.String(), app: Name, reason: Type.String({ minLength: 1 }), by: Type.Enum(['guard', 'human']) }, { additionalProperties: false }),
)

/** Every rule of one app now, sent on each change and every 5 s; only the latest is kept (HIVE_VITALS). */
export const RuleBook = Type.Object({ app: Name, rules: Type.Array(GuardRule), ts: Type.String({ pattern: ISO_TIME }) }, { additionalProperties: false })
export type RuleBook = Static<typeof RuleBook>
export const RulesPublished = defineSystemEvent('rules', 'book', RuleBook, (book) => rulesTopic(book.app))

/**
 * Where one cell's requests go now, as its orchestrator sees it: the instances that take requests, a
 * canary with its share, the routes cached (by a plan or the pressure ladder) and the SLO the door keeps.
 */
export const CellRouting = Type.Object(
  {
    app: Name,
    cell: Name,
    cellId: Type.String({ minLength: 1 }),
    sloMs: Type.Number({ exclusiveMinimum: 0 }),
    host: Type.String({ minLength: 1 }),
    instances: Type.Array(Type.Integer({ minimum: 1, maximum: 65535 })),
    canary: Type.Optional(Type.Object({ port: Type.Integer({ minimum: 1, maximum: 65535 }), share: Type.Number({ exclusiveMinimum: 0, maximum: 1 }) }, { additionalProperties: false })),
    cache: Type.Array(Type.Object({ route: Type.String({ minLength: 1 }), ttlSeconds: Type.Integer({ minimum: 1 }) }, { additionalProperties: false })),
    ts: Type.String({ pattern: ISO_TIME }),
  },
  { additionalProperties: false },
)
export type CellRouting = Static<typeof CellRouting>
export const RoutingPublished = defineSystemEvent('routing', 'cell', CellRouting, (routing) => routingTopic(routing.app, routing.cell))
