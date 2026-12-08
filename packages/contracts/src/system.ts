import { Type, type Static } from 'typebox'
import { defineSystemEvent } from './bus.ts'
import { CellManifest } from './manifest.ts'
import { Plan } from './plan.ts'
import { ThreatLevel } from './stream.ts'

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

/** (10) "Control works." Missing for 15 s, the reserve instances elect a new queen. */
export const QueenHeartbeat = defineSystemEvent(
  'queen',
  'heartbeat',
  Type.Object({ leader: Type.String({ minLength: 1 }), term: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }),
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
export const PlanApplied = defineSystemEvent(
  'plan',
  'applied',
  Type.Object({ planId: Type.String({ minLength: 1 }), rolledBack: Type.Boolean() }, { additionalProperties: false }),
)

export const SYSTEM_EVENTS = [CellRegistered, CellVitalsReported, ThreatLevelChanged, WinterEntered, WinterExited, QueenHeartbeat, PlanProposed, PlanApproved, PlanRejected, PlanApplied]

/** Control topics that are stored for a year for the audit. Vitals and heartbeats only keep the latest. */
export const AUDITED_SYSTEM_TOPICS = ['hive.sys.cell.register', 'hive.sys.threat.>', 'hive.sys.winter.>', 'hive.sys.plan.>']
export const LATEST_ONLY_SYSTEM_TOPICS = ['hive.sys.cell.vitals.>', 'hive.sys.queen.heartbeat']
