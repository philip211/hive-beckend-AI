import { Type, type Static } from 'typebox'
import { defineSystemEvent } from './bus.ts'
import { IndexTrial, PlannerEstimate, StorageSnapshot } from './storage.ts'
import { BackupDrill, BackupRequest, BackupState } from './backup.ts'
import { CellManifest } from './manifest.ts'
import { Plan } from './plan.ts'
import { ThreatLevel } from './stream.ts'
import { ENTRANCE_ERRORS, Platform } from './entrance.ts'

/** Control events of the hive, `hive.sys.<area>.<event>`. They are stored and audited, except vitals. */

/**
 * Lifecycle of a cell: it starts, warms up (readiness, then a canary of 1–5% of traffic), works,
 * drains on shutdown (takes no new work, finishes and acknowledges what it holds). A quarantined
 * cell never comes back: a new instance from the template takes its place.
 */
export const CellState = Type.Enum(['starting', 'warming', 'canary', 'active', 'draining', 'quarantine', 'stopped'])
export type CellState = Static<typeof CellState>

const ISO_TIME = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$'

/** "I am here, here is my manifest." The registry compares it with the approved one. */
export const CellRegistered = defineSystemEvent(
  'cell',
  'register',
  Type.Object({ instance: Type.String({ minLength: 1 }), manifest: CellManifest, startedAt: Type.String({ pattern: ISO_TIME }) }, { additionalProperties: false }),
)

/**
 * The signal vector every active cell publishes every 5 s. Thresholds (1), the dance (2), the
 * tremble (3) and hygiene (9) all read it; the 3D sphere draws it.
 */
export const CellVitals = Type.Object(
  {
    cellId: Type.String({ minLength: 1 }),
    instance: Type.String({ minLength: 1 }),
    state: CellState,
    ts: Type.String({ pattern: ISO_TIME }),
    load: Type.Object({ inFlight: Type.Integer({ minimum: 0 }), capacity: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
    /**
     * The window this vector covers: operations finished in it and the time they took together. A
     * snapshot of inFlight misses short requests; these give the rate and the share of time busy.
     */
    windowMs: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    operations: Type.Optional(Type.Integer({ minimum: 0 })),
    busyMs: Type.Optional(Type.Number({ minimum: 0 })),
    /**
     * A cell that reads the bus: the time its consumers were busy in the window, and the events still
     * waiting for them. A consumer takes one event at a time, so its busy time counts against a
     * capacity of one, not against the requests the cell can serve at once.
     */
    consumerBusyMs: Type.Optional(Type.Number({ minimum: 0 })),
    backlog: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Stimulus for the reaction threshold (1). */
    queueDepth: Type.Number({ minimum: 0 }),
    /** Waiting to hand work over: the tremble (3). */
    handoffWaitMs: Type.Number({ minimum: 0 }),
    /** Length of the dance (2). */
    valuePerMs: Type.Optional(Type.Number({ minimum: 0 })),
    latencyMs: Type.Object({ p50: Type.Number({ minimum: 0 }), p95: Type.Number({ minimum: 0 }), p99: Type.Number({ minimum: 0 }) }, { additionalProperties: false }),
    errorRate: Type.Number({ minimum: 0, maximum: 1 }),
    /** The first sign of an overloaded Node.js process. */
    eventLoopLagMs: Type.Number({ minimum: 0 }),
    memoryMb: Type.Number({ minimum: 0 }),
    aiTokensUsed: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Attempts to step outside the manifest. Must be 0; anything else is a compromise signal. */
    deniedActions: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
)
export type CellVitals = Static<typeof CellVitals>

export const vitalsTopic = (cellId: string) => `hive.sys.cell.vitals.${cellId}`

/** Operations per second over the vector's window; undefined when the cell does not report its window. */
export const vitalsRate = (vitals: CellVitals) =>
  vitals.windowMs && vitals.operations !== undefined ? Math.round((vitals.operations / (vitals.windowMs / 1000)) * 10) / 10 : undefined

/**
 * Load, 0 to 1: the busiest of the in-flight snapshot, the window's average (time busy over time
 * available) and the bus consumers' share of the window. The queen reads it for her thresholds and
 * the sphere draws it, so both see one number.
 */
export const vitalsLoad = (vitals: CellVitals) => {
  const snapshot = vitals.load.inFlight / vitals.load.capacity
  const average = vitals.windowMs && vitals.busyMs !== undefined ? vitals.busyMs / (vitals.windowMs * vitals.load.capacity) : 0
  const consuming = vitals.windowMs && vitals.consumerBusyMs !== undefined ? vitals.consumerBusyMs / vitals.windowMs : 0
  return Math.min(1, Math.max(snapshot, average, consuming))
}

export const CellVitalsReported = defineSystemEvent('cell', 'vitals', CellVitals, (vitals) => vitalsTopic(vitals.cellId))

/** Threat level changed, by the guard or by a person. Holds until changed again. */
export const ThreatLevelChanged = defineSystemEvent(
  'threat',
  'level',
  Type.Object({ level: ThreatLevel, reason: Type.String({ minLength: 1 }), by: Type.Enum(['guard', 'human']) }, { additionalProperties: false }),
)

/** (7) Winter: mantle cells sleep, the SDK reports degraded capabilities. */
export const WinterEntered = defineSystemEvent('winter', 'enter', Type.Object({ reason: Type.String({ minLength: 1 }) }, { additionalProperties: false }))
export const WinterExited = defineSystemEvent('winter', 'exit', Type.Object({ reason: Type.String({ minLength: 1 }) }, { additionalProperties: false }))

/** The queen beats every 5 s; 15 s without a beat and she counts as silent, and a reserve takes over (10). */
export const QUEEN_BEAT_MS = 5_000
export const QUEEN_SILENT_AFTER_MS = 15_000

/** (10) "Control works." Missing for 15 s, the reserve instances elect a new queen. */
export const QueenHeartbeat = defineSystemEvent(
  'queen',
  'heartbeat',
  Type.Object({ leader: Type.String({ minLength: 1 }), term: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
)

/**
 * (6) The homeostasis ladder moved: the cheapest reaction that holds the SLO. The queen decides the
 * step from the cells' p95 against their SLO; reactions on each step are applied by their owners.
 */
export const HomeostasisChanged = defineSystemEvent(
  'homeostasis',
  'step',
  Type.Object(
    {
      /** The hive's step: the highest of its projects'. */
      step: Type.Enum([0, 1, 2, 3, 4]),
      /** The project whose ladder moved; each project has its own (absent from a queen before 2026-12). */
      app: Type.Optional(Type.String({ minLength: 1 })),
      /** Every project above step 0, by app; a project not named is at 0. */
      apps: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.Enum([0, 1, 2, 3, 4]))),
      reason: Type.String({ minLength: 1 }),
      /** The cell furthest from its SLO, and how far: p95 over the SLO's p95. */
      worst: Type.Optional(Type.Object({ cellId: Type.String({ minLength: 1 }), ratio: Type.Number({ minimum: 0 }) }, { additionalProperties: false })),
    },
    { additionalProperties: false },
  ),
)

/** Life of a plan: the queen proposes, the quorum approves or rejects, the orchestrator applies. */
export const PlanProposed = defineSystemEvent('plan', 'proposed', Type.Object({ plan: Plan }, { additionalProperties: false }))
export const PlanApproved = defineSystemEvent(
  'plan',
  'approved',
  Type.Object({ planId: Type.String({ minLength: 1 }), risk: Type.Enum(['A', 'B', 'C']), checks: Type.Array(Type.String()) }, { additionalProperties: false }),
)
export const PlanRejected = defineSystemEvent(
  'plan',
  'rejected',
  Type.Object({ planId: Type.String({ minLength: 1 }), failedCheck: Type.String({ minLength: 1 }), reason: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
)
/**
 * One independent check of the quorum on a plan, as it finishes. Checks run in order and the first
 * that fails rejects the plan, so a voted event is followed by the next check or by the verdict.
 * The first vote names every check the plan will go through: the class the quorum gave it (earned
 * autonomy may make it stricter than the plan's own) decides that, not the plan.
 */
export const QUORUM_CHECKS = ['policy', 'dry-run', 'reviewer', 'canary', 'human'] as const
export const PlanVoted = defineSystemEvent(
  'plan',
  'voted',
  Type.Object(
    {
      planId: Type.String({ minLength: 1 }),
      check: Type.Enum([...QUORUM_CHECKS]),
      passed: Type.Boolean(),
      reason: Type.String({ minLength: 1 }),
      checks: Type.Optional(Type.Array(Type.Enum([...QUORUM_CHECKS]), { minItems: 1 })),
    },
    { additionalProperties: false },
  ),
)
/**
 * The orchestrator applied an approved plan, or tried to: rolledBack means the change did not hold
 * (the new instance never became ready, say) and the rollback ran. reason says what happened, for a person.
 */
export const PlanApplied = defineSystemEvent(
  'plan',
  'applied',
  Type.Object(
    { planId: Type.String({ minLength: 1 }), rolledBack: Type.Boolean(), reason: Type.Optional(Type.String({ minLength: 1 })) },
    { additionalProperties: false },
  ),
)

/**
 * The quorum asks for a canary (classes B and C): the orchestrator tries the change on a small part of
 * the hive and keeps it there until the verdict. For scale-instances, a new instance gets `share` of
 * the requests, or an instance about to leave is taken out of rotation but kept running. windowMs is
 * how long the quorum watches before it votes.
 */
export const PlanCanary = defineSystemEvent(
  'plan',
  'canary',
  Type.Object(
    { planId: Type.String({ minLength: 1 }), share: Type.Number({ exclusiveMinimum: 0, maximum: 1 }), windowMs: Type.Number({ exclusiveMinimum: 0 }) },
    { additionalProperties: false },
  ),
)

/** The orchestrator's answer: the canary runs on `instance` (the one added or held out), or it could not start. */
export const PlanCanaryStarted = defineSystemEvent(
  'plan',
  'canary-started',
  Type.Object(
    { planId: Type.String({ minLength: 1 }), started: Type.Boolean(), instance: Type.Optional(Type.String({ minLength: 1 })), reason: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
)

/**
 * A person's decision on a class C plan, from the console. Only hive.stream may publish it, and only
 * for a dashboard allowed to control the hive; `by` says where the decision came from.
 */
export const PlanHumanDecided = defineSystemEvent(
  'plan',
  'human',
  Type.Object(
    { planId: Type.String({ minLength: 1 }), decision: Type.Enum(['approve', 'reject']), by: Type.String({ minLength: 1 }) },
    { additionalProperties: false },
  ),
)

/**
 * The canary of a storage plan (1.9): the orchestrator tried the index on a masked copy and reports what
 * it measured; the quorum judges it. `measured` is missing when the trial could not run, and `reason` says why.
 * `planner` (1.11) is the hypothetical index asked first: when the planner would not take the index,
 * nothing is copied and `measured` is missing. It is missing too where the database has no HypoPG.
 */
export const PlanTrialed = defineSystemEvent(
  'plan',
  'trialed',
  Type.Object(
    { planId: Type.String({ minLength: 1 }), ran: Type.Boolean(), reason: Type.String({ minLength: 1 }), measured: Type.Optional(IndexTrial), planner: Type.Optional(PlannerEstimate) },
    { additionalProperties: false },
  ),
)

/**
 * The quorum asks the orchestrator to undo an applied plan whose effect was not there (1.11): the
 * forecast check found an index the reads do not take, or one that did not make them even twice as
 * fast. The plan's own rollback is what runs, so nothing is undone that the plan did not do.
 */
export const PlanRevert = defineSystemEvent(
  'plan',
  'revert',
  Type.Object({ planId: Type.String({ minLength: 1 }), reason: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
)

/** The orchestrator's answer: the rollback ran (reverted), or why it did not. */
export const PlanReverted = defineSystemEvent(
  'plan',
  'reverted',
  Type.Object({ planId: Type.String({ minLength: 1 }), reverted: Type.Boolean(), reason: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
)

/**
 * Earned autonomy: once a plan's forecast was due, the quorum measured what really happened. The share
 * of forecasts that came true decides how much the hive trusts the queen's next plans.
 */
export const PlanVerified = defineSystemEvent(
  'plan',
  'verified',
  Type.Object(
    {
      planId: Type.String({ minLength: 1 }),
      metric: Type.String({ minLength: 1 }),
      expected: Type.Number(),
      actual: Type.Number(),
      cameTrue: Type.Boolean(),
      reason: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
)

/**
 * The storage collector's reading of one app's database (ADR-0009). Kept two days in its own stream:
 * the advisor compares a snapshot with one from up to an hour earlier, and nothing needs older ones.
 */
export const StorageSnapshotReported = defineSystemEvent('storage', 'snapshot', StorageSnapshot, (snapshot) => `hive.sys.storage.snapshot.${snapshot.app}`)
export const STORAGE_TOPICS = ['hive.sys.storage.>']

/** The keeper's state of the backups, every 30 s; only the latest is kept. */
export const BackupStateReported = defineSystemEvent('backup', 'state', BackupState)
/** A restore drill and what it found: kept a year with the audit, so the console shows the history. */
export const BackupDrilled = defineSystemEvent('backup', 'drill', BackupDrill)
/** A person's request from the console: back up, drill, restore a copy, remove it. Audited. */
export const BackupRequested = defineSystemEvent('backup', 'request', BackupRequest)

/**
 * What an app asked of its quota in the last window, as the orchestrator's fronts counted it: requests
 * let through and refused over quotas.rpsApp. Every 5 s per app; only the latest is kept. The queen
 * reads it to see an app pressed against its quota, the quorum to check her plan against a fresh one.
 */
export const QuotaUsage = Type.Object(
  {
    app: Type.String({ minLength: 1 }),
    windowMs: Type.Number({ exclusiveMinimum: 0 }),
    admitted: Type.Integer({ minimum: 0 }),
    refused: Type.Integer({ minimum: 0 }),
    /**
     * Turned away within the quota (1.14): the cell was full, and letting more in would break its SLO.
     * Not a sign the quota is too low, so a quota plan never rests on it; a sign the cell needs capacity.
     */
    shed: Type.Optional(Type.Integer({ minimum: 0 })),
    /** `shed` by cell id: which cell's front was full. */
    shedBy: Type.Optional(Type.Record(Type.String({ minLength: 1 }), Type.Integer({ minimum: 0 }))),
    /** The quota the fronts held in this window. */
    rpsApp: Type.Integer({ minimum: 1 }),
    ts: Type.String({ pattern: ISO_TIME }),
  },
  { additionalProperties: false },
)
export type QuotaUsage = Static<typeof QuotaUsage>

/**
 * A cell is pressed when its front turns away at least this many requests a second to keep its SLO
 * (1.14): demand it cannot serve in time, whatever its load says. The queen climbs the ladder and adds
 * an instance on it; the quorum takes it as the reading that confirms such a plan.
 */
export const SHED_PRESSED_PER_S = 1

/** Requests a second one cell's front turned away in one report. */
export const shedRate = (usage: Pick<QuotaUsage, 'shedBy' | 'windowMs'>, cellId: string) => (usage.shedBy?.[cellId] ?? 0) / (usage.windowMs / 1000)
export const QuotaUsageReported = defineSystemEvent('quota', 'usage', QuotaUsage, (usage) => `hive.sys.quota.usage.${usage.app}`)

/**
 * Who comes to an app through the entrance, every 10 s per app; only the latest is kept. Hellos and
 * refusals in the window, sessions alive now (a hello in the last 10 minutes) and over 7 days, and each
 * frontend version against the app's contract (the compatibility guard): `breaks` names what a version
 * would no longer find. The console shows it on the project's page; the guardian can read the refusals.
 */
export const EntranceClientVersion = Type.Object(
  {
    platform: Platform,
    sdkVersion: Type.String({ minLength: 1, maxLength: 32 }),
    appVersion: Type.String({ minLength: 1, maxLength: 64 }),
    /** Empty when the frontend was built without codegen. */
    contractHash: Type.String({ maxLength: 64 }),
    sessions: Type.Integer({ minimum: 0 }),
    active: Type.Integer({ minimum: 0 }),
    lastSeen: Type.String({ pattern: ISO_TIME }),
    status: Type.Enum(['current', 'compatible', 'breaks', 'unknown']),
    /** What this version uses that the contract no longer has, for a person to read. */
    breaks: Type.Array(Type.String({ maxLength: 300 }), { maxItems: 20 }),
  },
  { additionalProperties: false },
)
export type EntranceClientVersion = Static<typeof EntranceClientVersion>

export const EntranceClients = Type.Object(
  {
    app: Type.String({ minLength: 1 }),
    windowMs: Type.Number({ exclusiveMinimum: 0 }),
    hellos: Type.Integer({ minimum: 0 }),
    /** Hellos that continued a session (resumeFrom) instead of starting one. */
    resumed: Type.Integer({ minimum: 0 }),
    /** Refused hellos of this app in the window, by reason. */
    refused: Type.Record(Type.String({ pattern: `^(${ENTRANCE_ERRORS.join('|')})$` }), Type.Integer({ minimum: 1 })),
    active: Type.Integer({ minimum: 0 }),
    sessions: Type.Integer({ minimum: 0 }),
    /** The app's contract hash now. */
    contract: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    /** The most used versions over 7 days, broken ones first; at most 20. */
    versions: Type.Array(EntranceClientVersion, { maxItems: 20 }),
    ts: Type.String({ pattern: ISO_TIME }),
  },
  { additionalProperties: false },
)
export type EntranceClients = Static<typeof EntranceClients>
export const EntranceClientsReported = defineSystemEvent('entrance', 'clients', EntranceClients, (report) => `hive.sys.entrance.clients.${report.app}`)

export const SYSTEM_EVENTS = [
  CellRegistered,
  CellVitalsReported,
  ThreatLevelChanged,
  WinterEntered,
  WinterExited,
  QueenHeartbeat,
  HomeostasisChanged,
  PlanProposed,
  PlanVoted,
  PlanApproved,
  PlanRejected,
  PlanApplied,
  PlanCanary,
  PlanCanaryStarted,
  PlanTrialed,
  PlanHumanDecided,
  PlanVerified,
  PlanRevert,
  PlanReverted,
  StorageSnapshotReported,
  BackupStateReported,
  BackupDrilled,
  BackupRequested,
  QuotaUsageReported,
  EntranceClientsReported,
]


/** Control topics that are stored for a year for the audit. Vitals and heartbeats only keep the latest. */
export const AUDITED_SYSTEM_TOPICS = ['hive.sys.cell.register', 'hive.sys.threat.>', 'hive.sys.winter.>', 'hive.sys.homeostasis.>', 'hive.sys.plan.>', 'hive.sys.backup.drill', 'hive.sys.backup.request', 'hive.sys.guard.>']
export const LATEST_ONLY_SYSTEM_TOPICS = ['hive.sys.cell.vitals.>', 'hive.sys.queen.heartbeat', 'hive.sys.backup.state', 'hive.sys.quota.usage.>', 'hive.sys.entrance.clients.>', 'hive.sys.rules.>', 'hive.sys.routing.>']
