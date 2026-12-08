import type { SignalKind } from '@hive/contracts'

/**
 * The dashboard is split into screens, one question each:
 * - overview: is the hive healthy right now, and what needs attention?
 * - groups: how is it built: services, and the breakdown of a group or a cell
 * - mechanisms: how does it regulate itself, one mechanism at a time?
 * - journal: what has happened?
 */
export type Screen = 'overview' | 'groups' | 'mechanisms' | 'journal'

export const SCREENS: { id: Screen; label: string; question: string }[] = [
  { id: 'overview', label: 'Обзор', question: 'Здоров ли улей и что требует внимания' },
  { id: 'groups', label: 'Группы', question: 'Сервисы улья, разбор группы и соты' },
  { id: 'mechanisms', label: 'Механизмы', question: 'Как улей сам себя регулирует' },
  { id: 'journal', label: 'Журнал', question: 'Что происходило в улье' },
]

/** Mechanism numbers from the architecture document, 1 to 12. */
export const MECHANISM_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const

/** Which mechanism a journal line belongs to; the mechanisms screen follows the latest one. */
export const MECHANISM_OF: Partial<Record<SignalKind, number>> = {
  tremble: 3,
  'breaker-open': 4,
  'breaker-closed': 4,
  'stop-signal': 4,
  'plan-proposed': 5,
  'plan-approved': 5,
  'plan-rejected': 5,
  promoted: 5,
  winter: 7,
  spring: 7,
  alarm: 8,
  quarantine: 9,
  respawn: 9,
  'queen-silent': 10,
  'queen-elected': 10,
  'swarm-started': 12,
  'swarm-settled': 12,
}

/**
 * Animation layers of the scene. The state of every cell (its colour and brightness) and one-off
 * events (a failure, a recovery, a tripped breaker, an alarm wave) are always shown; everything
 * else is a layer that the current screen, or the mechanism being looked at, switches on.
 * - plate: the projector under the hive, from a faint disc (0.35) to full sectors (1)
 * - labels: group names on the plate and the district meridians
 * - structure: dashed rims of new versions and the rings of brood cells
 * - dance: honey comets of the dance floor (2)
 * - shake: trembling cells shiver (3); without it they are only honey-coloured
 * - hygiene: the inspection ring sweeping the hive (9)
 * - queen: the core beats with the heartbeat and sends its wave; the election orbit (10)
 * - glitch: the alarm breaks up the picture and the instruments (8)
 * - traces: cells named in the latest journal lines glow, fading over half a minute (11)
 */
export type LayerKey = 'plate' | 'labels' | 'structure' | 'dance' | 'shake' | 'hygiene' | 'queen' | 'glitch' | 'traces'
export type Layers = Record<LayerKey, number>

const NONE: Layers = { plate: 0.35, labels: 0, structure: 0, dance: 0, shake: 0, hygiene: 0, queen: 0, glitch: 0, traces: 0 }

const MECHANISM_LAYERS: Record<number, Partial<Layers>> = {
  1: { structure: 1 },
  2: { dance: 1 },
  3: { shake: 1 },
  4: {},
  5: { structure: 1 },
  6: { structure: 1 },
  7: {},
  8: { glitch: 1 },
  9: { hygiene: 1 },
  10: { queen: 1 },
  11: { traces: 1 },
  12: {},
}

export const layerTargets = (screen: Screen, mechanism: number | null): Layers => {
  switch (screen) {
    case 'overview':
      return NONE
    case 'groups':
      return { ...NONE, plate: 1, labels: 1, structure: 1 }
    case 'journal':
      return { ...NONE, traces: 1 }
    case 'mechanisms':
      return { ...NONE, ...(mechanism ? MECHANISM_LAYERS[mechanism] : {}) }
  }
}

/**
 * The mechanism the mechanisms screen shows: the one the person picked, or else the one behind the
 * newest journal line, so a running scenario explains itself. Dances are left out: they come every
 * few seconds and would drown everything else.
 */
export const focusedMechanism = (pinned: number | null, events: { kind: string }[]) => {
  if (pinned) return pinned
  for (const event of events) {
    const mechanism = MECHANISM_OF[event.kind as SignalKind]
    if (mechanism) return mechanism
  }
  return 1
}

/** #/groups, #/mechanisms/9 and so on: a screen can be linked to and survives a reload. */
export const parseHash = (hash: string): { screen: Screen; mechanism: number | null } => {
  const [, screen, mechanism] = hash.replace(/^#/, '').split('/')
  const known = SCREENS.some((item) => item.id === screen) ? (screen as Screen) : 'overview'
  const number = Number(mechanism)
  return {
    screen: known,
    mechanism: known === 'mechanisms' && Number.isInteger(number) && number >= 1 && number <= 12 ? number : null,
  }
}

export const hashOf = (screen: Screen, mechanism: number | null) =>
  `#/${screen}${screen === 'mechanisms' && mechanism ? `/${mechanism}` : ''}`

/** The layers the scene should show for the store's current screen and mechanism. */
export const currentLayers = (state: { screen: Screen; mechanismPin: number | null; events: { kind: string }[] }) =>
  layerTargets(state.screen, state.screen === 'mechanisms' ? focusedMechanism(state.mechanismPin, state.events) : null)
