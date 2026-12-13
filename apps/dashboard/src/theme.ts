import { Color } from 'three'

/**
 * The one place colours are defined, for the scene and the interface alike. The scene reads these
 * values directly; the CSS gets them as custom properties (`cssVariables`, set on :root at start-up),
 * so styles.css names colours but never spells one out. Change a colour here and the sphere, the
 * legend and every panel follow.
 *
 * Glacier is work, ember is failure, honey is the tremble dance and the queen,
 * dusk is sleep in winter: a muted cool grey, switched off rather than a colour of its own (no violet:
 * violet reads as decoration); ice is the cold cast winter puts over the whole hive.
 */
export const palette = {
  abyss: '#03080d',
  deep: '#0a2134',
  glacier: '#5be7ff',
  frost: '#e4faff',
  tide: '#2b6f86',
  ember: '#ff5b3a',
  honey: '#ffb547',
  dusk: '#7b8a96',
  ice: '#b9e9ff',
  slate: '#33444f',
} as const

export type Tone = keyof typeof palette

/**
 * Colours of the interface around the sphere.
 * - Text in three levels: main, secondary, hints; each at least 4.5:1 on the panels (hints 4.5, the rest far above).
 * - Lines, washes and the scrollbar are neutral: cyan is kept for what can be pressed or is selected.
 * - `ok` and `data` are a quieter glacier for 2D panels: healthy states and plain data marks
 *   (bars, trends), so they do not compete with the accent or the alarm colours.
 */
export const ui = {
  text: '#d5eef6',
  muted: '#8ea9b4',
  faint: '#67828e',
  line: 'rgba(200, 232, 242, 0.1)',
  lineStrong: 'rgba(200, 232, 242, 0.2)',
  wash: 'rgba(200, 232, 242, 0.045)',
  washStrong: 'rgba(200, 232, 242, 0.09)',
  scrollbar: 'rgba(200, 232, 242, 0.16)',
  /** The one accent: focus, selection, links, the active tab. */
  accent: palette.glacier,
  accentSoft: 'rgba(91, 231, 255, 0.11)',
  accentLine: 'rgba(91, 231, 255, 0.42)',
  /** Selected text: the accent, strong enough to read through. */
  selection: 'rgba(91, 231, 255, 0.32)',
  ok: '#6fc6d8',
  data: '#8fbccb',
  /** Text and icons on an accent fill. */
  accentInk: '#021018',
  /** The queen's warm accent for 2D: decisions waiting for a person, the hive's own core. */
  honeySoft: 'rgba(255, 181, 71, 0.12)',
  honeyLine: 'rgba(255, 181, 71, 0.42)',
  emberSoft: 'rgba(255, 91, 58, 0.12)',
  emberLine: 'rgba(255, 91, 58, 0.5)',
  /**
   * Surfaces, from the ground up. Not black: a deep blue slate, so the eye rests and the panels can float
   * above it. Each level is a little lighter and a little more opaque; glass is the level over the scene.
   */
  ground: '#060b11',
  surface1: 'rgba(16, 25, 34, 0.72)',
  surface2: 'rgba(22, 33, 44, 0.82)',
  surface3: 'rgba(30, 43, 56, 0.92)',
  glass: 'rgba(10, 18, 26, 0.58)',
  /** The light edge along the top of a raised surface, fading down its sides. */
  rimTop: 'rgba(214, 240, 250, 0.16)',
  rimBottom: 'rgba(214, 240, 250, 0.035)',
  /**
   * Credentials (the profile pass): a document, not a game. Matte graphite, silver lines, white type; the
   * only colour is the clearance, in metal tones with no glow: brass for A, steel for B, the grey for C.
   */
  paper: '#151b21',
  paperDeep: '#0c1116',
  silver: 'rgba(222, 230, 236, 0.16)',
  silverStrong: 'rgba(222, 230, 236, 0.3)',
  brass: '#c2a878',
  brassSoft: 'rgba(194, 168, 120, 0.08)',
  brassLine: 'rgba(194, 168, 120, 0.36)',
  steel: '#9fb4c0',
  steelSoft: 'rgba(159, 180, 192, 0.08)',
  steelLine: 'rgba(159, 180, 192, 0.34)',
} as const

/** How a state is drawn besides its colour, so it never rests on colour alone. */
export type Glyph = { dashed?: boolean; ring?: boolean; hatch?: boolean; arc?: boolean }

/**
 * Every visual state of a cell: its name, its colour and its glyph. The legend, the comb, the 2D views
 * and (through `sceneColors`) the shaders read this table, so a state looks the same everywhere.
 */
export const STATES = {
  active: { label: 'работает', tone: 'glacier' },
  idle: { label: 'ждёт работы', tone: 'tide' },
  tremble: { label: 'тремор', tone: 'honey' },
  error: { label: 'ошибка', tone: 'ember' },
  quarantine: { label: 'карантин', tone: 'frost', glyph: { hatch: true } },
  asleep: { label: 'спит', tone: 'dusk' },
  rollout: { label: 'новая версия', tone: 'glacier', glyph: { dashed: true } },
  brood: { label: 'расплод', tone: 'glacier', glyph: { ring: true } },
  dance: { label: 'танец', tone: 'honey', glyph: { arc: true } },
  trace: { label: 'свежий след', tone: 'frost' },
} as const satisfies Record<string, { label: string; tone: Tone; glyph?: Glyph }>

export type StateKey = keyof typeof STATES

const linear = (hex: string) => new Color(hex)

export const sceneColors = {
  active: linear(palette[STATES.active.tone]),
  error: linear(palette[STATES.error.tone]),
  hot: linear(palette.frost),
  honey: linear(palette[STATES.tremble.tone]),
  sleep: linear(palette[STATES.asleep.tone]),
  ice: linear(palette.ice),
  backdropInner: linear('#0b2236'),
  backdropOuter: linear(palette.abyss),
}

/** lineStrong → line-strong, surface1 → surface-1. */
const kebab = (name: string) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`).replace(/(\d+)/g, '-$1')

/** The custom properties styles.css relies on: --glacier, --text, --line-strong, --state-error… */
export const cssVariables = (): Record<string, string> => ({
  ...Object.fromEntries(Object.entries(palette).map(([name, value]) => [`--${name}`, value])),
  ...Object.fromEntries(Object.entries(ui).map(([name, value]) => [`--${kebab(name)}`, value])),
  ...Object.fromEntries(Object.entries(STATES).map(([name, state]) => [`--state-${name}`, palette[state.tone]])),
})

export const applyCssVariables = (root: HTMLElement) => {
  for (const [name, value] of Object.entries(cssVariables())) root.style.setProperty(name, value)
}
