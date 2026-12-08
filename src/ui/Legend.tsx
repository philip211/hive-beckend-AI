import type { Layers } from '../state/screens'

/**
 * How to read the sphere: one small glyph per visual state, drawn like the cells themselves.
 * Only what the current screen shows is listed, so the legend never explains something absent.
 */

const HEX = 'M9 1.8 15.2 5.4v7.2L9 16.2 2.8 12.6V5.4Z'

type Glyph = {
  key: string
  label: string
  tone: string
  dashed?: boolean
  ring?: boolean
  hatch?: boolean
  arc?: boolean
  /** Shown only while this layer is on. */
  layer?: keyof Layers
}

const GLYPHS: Glyph[] = [
  { key: 'active', label: 'работает', tone: 'glacier' },
  { key: 'idle', label: 'ждёт работы', tone: 'tide' },
  { key: 'tremble', label: 'тремор', tone: 'honey' },
  { key: 'error', label: 'ошибка', tone: 'ember' },
  { key: 'quarantine', label: 'карантин', tone: 'frost', hatch: true },
  { key: 'asleep', label: 'спит', tone: 'dusk' },
  { key: 'rollout', label: 'новая версия', tone: 'glacier', dashed: true, layer: 'structure' },
  { key: 'brood', label: 'расплод', tone: 'glacier', ring: true, layer: 'structure' },
  { key: 'dance', label: 'танец', tone: 'honey', arc: true, layer: 'dance' },
  { key: 'trace', label: 'свежий след', tone: 'frost', layer: 'traces' },
]

export const Legend = ({ visible, layers }: { visible: boolean; layers: Layers }) => (
  <ul className="legend" data-visible={visible} aria-label="Обозначения на сфере">
    {GLYPHS.filter((glyph) => !glyph.layer || layers[glyph.layer] > 0.5).map((glyph) => (
      <li key={glyph.key} className={`legend__item legend__item--${glyph.tone}`}>
        <svg viewBox="0 0 18 18" aria-hidden="true">
          {glyph.hatch && (
            <>
              <clipPath id="legend-hex">
                <path d={HEX} />
              </clipPath>
              <g clipPath="url(#legend-hex)" stroke="currentColor" strokeWidth="1" opacity="0.6">
                <path d="M0 6 6 0M0 12 12 0M0 18 18 0M6 18 18 6M12 18 18 12" />
              </g>
            </>
          )}
          {glyph.arc ? (
            <>
              <path d="M2.5 14.5Q6 3 15 7.5" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" opacity="0.7" />
              <circle cx="15" cy="7.5" r="2" fill="currentColor" />
            </>
          ) : (
            <path d={HEX} fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray={glyph.dashed ? '2.4 2' : undefined} />
          )}
          {glyph.ring && <circle cx="9" cy="9" r="2.6" fill="none" stroke="currentColor" strokeWidth="1" />}
        </svg>
        {glyph.label}
      </li>
    ))}
  </ul>
)
