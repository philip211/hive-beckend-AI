import { Type, type Static, type TSchema } from 'typebox'
import { PROTOCOL_VERSION } from './version.ts'

/**
 * The hive.stream contract: what the backend tells the dashboard. Each schema here is the one source of
 * the TypeScript type (Static), the runtime check (validate.ts) and the JSON Schema file (npm run build).
 * Names follow the architecture document; the number in brackets is the mechanism from its catalogue.
 *
 * Every message has two views of one definition:
 * - the reader's: fields added in 1.1 are optional, so a dashboard still reads a 1.0 stream;
 * - the publisher's (PUBLISHED_STREAM_MESSAGES): what a 1.1 server must send, with no field left undescribed.
 */

const closed = { additionalProperties: false } as const
const share = () => Type.Number({ minimum: 0, maximum: 1 })
const timestamp = () => Type.Number({ minimum: 0 })
const nonEmpty = () => Type.String({ minLength: 1 })

/**
 * - active / idle: working above or below its reaction threshold
 * - error: failing requests
 * - offline: not reachable
 * - quarantine: taken off traffic by hygiene, logs kept for analysis (9)
 * - asleep: a mantle cell put to sleep by winter mode; its tasks wait in the queue (7)
 */
export const CellStatus = Type.Enum(['idle', 'active', 'error', 'offline', 'quarantine', 'asleep'])
export type CellStatus = Static<typeof CellStatus>

/** Priority class (7): core always works, mantle sleeps in winter. */
export const CellTier = Type.Enum(['core', 'mantle'])
export type CellTier = Static<typeof CellTier>

/** Rollout stage of a new cell version (1): test traffic, part of real traffic, all of it. */
export const RolloutStage = Type.Enum(['canary', 'partial', 'full'])
export type RolloutStage = Static<typeof RolloutStage>

const cellFields = {
  /** Service the cell belongs to, e.g. "auth" or "orders". */
  name: Type.String(),
  group: Type.String(),
  status: CellStatus,
  /** Load from 0 to 1. */
  load: share(),
  tier: CellTier,
  /** "Brood" cells (payments, auth, user data) are held to a stricter SLO (6). */
  brood: Type.Boolean(),
  /** Application the instance currently serves; instances move between apps on the dance floor (2). */
  app: Type.Optional(Type.String()),
  /** Requests per second. */
  rps: Type.Optional(Type.Number({ minimum: 0 })),
  /** The worker's own reaction threshold on queue depth, 0 to 1 (1). */
  threshold: Type.Optional(share()),
  /** Current queue depth, 0 to 1, on the same scale as the threshold (1). */
  queueDepth: Type.Optional(share()),
  /** Time a producer waits to hand work to this cell, in ms (3). */
  handoffWaitMs: Type.Optional(Type.Number({ minimum: 0 })),
  /** True while handoff wait is above its limit: the tremble dance (3). */
  trembling: Type.Optional(Type.Boolean()),
  version: Type.Optional(Type.String()),
  stage: Type.Optional(RolloutStage),
  /** Set when hygiene recreated the cell from its template (9). */
  respawnedAt: Type.Optional(timestamp()),
  updatedAt: timestamp(),
}

/** One backend cell of the hive, as the stream reports it. */
export const HiveCell = Type.Object({ id: nonEmpty(), ...cellFields }, closed)
export type HiveCell = Static<typeof HiveCell>

/** Changed fields of one cell; an unknown id adds the cell. */
export const CellUpdate = Type.Object({ id: nonEmpty(), ...Type.Partial(Type.Object(cellFields)).properties }, closed)
export type CellUpdate = Static<typeof CellUpdate>

export const ThreatLevel = Type.Enum([0, 1, 2, 3])
export type ThreatLevel = Static<typeof ThreatLevel>

/**
 * Homeostasis ladder (6), from cheapest to most expensive reaction:
 * 0 holding the SLO, 1 cache, 2 more instances, 3 degraded answers, 4 shedding background load.
 */
export const LadderStep = Type.Enum([0, 1, 2, 3, 4])
export type LadderStep = Static<typeof LadderStep>

export const QueenState = Type.Object(
  {
    /** alive: heartbeat on time; silent: heartbeat missing; electing: reserves are choosing a leader (10). */
    state: Type.Enum(['alive', 'silent', 'electing']),
    leader: Type.String(),
    candidates: Type.Optional(Type.Array(Type.String())),
    lastHeartbeatAt: timestamp(),
  },
  closed,
)
export type QueenState = Static<typeof QueenState>

export const QuorumCheckKey = Type.Enum(['policy', 'dry-run', 'reviewer', 'canary'])
export type QuorumCheckKey = Static<typeof QuorumCheckKey>
export const QuorumCheckState = Type.Enum(['pending', 'running', 'passed', 'failed'])
export type QuorumCheckState = Static<typeof QuorumCheckState>

/** A plan from the queen, applied only once every independent check passes (5). */
export const QuorumPlan = Type.Object(
  {
    id: nonEmpty(),
    title: nonEmpty(),
    reason: Type.Optional(Type.String()),
    checks: Type.Array(Type.Object({ key: QuorumCheckKey, state: QuorumCheckState }, closed)),
    status: Type.Enum(['voting', 'approved', 'rejected']),
    proposedAt: timestamp(),
    /**
     * A competing plan with a close score. Cross-inhibition (4): the first to reach quorum wins,
     * the other is stopped, so the hive never flaps between two configurations.
     */
    rival: Type.Optional(Type.Object({ title: nonEmpty(), state: Type.Enum(['voting', 'stopped']) }, closed)),
  },
  closed,
)
export type QuorumPlan = Static<typeof QuorumPlan>

/** One application on the dance floor (2): how many instances serve it and how long its dance is. */
export const AppFloor = Type.Object(
  {
    name: nonEmpty(),
    instances: Type.Integer({ minimum: 0 }),
    /** Value-to-latency ratio, 0 to 1: free instances join the app with the longest dance. */
    dance: share(),
    /** Set once the app has swarmed into its own hive (12). */
    ownHive: Type.Optional(Type.Boolean()),
  },
  closed,
)
export type AppFloor = Static<typeof AppFloor>

/** Circuit breaker on an external dependency (4): a failing path is cut and traffic takes the fallback. */
export const Breaker = Type.Object({ name: nonEmpty(), state: Type.Enum(['closed', 'open', 'half-open']), fallback: Type.String() }, closed)
export type Breaker = Static<typeof Breaker>

/** Swarming (12): an app that outgrew the shared hive moves into its own. */
export const Swarm = Type.Object(
  {
    app: nonEmpty(),
    stage: Type.Enum(['migrating', 'settled']),
    /** Share of the app's data and traffic already moved, 0 to 1. */
    progress: share(),
    cells: Type.Integer({ minimum: 0 }),
  },
  closed,
)
export type Swarm = Static<typeof Swarm>

/** Hive-wide state. */
export const HiveState = Type.Object(
  {
    /** summer: strict division of labour; winter: survival mode, core only (7). */
    mode: Type.Enum(['summer', 'winter']),
    /** 0 calm … 3 attack, from anomalies; 2+ turns on step-up checks at the entrance (8). */
    threat: ThreatLevel,
    ladder: LadderStep,
    queen: QueenState,
    plan: Type.Union([QuorumPlan, Type.Null()]),
    apps: Type.Array(AppFloor),
    breakers: Type.Array(Breaker),
    swarm: Type.Union([Swarm, Type.Null()]),
  },
  closed,
)
export type HiveState = Static<typeof HiveState>

/**
 * Discrete signals from the bus. Each maps to a subject:
 * tremble ← hive.tremble.<cell>, alarm ← hive.alarm, queen-heartbeat ← hive.queen.heartbeat.
 */
export const SIGNAL_KINDS = [
  'tremble',
  'alarm',
  'quarantine',
  'respawn',
  'promoted',
  'queen-heartbeat',
  'queen-silent',
  'queen-elected',
  'winter',
  'spring',
  'plan-proposed',
  'plan-approved',
  'plan-rejected',
  'stop-signal',
  'dance',
  'breaker-open',
  'breaker-closed',
  'swarm-started',
  'swarm-settled',
] as const
export const SignalKind = Type.Enum([...SIGNAL_KINDS])
export type SignalKind = (typeof SIGNAL_KINDS)[number]

const EventId = Type.String({ pattern: '^[0-9a-f]{16}$' })
const TraceId = Type.String({ pattern: '^[0-9a-f]{32}$' })

const signalFields = {
  kind: SignalKind,
  cellId: Type.Optional(nonEmpty()),
  /** Cells the signal reaches, e.g. the instances a dance recruited (2). */
  cellIds: Type.Optional(Type.Array(nonEmpty())),
  at: timestamp(),
  /** Short human detail, e.g. the new stage or threat level. */
  detail: Type.Optional(Type.String()),
  /** Why the hive did this, with the numbers behind it, e.g. "ожидание передачи 840 мс при пороге 500 мс" (1.1). */
  cause: Type.Optional(nonEmpty()),
}

/** A signal as a dashboard reads it: id and traceId came in 1.1, so a 1.0 stream lacks them. */
export const HiveSignal = Type.Object(
  {
    /** Event id, unique per event (1.1). Delivery is at least once: a repeat with a seen id is ignored. */
    id: Type.Optional(EventId),
    /** Shared by every event of one chain of decisions, from the cause to the last reaction (1.1). */
    traceId: Type.Optional(TraceId),
    ...signalFields,
  },
  closed,
)
export type HiveSignal = Static<typeof HiveSignal>

/** A chapter of a scripted scenario: the moment one mechanism starts playing. */
export const ScenarioChapter = Type.Object(
  {
    /** Second of the cycle. */
    at: Type.Number({ minimum: 0 }),
    /** Mechanism numbers from the architecture document. */
    mechanisms: Type.Array(Type.Integer({ minimum: 1, maximum: 12 })),
    title: nonEmpty(),
  },
  closed,
)
export type ScenarioChapter = Static<typeof ScenarioChapter>

/**
 * Where a scripted scenario is. Only a simulator sends it; a production hive never does,
 * and the dashboard shows the timeline only while it receives this.
 */
export const ScenarioState = Type.Object(
  {
    cycleSeconds: Type.Number({ exclusiveMinimum: 0 }),
    second: Type.Number({ minimum: 0 }),
    chapters: Type.Array(ScenarioChapter),
    /** Whether this stream accepts jump commands from the dashboard. */
    controllable: Type.Boolean(),
  },
  closed,
)
export type ScenarioState = Static<typeof ScenarioState>

const message = <Shape extends Record<string, TSchema>>(type: string, fields: Shape) =>
  Type.Object({ type: Type.Literal(type), ...fields }, { ...closed, $id: `hive.stream/${type}@${PROTOCOL_VERSION}` })

/**
 * Messages from hive.stream, as a dashboard reads them.
 * - snapshot: the full list of cells (and optionally hive state); replaces everything known.
 * - update: changed fields of some cells.
 * - remove: cells that left the hive.
 * - hive: changed hive-wide fields.
 * - signal: one event from the bus.
 * - scenario: position in a scripted scenario (simulators only).
 */
export const SnapshotMessage = Type.Object(
  {
    type: Type.Literal('snapshot'),
    cells: Type.Array(HiveCell),
    hive: Type.Optional(HiveState),
    /** Contract version, semver (1.1). */
    protocol: Type.Optional(Type.String()),
  },
  closed,
)
export const UpdateMessage = Type.Object({ type: Type.Literal('update'), cells: Type.Array(CellUpdate) }, closed)
export const RemoveMessage = Type.Object({ type: Type.Literal('remove'), ids: Type.Array(nonEmpty()) }, closed)
export const HiveStateMessage = Type.Object({ type: Type.Literal('hive'), state: Type.Partial(HiveState) }, closed)
export const SignalMessage = Type.Object({ type: Type.Literal('signal'), signal: HiveSignal }, closed)
export const ScenarioMessage = Type.Object({ type: Type.Literal('scenario'), scenario: ScenarioState }, closed)

export const HiveMessage = Type.Union([SnapshotMessage, UpdateMessage, RemoveMessage, HiveStateMessage, SignalMessage, ScenarioMessage])
export type HiveMessage = Static<typeof HiveMessage>

/** The one thing a dashboard may send back, and only to a simulator: play the scenario from a moment. */
export const ControlCommand = Type.Object({ type: Type.Literal('jump'), at: Type.Number() }, closed)
export type ControlCommand = Static<typeof ControlCommand>

/**
 * What a 1.1 server must publish, one schema per message type. Stricter than the reader's view:
 * the snapshot names its version and every signal carries its id and trace.
 */
export const PUBLISHED_STREAM_MESSAGES: Record<HiveMessage['type'], TSchema> = {
  snapshot: message('snapshot', {
    cells: Type.Array(HiveCell),
    hive: Type.Optional(HiveState),
    protocol: Type.Literal(PROTOCOL_VERSION),
  }),
  update: message('update', { cells: Type.Array(CellUpdate) }),
  remove: message('remove', { ids: Type.Array(nonEmpty()) }),
  hive: message('hive', { state: Type.Partial(HiveState) }),
  signal: message('signal', { signal: Type.Object({ id: EventId, traceId: TraceId, ...signalFields }, closed) }),
  scenario: message('scenario', { scenario: ScenarioState }),
}
