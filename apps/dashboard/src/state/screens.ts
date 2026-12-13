import type { SignalKind } from '@hive/contracts'

/**
 * The console's screens, one question each. Sphere screens draw over the 3D hive; the others are pages
 * with the scene paused behind them. Setup screens are the one-time path from an empty server to a
 * working hive and are not in the navigation.
 */
export type Screen =
  | 'overview'
  | 'groups'
  | 'journal'
  | 'plans'
  | 'projects'
  | 'project'
  | 'sandbox'
  | 'mechanisms'
  | 'backups'
  | 'updates'
  | 'security'
  | 'settings'
  | 'apiary'
  | 'start'
  | 'connect'
  | 'setup-admin'
  | 'setup'
  | 'birth'

export type NavSection = 'hive' | 'projects' | 'system' | 'setup'

export type ScreenInfo = {
  id: Screen
  label: string
  question: string
  section: NavSection
  /** The second key of the G chord: G then O opens the overview. */
  key?: string
  /** Drawn over the live sphere; otherwise a page, and the scene stops rendering behind it. */
  sphere?: boolean
}

export const SCREENS: ScreenInfo[] = [
  { id: 'overview', label: 'Обзор', question: 'Здоров ли улей и что требует внимания', section: 'hive', key: 'o', sphere: true },
  { id: 'groups', label: 'Группы', question: 'Какая группа напряжена и почему', section: 'hive', key: 'g', sphere: true },
  { id: 'journal', label: 'Журнал', question: 'Что происходило и когда', section: 'hive', key: 'j', sphere: true },
  { id: 'plans', label: 'Планы', question: 'Что ждёт решения и что уже решено', section: 'hive', key: 'a' },
  { id: 'projects', label: 'Проекты', question: 'Какому проекту нужно внимание', section: 'projects', key: 'p' },
  { id: 'project', label: 'Проект', question: 'Подключения, данные, эволюция и бюджет приложения', section: 'projects' },
  { id: 'sandbox', label: 'Песочница', question: 'Проверить данные без кода', section: 'projects', key: 'q' },
  { id: 'mechanisms', label: 'Механизмы', question: 'Как улей сам себя регулирует', section: 'system', key: 'm', sphere: true },
  { id: 'backups', label: 'Бэкапы', question: 'Можно ли восстановиться и на какой момент', section: 'system', key: 'b' },
  { id: 'updates', label: 'Обновления', question: 'Что нового и как пройдёт обновление', section: 'system', key: 'u' },
  { id: 'security', label: 'Безопасность', question: 'Ключи, доступы, уровень угрозы, рубильники', section: 'system', key: 's' },
  { id: 'settings', label: 'Настройки', question: 'Люди, уведомления, звук и вид', section: 'system', key: ',' },
  { id: 'apiary', label: 'Пасека', question: 'Все ульи на одном экране', section: 'system', key: 'h' },
  { id: 'start', label: 'Пустой улей', question: 'Подключите первое приложение', section: 'setup', sphere: true },
  { id: 'connect', label: 'Подключение', question: 'От репозитория до первого запроса', section: 'setup' },
  { id: 'setup-admin', label: 'Первый вход', question: 'Создать администратора', section: 'setup' },
  { id: 'setup', label: 'Настройка улья', question: 'Адрес, бэкапы, матка и политика', section: 'setup' },
  { id: 'birth', label: 'Рождение улья', question: 'Как улей поднимается', section: 'setup', sphere: true },
]

export const screenInfo = (screen: Screen) => SCREENS.find((item) => item.id === screen) ?? SCREENS[0]
export const isSphereScreen = (screen: Screen) => !!screenInfo(screen).sphere
/** Full-screen steps of the first run: no navigation, no status bar. */
export const isSetupScreen = (screen: Screen) => screen === 'setup-admin' || screen === 'setup' || screen === 'connect'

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
  'plan-applied': 5,
  'forecast-checked': 5,
  'plan-reverted': 5,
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
 * - alarm: one pulse of ember along the screen's edge as the alarm sounds (8)
 * - traces: cells named in the latest journal lines glow, fading over half a minute (11)
 */
export type LayerKey = 'plate' | 'labels' | 'structure' | 'dance' | 'shake' | 'hygiene' | 'queen' | 'alarm' | 'traces'
export type Layers = Record<LayerKey, number>

const NONE: Layers = { plate: 0.35, labels: 0, structure: 0, dance: 0, shake: 0, hygiene: 0, queen: 0, alarm: 0, traces: 0 }

const MECHANISM_LAYERS: Record<number, Partial<Layers>> = {
  1: { structure: 1 },
  2: { dance: 1 },
  3: { shake: 1 },
  4: {},
  5: { structure: 1 },
  6: { structure: 1 },
  7: {},
  8: { alarm: 1 },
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
    default:
      return NONE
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

export type Route = { screen: Screen; mechanism: number | null; param: string | null }

/**
 * #/groups/cache/cell-0508, #/mechanisms/9, #/projects/Мафия/evolution: every screen and what it shows
 * can be linked to and survives a reload. Projects live under #/projects/<name>, the project screen.
 */
export const parseHash = (hash: string): Route => {
  const [, first = '', ...rest] = hash.replace(/^#/, '').split('/').map((part) => decodeURIComponent(part))
  const isProject = first === 'projects' && rest.length > 0 && rest[0] !== ''
  const screen: Screen = isProject ? 'project' : SCREENS.some((item) => item.id === first && item.id !== 'project') ? (first as Screen) : 'overview'
  const number = Number(rest[0])
  const mechanism = screen === 'mechanisms' && Number.isInteger(number) && number >= 1 && number <= 12 ? number : null
  const tail = rest.filter(Boolean).join('/')
  const param = screen === 'mechanisms' || screen === 'overview' || !tail ? null : tail
  return { screen, mechanism, param }
}

export const hashOf = (screen: Screen, mechanism: number | null, param: string | null = null) => {
  if (screen === 'mechanisms') return `#/mechanisms${mechanism ? `/${mechanism}` : ''}`
  const path = param ? `/${param.split('/').map(encodeURIComponent).join('/')}` : ''
  if (screen === 'project') return `#/projects${path}`
  return `#/${screen}${path}`
}

/** The layers the scene should show for the store's current screen and mechanism. */
export const currentLayers = (state: { screen: Screen; mechanismPin: number | null; events: { kind: string }[] }) =>
  layerTargets(state.screen, state.screen === 'mechanisms' ? focusedMechanism(state.mechanismPin, state.events) : null)
