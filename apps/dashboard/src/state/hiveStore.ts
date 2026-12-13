import { create } from 'zustand'
import type {
  CellStatus,
  CellUpdate,
  ControlCommand,
  HiveCell,
  HiveMessage,
  HiveSignal,
  HiveState,
  ScenarioState,
  SignalKind,
} from '@hive/contracts'

/** How the dashboard is connected to hive.stream; incompatible means a stream of another major version. */
export type ConnectionState = 'connecting' | 'live' | 'mock' | 'reconnecting' | 'incompatible'
import { receiveFeed } from './cellFeed'
import { forgetCell } from './history'
import type { Screen } from './screens'

/**
 * What the hive journal shows: bus signals plus status changes the store notices itself.
 * Heartbeats and dances are too frequent for it: they animate the scene and the dance floor instead.
 */
export type HiveEventKind = Exclude<SignalKind, 'queen-heartbeat' | 'dance'> | 'error' | 'offline' | 'recovered'

export type HiveEvent = {
  key: number
  kind: HiveEventKind
  cellId?: string
  detail?: string
  /** Why the hive did this, from the signal. */
  cause?: string
  /** Events of one chain of decisions share it. */
  traceId?: string
  at: number
}

/** Moments (performance.now() ms) the 3D scene animates from. */
export type Pulses = { heartbeat: number; alarm: number; elected: number }

/** A dance on the floor (2): one busy instance recruited these idle ones to its app. */
export type Dance = { key: number; from: string; to: string[]; app: string; at: number }

/** A one-off ripple the scene should send out from a cell, e.g. where a breaker tripped (4). */
export type Ping = { key: number; cellId: string; tone: 'ember' | 'glacier' | 'honey'; at: number }

/** A pulse between the queen core and cells: out when she decides, in when a cell trembles (10). */
export type QueenPulse = { key: number; direction: 'out' | 'in'; cellIds: string[]; at: number }

/** Enough for the inspector to find a few lines about one group or cell; the journal shows the newest six. */
const MAX_EVENTS = 150
const MAX_DANCES = 6
const MAX_PINGS = 6
const MAX_QUEEN_PULSES = 8

type HiveStore = {
  screen: Screen
  /** Mechanism picked on the mechanisms screen; null follows the newest journal line. */
  mechanismPin: number | null
  /** What else the address names: a project and its tab, a settings section, a wizard step. */
  param: string | null
  /** Cells in a stable order: the position in this list is the cell's slot on the sphere. */
  order: string[]
  cells: Record<string, HiveCell>
  hive: HiveState
  pulses: Pulses
  connection: ConnectionState
  selectedId: string | null
  hoveredId: string | null
  /** Group being previewed (hover or keyboard focus) or pinned by a click; a pinned group opens in the inspector. */
  previewGroup: string | null
  pinnedGroup: string | null
  events: HiveEvent[]
  /** Newest first. */
  dances: Dance[]
  pings: Ping[]
  queenPulses: QueenPulse[]
  /** The pointer is over the queen core: the cells step back so she can be seen. */
  coreHovered: boolean
  /** Scripted scenario position, with the moment it was received (performance.now() ms). Null for a real hive. */
  scenario: (ScenarioState & { receivedAt: number }) | null
  /** The journal screen shows the hive's events or its storage evolution (ADR-0009). */
  journalView: 'events' | 'storage'
  setJournalView: (view: 'events' | 'storage') => void
  /** The cell breakdown widened into a screen, so the terminal has room. */
  wide: boolean
  setWide: (wide: boolean) => void
  /** Sends a command to the stream; null when the stream takes none. */
  control: ((command: ControlCommand) => void) | null
  setControl: (control: ((command: ControlCommand) => void) | null) => void
  applyMessage: (message: HiveMessage) => void
  setConnection: (connection: ConnectionState) => void
  select: (id: string | null) => void
  hover: (id: string | null) => void
  hoverCore: (on: boolean) => void
  previewGroupOn: (group: string | null) => void
  togglePinnedGroup: (group: string) => void
  /** Leaving the groups screen closes any breakdown: the selection belongs to that screen. */
  setScreen: (screen: Screen, mechanism?: number | null, param?: string | null) => void
  pinMechanism: (mechanism: number | null) => void
  /** Opens a group in the inspector, leaving any cell. */
  openGroup: (group: string) => void
  /** From a cell back to its group; from a group, or a cell opened outside one, closes the inspector. */
  back: () => void
  closeInspector: () => void
}

let eventKey = 0

const initialHive: HiveState = {
  mode: 'summer',
  threat: 0,
  ladder: 0,
  queen: { state: 'alive', leader: '—', lastHeartbeatAt: 0 },
  plan: null,
  apps: [],
  breakers: [],
  swarm: null,
}

const PING_TONE: Partial<Record<SignalKind, Ping['tone']>> = {
  'breaker-open': 'ember',
  'breaker-closed': 'glacier',
}

const BROKEN: CellStatus[] = ['error', 'offline']

/** Status changes worth a line in the feed; quarantine and sleep come as their own signals. */
const eventFor = (before: CellStatus, after: CellStatus): HiveEventKind | null => {
  if (before === after) return null
  if (after === 'error') return 'error'
  if (after === 'offline') return 'offline'
  if (BROKEN.includes(before) && (after === 'idle' || after === 'active')) return 'recovered'
  return null
}

const mergeUpdates = (cells: Record<string, HiveCell>, updates: CellUpdate[]) => {
  const next = { ...cells }
  const added: string[] = []
  const events: HiveEvent[] = []

  for (const update of updates) {
    const known = next[update.id]

    if (!known) {
      next[update.id] = {
        name: update.id,
        group: 'unknown',
        status: 'idle',
        load: 0,
        tier: 'core',
        brood: false,
        updatedAt: Date.now(),
        ...update,
      }
      added.push(update.id)
      continue
    }

    next[update.id] = { ...known, ...update }
    const kind = update.status ? eventFor(known.status, update.status) : null
    if (kind) events.push({ key: eventKey++, cellId: update.id, kind, at: update.updatedAt ?? Date.now() })
  }
  return { next, added, events }
}

const addEvents = (events: HiveEvent[], fresh: HiveEvent[]) =>
  fresh.length ? [...fresh.reverse(), ...events].slice(0, MAX_EVENTS) : events

/**
 * Signal ids already applied. The bus delivers at least once, so a signal may come twice;
 * the second copy must not add a second journal line or replay its animation.
 */
const seenSignals = new Set<string>()
const SEEN_LIMIT = 1000

/** True the first time an id is seen; signals without an id (protocol 1.0) always pass. */
const firstDelivery = (id: string | undefined) => {
  if (!id) return true
  if (seenSignals.has(id)) return false
  seenSignals.add(id)
  // A Set iterates in insertion order, so the first entry is the oldest.
  if (seenSignals.size > SEEN_LIMIT) seenSignals.delete(seenSignals.values().next().value as string)
  return true
}

const applySignal = (state: HiveStore, signal: HiveSignal): Partial<HiveStore> => {
  const now = performance.now()
  if (signal.kind === 'queen-heartbeat') {
    return {
      pulses: { ...state.pulses, heartbeat: now },
      hive: { ...state.hive, queen: { ...state.hive.queen, lastHeartbeatAt: signal.at } },
    }
  }

  if (signal.kind === 'dance') {
    if (!signal.cellId || !signal.cellIds?.length) return {}
    const dance: Dance = { key: eventKey++, from: signal.cellId, to: signal.cellIds, app: signal.detail ?? '', at: now }
    return { dances: [dance, ...state.dances].slice(0, MAX_DANCES) }
  }

  const tone = PING_TONE[signal.kind]
  const pings =
    tone && signal.cellId ? [{ key: eventKey++, cellId: signal.cellId, tone, at: now }, ...state.pings].slice(0, MAX_PINGS) : state.pings

  const reach =
    signal.kind === 'plan-approved' && signal.cellIds?.length
      ? { direction: 'out' as const, cellIds: signal.cellIds }
      : signal.kind === 'tremble' && signal.cellId
        ? { direction: 'in' as const, cellIds: [signal.cellId] }
        : null
  const queenPulses = reach ? [{ key: eventKey++, ...reach, at: now }, ...state.queenPulses].slice(0, MAX_QUEEN_PULSES) : state.queenPulses

  const pulses =
    signal.kind === 'alarm'
      ? { ...state.pulses, alarm: now }
      : signal.kind === 'queen-elected'
        ? { ...state.pulses, elected: now, heartbeat: now }
        : state.pulses
  const event: HiveEvent = {
    key: eventKey++,
    kind: signal.kind,
    cellId: signal.cellId,
    detail: signal.detail,
    cause: signal.cause,
    traceId: signal.traceId,
    at: signal.at,
  }
  return { pulses, pings, queenPulses, events: addEvents(state.events, [event]) }
}

/** The group the sphere should isolate: a hover preview wins over the pinned one. */
export const selectFocusedGroup = (state: Pick<HiveStore, 'previewGroup' | 'pinnedGroup'>) => state.previewGroup ?? state.pinnedGroup

/** Opening a group or a cell always leads to the groups screen, where the breakdown lives. */
const toGroups = { screen: 'groups' as const }

export const useHiveStore = create<HiveStore>()((set) => ({
  screen: 'overview',
  param: null,
  mechanismPin: null,
  order: [],
  cells: {},
  hive: initialHive,
  pulses: { heartbeat: -Infinity, alarm: -Infinity, elected: -Infinity },
  connection: 'connecting',
  selectedId: null,
  hoveredId: null,
  previewGroup: null,
  pinnedGroup: null,
  events: [],
  dances: [],
  pings: [],
  queenPulses: [],
  coreHovered: false,
  journalView: 'events',
  setJournalView: (journalView) => set({ journalView }),
  scenario: null,
  wide: false,
  setWide: (wide) => set({ wide }),
  control: null,
  setControl: (control) => set({ control }),

  applyMessage: (message) =>
    set((state) => {
      switch (message.type) {
        case 'snapshot':
          return {
            order: message.cells.map((cell) => cell.id),
            cells: Object.fromEntries(message.cells.map((cell) => [cell.id, cell])),
            hive: message.hive ?? state.hive,
            // A script announces itself with a scenario frame right after the snapshot; until then
            // the source is taken for a real hive.
            scenario: null,
          }
        case 'update': {
          const { next, added, events } = mergeUpdates(state.cells, message.cells)
          return {
            cells: next,
            order: added.length ? [...state.order, ...added] : state.order,
            events: addEvents(state.events, events),
          }
        }
        case 'remove': {
          const gone = new Set(message.ids)
          const cells = { ...state.cells }
          message.ids.forEach((id) => {
            delete cells[id]
            forgetCell(id)
          })
          return {
            cells,
            order: state.order.filter((id) => !gone.has(id)),
            events: state.events.filter((event) => !event.cellId || !gone.has(event.cellId)),
            selectedId: state.selectedId && gone.has(state.selectedId) ? null : state.selectedId,
          }
        }
        case 'hive':
          return { hive: { ...state.hive, ...message.state } }
        case 'signal':
          return firstDelivery(message.signal.id) ? applySignal(state, message.signal) : state
        case 'scenario':
          return { scenario: { ...message.scenario, receivedAt: performance.now() } }
        case 'cell-feed':
          // The terminal reads the feed from its own store; the rest of the interface does not re-render.
          receiveFeed(message)
          return state
        default:
          return {}
      }
    }),

  setConnection: (connection) => set({ connection }),
  // A cell outside the pinned group unpins it, so the sphere does not dim the cell being looked at.
  select: (selectedId) =>
    set((state) => {
      const group = selectedId ? state.cells[selectedId]?.group : undefined
      return {
        ...(selectedId ? toGroups : {}),
        selectedId,
        pinnedGroup: group && state.pinnedGroup && state.pinnedGroup !== group ? null : state.pinnedGroup,
      }
    }),
  hover: (hoveredId) => set((state) => (state.hoveredId === hoveredId ? state : { hoveredId })),
  hoverCore: (coreHovered) => set((state) => (state.coreHovered === coreHovered ? state : { coreHovered })),
  previewGroupOn: (previewGroup) => set({ previewGroup }),
  togglePinnedGroup: (group) =>
    set((state) =>
      // With a cell open, the click means "show me this group", never "close it".
      state.selectedId
        ? { ...toGroups, selectedId: null, pinnedGroup: group }
        : { ...toGroups, pinnedGroup: state.pinnedGroup === group ? null : group },
    ),
  openGroup: (group) => set({ ...toGroups, selectedId: null, pinnedGroup: group }),
  setScreen: (screen, mechanism, param) =>
    set((state) => ({
      screen,
      // Another screen starts clean unless told what to show; the same screen keeps its place.
      param: param === undefined ? (screen === state.screen ? state.param : null) : param,
      mechanismPin: mechanism === undefined ? state.mechanismPin : mechanism,
      ...(screen === 'groups' ? {} : { selectedId: null, pinnedGroup: null, previewGroup: null }),
    })),
  pinMechanism: (mechanismPin) => set({ mechanismPin }),
  back: () =>
    set((state) => {
      const cell = state.selectedId ? state.cells[state.selectedId] : undefined
      if (cell && state.pinnedGroup === cell.group) return { selectedId: null }
      return { selectedId: null, pinnedGroup: null }
    }),
  closeInspector: () => set({ selectedId: null, pinnedGroup: null }),
}))
