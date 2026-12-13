import type { ReactElement } from 'react'

/**
 * The console's own icons, duotone: a 24 grid, a 1.5px outline with rounded ends, and under it a quiet fill
 * of the same colour (the «tone», about 15%) on the part that carries the meaning: the core of the hive,
 * the body of the shield, the face of the window. Active and hovered icons raise the tone, so a state shows
 * in the glyph itself, not only around it. The hexagon of the mark runs through the family. No emoji.
 * Each icon carries its name as a class (icon--settings…), which gives it its own small motion on hover.
 */

const HEX = 'M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z'
const HEX_IN = 'M12 6.6 16.6 9.3v5.4L12 17.4 7.4 14.7V9.3Z'

type Glyph = { line: ReactElement; tone?: ReactElement }

const glyphs: Record<string, Glyph> = {
  overview: {
    tone: <path d={HEX} />,
    line: (
      <>
        <path d={HEX} />
        <circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none" />
      </>
    ),
  },
  groups: {
    tone: <path d="M12 12.6 15.4 14.6v3.9L12 20.5 8.6 18.5v-3.9Z" />,
    line: (
      <>
        <path d="M8 3.5 11.4 5.5v3.9L8 11.4 4.6 9.4V5.5Z" />
        <path d="M16 3.5 19.4 5.5v3.9L16 11.4 12.6 9.4V5.5Z" />
        <path d="M12 12.6 15.4 14.6v3.9L12 20.5 8.6 18.5v-3.9Z" />
      </>
    ),
  },
  journal: {
    tone: <rect x="9.5" y="9.5" width="11" height="5" rx="1.6" />,
    line: (
      <>
        <circle cx="5.2" cy="6" r="1.1" fill="currentColor" stroke="none" />
        <circle cx="5.2" cy="12" r="1.1" fill="currentColor" stroke="none" />
        <circle cx="5.2" cy="18" r="1.1" fill="currentColor" stroke="none" />
        <path d="M9.5 6h10M11.5 12h7M9.5 18h8" />
      </>
    ),
  },
  plans: {
    tone: <path d={HEX} />,
    line: (
      <>
        <path d={HEX} />
        <path d="m8.7 12.2 2.3 2.3 4.4-4.7" />
      </>
    ),
  },
  projects: {
    tone: <circle cx="12" cy="12" r="3.4" />,
    line: (
      <>
        <circle cx="12" cy="12" r="3.4" />
        <path d="M20.6 9.2c1.1 1.6.4 3.2-2.4 4.6-3.7 1.8-9.4 2.6-12.6 1.6-2.3-.7-2.6-2.2-.9-3.9" />
        <circle cx="19.3" cy="6.6" r="0.9" fill="currentColor" stroke="none" />
      </>
    ),
  },
  sandbox: {
    tone: <path d="M3.8 5.3h16.4v3.2H3.8Z" />,
    line: (
      <>
        <rect x="3.8" y="5" width="16.4" height="14" rx="2.2" />
        <path d="m7.6 11.6 2.4 2-2.4 2M12.4 15.6h4" />
      </>
    ),
  },
  mechanisms: {
    tone: (
      <>
        <circle cx="15" cy="7" r="2.2" />
        <circle cx="9" cy="17" r="2.2" />
      </>
    ),
    line: (
      <>
        <path d="M4 7h8.8M17.2 7H20M4 17h2.8M11.2 17H20" />
        <circle cx="15" cy="7" r="2.2" />
        <circle cx="9" cy="17" r="2.2" />
      </>
    ),
  },
  backups: {
    tone: <circle cx="12" cy="12" r="5.2" />,
    line: (
      <>
        <path d="M4.6 12a7.4 7.4 0 1 0 2.2-5.3" />
        <path d="M4.4 4.4v3.3h3.3" />
        <path d="M12 8.6V12l2.4 1.5" />
      </>
    ),
  },
  updates: {
    tone: <path d={HEX} />,
    line: (
      <>
        <path d={HEX} />
        <path d="M12 15.6V8.6M9.1 11.4 12 8.5l2.9 2.9" />
      </>
    ),
  },
  security: {
    tone: <path d="M12 3.2 18.8 6v5.4c0 4.1-2.9 7.4-6.8 9.3-3.9-1.9-6.8-5.2-6.8-9.3V6Z" />,
    line: (
      <>
        <path d="M12 3.2 18.8 6v5.4c0 4.1-2.9 7.4-6.8 9.3-3.9-1.9-6.8-5.2-6.8-9.3V6Z" />
        <path d="m9.2 12 2 2 3.7-3.9" />
      </>
    ),
  },
  settings: {
    tone: <path d={HEX_IN} />,
    line: (
      <>
        <path d={HEX_IN} />
        <circle cx="12" cy="12" r="1.7" />
        <path d="M12 2.8v2.4M12 18.8v2.4M4 7.4l2.1 1.2M17.9 15.4 20 16.6M4 16.6l2.1-1.2M17.9 8.6 20 7.4" />
      </>
    ),
  },
  apiary: {
    tone: (
      <>
        <path d="M7 4 10 5.7v3.6L7 11 4 9.3V5.7Z" />
        <path d="M17 13 20 14.7v3.6L17 20 14 18.3v-3.6Z" />
      </>
    ),
    line: (
      <>
        <path d="M7 4 10 5.7v3.6L7 11 4 9.3V5.7Z" />
        <path d="M17 4 20 5.7v3.6L17 11 14 9.3V5.7Z" />
        <path d="M7 13 10 14.7v3.6L7 20 4 18.3v-3.6Z" />
        <path d="M17 13 20 14.7v3.6L17 20 14 18.3v-3.6Z" />
      </>
    ),
  },
  search: {
    tone: <circle cx="10.5" cy="10.5" r="6" />,
    line: (
      <>
        <circle cx="10.5" cy="10.5" r="6" />
        <path d="m15.2 15.2 4.6 4.6" />
      </>
    ),
  },
  bell: {
    tone: <path d="M6.2 16V11a5.8 5.8 0 0 1 11.6 0v5l1.6 2H4.6Z" />,
    line: (
      <>
        <path d="M6.2 16V11a5.8 5.8 0 0 1 11.6 0v5l1.6 2H4.6Z" />
        <path d="M10 20.6a2.2 2.2 0 0 0 4 0" />
      </>
    ),
  },
  user: {
    tone: <circle cx="12" cy="8.5" r="3.6" />,
    line: (
      <>
        <circle cx="12" cy="8.5" r="3.6" />
        <path d="M5 20c.8-3.6 3.6-5.6 7-5.6s6.2 2 7 5.6" />
      </>
    ),
  },
  queen: {
    tone: <circle cx="12" cy="12" r="3.2" />,
    line: (
      <>
        <path d={HEX} />
        <circle cx="12" cy="12" r="3.2" />
        <path d="M12 2.8v2.6M12 18.6v2.6" strokeOpacity="0.5" />
      </>
    ),
  },
  close: { line: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" /> },
  chevronLeft: { line: <path d="M14.5 6 8.5 12l6 6" /> },
  chevronRight: { line: <path d="M9.5 6l6 6-6 6" /> },
  chevronDown: { line: <path d="m6 9.5 6 6 6-6" /> },
  copy: {
    tone: <rect x="8.5" y="8.5" width="11" height="11" rx="2" />,
    line: (
      <>
        <rect x="8.5" y="8.5" width="11" height="11" rx="2" />
        <path d="M15.5 5.6A1.6 1.6 0 0 0 14 4.5H6.1a1.6 1.6 0 0 0-1.6 1.6V14a1.6 1.6 0 0 0 1.1 1.5" />
      </>
    ),
  },
  check: { line: <path d="m5 12.5 4.5 4.5L19 7.5" /> },
  plus: { line: <path d="M12 5v14M5 12h14" /> },
  web: {
    tone: <path d="M3.5 5.5h17V9h-17Z" />,
    line: (
      <>
        <rect x="3.5" y="5" width="17" height="14" rx="2.2" />
        <path d="M3.5 9h17" />
        <circle cx="6.4" cy="7" r="0.5" fill="currentColor" />
      </>
    ),
  },
  mobile: {
    tone: <rect x="7" y="3" width="10" height="18" rx="2.4" />,
    line: (
      <>
        <rect x="7" y="3" width="10" height="18" rx="2.4" />
        <path d="M11 18h2" />
      </>
    ),
  },
  telegram: {
    tone: <path d="M3.5 11.5 20 4.5l-3 15-5.5-4.5Z" />,
    line: <path d="M3.5 11.5 20 4.5l-3 15-5.5-4.5-3 2.5.5-4.5 8-6.5-10 5.5Z" />,
  },
  game: {
    tone: <path d="M12 3 20 7.5 12 12 4 7.5Z" />,
    line: (
      <>
        <path d="M12 3 20 7.5v9L12 21 4 16.5v-9Z" />
        <path d="M12 21v-9M4 7.5l8 4.5 8-4.5" />
      </>
    ),
  },
  server: {
    tone: <rect x="4" y="4" width="16" height="6" rx="1.8" />,
    line: (
      <>
        <rect x="4" y="4" width="16" height="6" rx="1.8" />
        <rect x="4" y="14" width="16" height="6" rx="1.8" />
        <circle cx="7.5" cy="7" r="0.6" fill="currentColor" />
        <circle cx="7.5" cy="17" r="0.6" fill="currentColor" />
      </>
    ),
  },
  repo: {
    tone: <path d="M6 3.5h11v13.5H6Z" />,
    line: (
      <>
        <path d="M6 3.5h11v17H8a2 2 0 0 1-2-2Z" />
        <path d="M6 17h11M9.5 7.5h4" />
      </>
    ),
  },
  text: { line: <path d="M5 6h14M5 10h14M5 14h9M5 18h6" /> },
  template: {
    tone: <rect x="4" y="4" width="7" height="7" rx="1.4" />,
    line: (
      <>
        <rect x="4" y="4" width="7" height="7" rx="1.4" />
        <rect x="13" y="4" width="7" height="7" rx="1.4" />
        <rect x="4" y="13" width="7" height="7" rx="1.4" />
        <path d="M16.5 13v7M13 16.5h7" strokeDasharray="1.5 2" />
      </>
    ),
  },
  key: {
    tone: <circle cx="8" cy="15" r="4" />,
    line: (
      <>
        <circle cx="8" cy="15" r="4" />
        <path d="m11 12 8-8M16 7l2.5 2.5M14 9l1.8 1.8" />
      </>
    ),
  },
  lock: {
    tone: <rect x="5.5" y="11" width="13" height="9" rx="2" />,
    line: (
      <>
        <rect x="5.5" y="11" width="13" height="9" rx="2" />
        <path d="M8.5 11V8a3.5 3.5 0 0 1 7 0v3M12 14.6v2" />
      </>
    ),
  },
  play: { tone: <path d="M8 5.5v13l10-6.5Z" />, line: <path d="M8 5.5v13l10-6.5Z" /> },
  pause: { line: <path d="M8.5 5.5v13M15.5 5.5v13" /> },
  undo: {
    line: (
      <>
        <path d="M8 6 4 10l4 4" />
        <path d="M4.5 10H15a5 5 0 0 1 0 10h-3" />
      </>
    ),
  },
  download: {
    line: (
      <>
        <path d="M12 4v11M7.5 11 12 15.5 16.5 11" />
        <path d="M5 19.5h14" />
      </>
    ),
  },
  link: {
    line: (
      <>
        <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
        <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
      </>
    ),
  },
  keyboard: {
    tone: <rect x="3" y="6.5" width="18" height="11" rx="2.2" />,
    line: (
      <>
        <rect x="3" y="6.5" width="18" height="11" rx="2.2" />
        <path d="M7 10h.01M10.3 10h.01M13.7 10h.01M17 10h.01M8 14h8" />
      </>
    ),
  },
  sound: {
    tone: <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4Z" />,
    line: (
      <>
        <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4Z" />
        <path d="M15.5 9a4.5 4.5 0 0 1 0 6M18 6.5a8 8 0 0 1 0 11" />
      </>
    ),
  },
}

export type IconName = keyof typeof glyphs

export const Icon = ({ name, size = 20, label }: { name: IconName; size?: number; label?: string }) => {
  const glyph = glyphs[name]
  return (
    <svg
      className={`icon icon--${name}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {glyph.tone && (
        <g className="icon__tone" fill="currentColor" stroke="none">
          {glyph.tone}
        </g>
      )}
      <g className="icon__line">{glyph.line}</g>
    </svg>
  )
}

/**
 * Cell states as hexagons that differ by shape even without colour: working filled, waiting outlined,
 * tremble doubled, error crossed, quarantine hatched, asleep dotted, new version a corner dot, brood a centre dot.
 */
export type CellGlyph = 'active' | 'idle' | 'tremble' | 'error' | 'quarantine' | 'asleep' | 'rollout' | 'brood'

export const StateHex = ({ state, size = 16 }: { state: CellGlyph; size?: number }) => (
  <svg className={`state-hex state-hex--${state}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
    {state === 'quarantine' && (
      <defs>
        <pattern id="hex-hatch" width="3" height="3" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <path d="M0 0v3" stroke="currentColor" strokeWidth="1" />
        </pattern>
      </defs>
    )}
    <path
      d={HEX}
      fill={state === 'active' ? 'currentColor' : state === 'quarantine' ? 'url(#hex-hatch)' : state === 'idle' ? 'currentColor' : 'none'}
      fillOpacity={state === 'idle' ? 0.14 : undefined}
      strokeDasharray={state === 'asleep' ? '1.5 2.4' : undefined}
    />
    {state === 'tremble' && <path d="M12 6.4 16.8 9.2v5.6L12 17.6 7.2 14.8V9.2Z" />}
    {state === 'error' && <path d="m9 9 6 6M15 9l-6 6" />}
    {state === 'rollout' && <circle cx="18.5" cy="5.5" r="2" fill="currentColor" stroke="none" />}
    {state === 'brood' && <circle cx="12" cy="12" r="2.4" fill="currentColor" stroke="none" />}
  </svg>
)
