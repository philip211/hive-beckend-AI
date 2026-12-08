import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import { attentionItems, type AttentionItem } from './attention'
import { formatInteger, plural } from './format'

const Chevron = () => (
  <svg className="attention__go" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
)

/** Where an item leads, said as the button's accessible name. */
const destination = (item: AttentionItem) =>
  'mechanism' in item.target ? 'открыть механизм' : 'group' in item.target ? 'открыть группу' : 'открыть соту'

/**
 * The overview's main question: does anything need a person? Each line leads to the place that
 * explains it: a mechanism, a group or one cell. When nothing does, it says so plainly.
 */
export const AttentionPanel = () => {
  const { hive, cells } = useHiveStore(useShallow((state) => ({ hive: state.hive, cells: state.cells })))
  const { setScreen, openGroup, select } = useHiveStore(
    useShallow((state) => ({ setScreen: state.setScreen, openGroup: state.openGroup, select: state.select })),
  )
  const list = useMemo(() => Object.values(cells), [cells])
  const items = useMemo(() => attentionItems(hive, list), [hive, list])
  const working = list.filter((cell) => cell.status === 'active' || cell.status === 'idle').length

  const open = (item: AttentionItem) => {
    if ('mechanism' in item.target) setScreen('mechanisms', item.target.mechanism)
    else if ('group' in item.target) openGroup(item.target.group)
    else select(item.target.cellId)
  }

  return (
    <section className="attention" aria-labelledby="attention-title">
      <h2 id="attention-title" className="section-title">
        Требует внимания
        <span className="section-title__hint">{items.length ? `${items.length} ${plural(items.length, ['пункт', 'пункта', 'пунктов'])}` : 'ничего'}</span>
      </h2>
      {items.length === 0 ? (
        <p className="attention__calm">
          Всё спокойно: {formatInteger(working)} сот в строю, сбоев и заторов нет, матка на связи.
        </p>
      ) : (
        <ul className="attention__list">
          {items.slice(0, 7).map((item) => (
            <li key={item.key}>
              <button type="button" className={`attention__item attention__item--${item.tone}`} onClick={() => open(item)}>
                <i aria-hidden="true" />
                <span className="attention__text">
                  <b>{item.title}</b>
                  <span>{item.detail}</span>
                </span>
                <span className="visually-hidden">, {destination(item)}</span>
                <Chevron />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
