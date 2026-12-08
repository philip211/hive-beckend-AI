/**
 * The hive.stream contract: what the backend tells the dashboard.
 * Names follow the architecture document; the number in brackets is the mechanism from its catalogue.
 */

/**
 * - active / idle: working above or below its reaction threshold
 * - error: failing requests
 * - offline: not reachable
 * - quarantine: taken off traffic by hygiene, logs kept for analysis (9)
 * - asleep: a mantle cell put to sleep by winter mode; its tasks wait in the queue (7)
 */
export type CellStatus = 'idle' | 'active' | 'error' | 'offline' | 'quarantine' | 'asleep'

/** Priority class (7): core always works, mantle sleeps in winter. */
export type CellTier = 'core' | 'mantle'

/** Rollout stage of a new cell version (1): test traffic, part of real traffic, all of it. */
export type RolloutStage = 'canary' | 'partial' | 'full'

/** One backend cell of the hive, as the stream reports it. */
export type HiveCell = {
  id: string
  name: string
  /** Service the cell belongs to, e.g. "auth" or "orders". */
  group: string
  status: CellStatus
  /** Load from 0 to 1. */
  load: number
  tier: CellTier
  /** "Brood" cells (payments, auth, user data) are held to a stricter SLO (6). */
  brood: boolean
  /** Application the instance currently serves; instances move between apps on the dance floor (2). */
  app?: string
  /** Requests per second. */
  rps?: number
  /** The worker's own reaction threshold on queue depth, 0 to 1 (1). */
  threshold?: number
  /** Current queue depth, 0 to 1, on the same scale as the threshold (1). */
  queueDepth?: number
  /** Time a producer waits to hand work to this cell, in ms (3). */
  handoffWaitMs?: number
  /** True while handoff wait is above its limit: the tremble dance (3). */
  trembling?: boolean
  version?: string
  stage?: RolloutStage
  /** Set when hygiene recreated the cell from its template (9). */
  respawnedAt?: number
  updatedAt: number
}

export type CellUpdate = Pick<HiveCell, 'id'> & Partial<Omit<HiveCell, 'id'>>

export type ThreatLevel = 0 | 1 | 2 | 3

/**
 * Homeostasis ladder (6), from cheapest to most expensive reaction:
 * 0 holding the SLO, 1 cache, 2 more instances, 3 degraded answers, 4 shedding background load.
 */
export type LadderStep = 0 | 1 | 2 | 3 | 4

export type QueenState = {
  /** alive: heartbeat on time; silent: heartbeat missing; electing: reserves are choosing a leader (10). */
  state: 'alive' | 'silent' | 'electing'
  leader: string
  candidates?: string[]
  lastHeartbeatAt: number
}

export type QuorumCheckKey = 'policy' | 'dry-run' | 'reviewer' | 'canary'
export type QuorumCheckState = 'pending' | 'running' | 'passed' | 'failed'

/** A plan from the queen, applied only once every independent check passes (5). */
export type QuorumPlan = {
  id: string
  title: string
  reason?: string
  checks: { key: QuorumCheckKey; state: QuorumCheckState }[]
  status: 'voting' | 'approved' | 'rejected'
  proposedAt: number
  /**
   * A competing plan with a close score. Cross-inhibition (4): the first to reach quorum wins,
   * the other is stopped, so the hive never flaps between two configurations.
   */
  rival?: { title: string; state: 'voting' | 'stopped' }
}

/** One application on the dance floor (2): how many instances serve it and how long its dance is. */
export type AppFloor = {
  name: string
  instances: number
  /** Value-to-latency ratio, 0 to 1: free instances join the app with the longest dance. */
  dance: number
  /** Set once the app has swarmed into its own hive (12). */
  ownHive?: boolean
}

/** Circuit breaker on an external dependency (4): a failing path is cut and traffic takes the fallback. */
export type Breaker = {
  name: string
  state: 'closed' | 'open' | 'half-open'
  fallback: string
}

/** Swarming (12): an app that outgrew the shared hive moves into its own. */
export type Swarm = {
  app: string
  stage: 'migrating' | 'settled'
  /** Share of the app's data and traffic already moved, 0 to 1. */
  progress: number
  cells: number
}

/** Hive-wide state. */
export type HiveState = {
  /** summer: strict division of labour; winter: survival mode, core only (7). */
  mode: 'summer' | 'winter'
  /** 0 calm … 3 attack, from anomalies; 2+ turns on step-up checks at the entrance (8). */
  threat: ThreatLevel
  ladder: LadderStep
  queen: QueenState
  plan: QuorumPlan | null
  apps: AppFloor[]
  breakers: Breaker[]
  swarm: Swarm | null
}

/**
 * Discrete signals from the bus. Each maps to a subject:
 * tremble ← hive.tremble.<cell>, alarm ← hive.alarm, queen-heartbeat ← hive.queen.heartbeat.
 */
export type SignalKind =
  | 'tremble'
  | 'alarm'
  | 'quarantine'
  | 'respawn'
  | 'promoted'
  | 'queen-heartbeat'
  | 'queen-silent'
  | 'queen-elected'
  | 'winter'
  | 'spring'
  | 'plan-proposed'
  | 'plan-approved'
  | 'plan-rejected'
  | 'stop-signal'
  | 'dance'
  | 'breaker-open'
  | 'breaker-closed'
  | 'swarm-started'
  | 'swarm-settled'

export type HiveSignal = {
  /** Event id, unique per event (1.1). Delivery is at least once: a repeat with a seen id is ignored. */
  id?: string
  /** Shared by every event of one chain of decisions, from the cause to the last reaction (1.1). */
  traceId?: string
  kind: SignalKind
  cellId?: string
  /** Cells the signal reaches, e.g. the instances a dance recruited (2). */
  cellIds?: string[]
  at: number
  /** Short human detail, e.g. the new stage or threat level. */
  detail?: string
  /** Why the hive did this, with the numbers behind it, e.g. "ожидание передачи 840 мс при пороге 500 мс" (1.1). */
  cause?: string
}

/** A chapter of a scripted scenario: the moment one mechanism starts playing. */
export type ScenarioChapter = {
  /** Second of the cycle. */
  at: number
  /** Mechanism numbers from the architecture document. */
  mechanisms: number[]
  title: string
}

/**
 * Where a scripted scenario is. Only a simulator sends it; a production hive never does,
 * and the dashboard shows the timeline only while it receives this.
 */
export type ScenarioState = {
  cycleSeconds: number
  second: number
  chapters: ScenarioChapter[]
  /** Whether this stream accepts jump commands from the dashboard. */
  controllable: boolean
}

/**
 * Messages from hive.stream.
 * - snapshot: the full list of cells (and optionally hive state); replaces everything known.
 * - update: changed fields of some cells.
 * - remove: cells that left the hive.
 * - hive: changed hive-wide fields.
 * - signal: one event from the bus.
 * - scenario: position in a scripted scenario (simulators only).
 */
export type HiveMessage =
  | { type: 'snapshot'; cells: HiveCell[]; hive?: HiveState; /** Contract version, semver (1.1). */ protocol?: string }
  | { type: 'update'; cells: CellUpdate[] }
  | { type: 'remove'; ids: string[] }
  | { type: 'hive'; state: Partial<HiveState> }
  | { type: 'signal'; signal: HiveSignal }
  | { type: 'scenario'; scenario: ScenarioState }

/** The one thing a dashboard may send back, and only to a simulator: play the scenario from a moment. */
export type ControlCommand = { type: 'jump'; at: number }

/** incompatible: the stream speaks a major version of the contract this dashboard cannot read. */
export type ConnectionState = 'connecting' | 'live' | 'mock' | 'reconnecting' | 'incompatible'
