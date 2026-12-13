import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import { attentionItems, type AttentionItem } from './attention'
import { formatInteger, plural } from './format'
import { Empty } from './Empty'
import { SkeletonItems } from './Skeleton'

const Chevron = () => (
  <svg className="attention__go" viewBox="0 0 16 16" aria-hidden="true">
    <path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
)

/** Where an item leads, said as the button's accessible name. */
const destination = (item: AttentionItem) =>
  'mechanism' in item.target
    ? 'открыть механизм'
    : 'group' in item.target
      ? 'открыть группу'
      : 'storage' in item.target
        ? 'открыть эволюцию хранилища'
        : 'открыть соту'

/**
 * The overview's main question: does anything need a person? Each line leads to the place that
 * explains it: a mechanism, a group or one cell. When nothing does, it says so plainly.
 */
export const AttentionPanel = () => {
  const { hive, cells, connection } = useHiveStore(useShallow((state) => ({ hive: state.hive, cells: state.cells, connection: state.connection })))
  const { setScreen, openGroup, select, setJournalView } = useHiveStore(
    useShallow((state) => ({ setScreen: state.setScreen, openGroup: state.openGroup, select: state.select, setJournalView: state.setJournalView })),
  )
  const list = useMemo(() => Object.values(cells), [cells])
  const items = useMemo(() => attentionItems(hive, list), [hive, list])
  const offline = connection === 'reconnecting' || connection === 'incompatible'
  const working = list.filter((cell) => cell.status === 'active' || cell.status === 'idle').length

  const open = (item: AttentionItem) => {
    if ('mechanism' in item.target) setScreen('mechanisms', item.target.mechanism)
    else if ('group' in item.target) openGroup(item.target.group)
    else if ('storage' in item.target) {
      setJournalView('storage')
      setScreen('journal')
    } else select(item.target.cellId)
  }

  return (
    <section className="attention" aria-labelledby="attention-title">
      <h2 id="attention-title" className="section-title">
        Требует внимания
        {list.length > 0 && !(offline && items.length === 0) && (
          <span className="section-title__hint">{items.length ? `${items.length} ${plural(items.length, ['пункт', 'пункта', 'пунктов'])}` : 'ничего'}</span>
        )}
      </h2>
      {list.length === 0 ? (
        <SkeletonItems count={2} label="Улей загружается" />
      ) : items.length === 0 && offline ? (
        // Calm cannot be claimed from figures frozen at the moment the link broke.
        <Empty className="attention__calm">Связи с ульем нет, поэтому сказать, что всё спокойно, нельзя. Цифры на экране — на момент обрыва.</Empty>
      ) : items.length === 0 ? (
        <Empty className="attention__calm">
          Всё спокойно: {formatInteger(working)} сот в строю, сбоев и заторов нет, матка на связи.
        </Empty>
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
