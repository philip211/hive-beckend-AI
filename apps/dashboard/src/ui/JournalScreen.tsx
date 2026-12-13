import { useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import { EventList } from './EventList'
import { plural } from './format'
import { useNow } from './hooks'
import { chainOf, chainSizes, countSince, filterJournal, JOURNAL_TOPICS, type JournalTopic } from './journal'
import { Empty } from './Empty'
import { StorageView } from './StorageView'

/** The last five minutes in five numbers, beside the journal. */
export const JournalSummary = () => {
  const events = useHiveStore((state) => state.events)
  const now = useNow()
  const counts = countSince(events, now - 5 * 60_000)
  const rows: [string, number][] = [
    ['сбоев', counts.failures],
    ['восстановлений', counts.recovered],
    ['карантинов', counts.quarantine],
    ['тревог', counts.alarms],
    ['планов матки', counts.plans],
  ]
  return (
    <section className="journal-summary" aria-labelledby="journal-summary-title">
      <h2 id="journal-summary-title" className="section-title">
        За 5 минут
      </h2>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label} data-zero={value === 0}>
            <dt>{label}</dt>
            <dd className="numeral numeral--sm">{value}</dd>
          </div>
        ))}
      </dl>
      <p className="journal-summary__note">
        Стигмергия (11): соты не получают приказов, они читают следы друг друга в этом журнале. На сфере подсвечены соты из
        свежих записей.
      </p>
    </section>
  )
}

const VIEWS = [
  { id: 'events', label: 'События' },
  { id: 'storage', label: 'Хранилище' },
] as const

/** The journal screen's panel: what happened in the hive, or how its storage has evolved. */
export const JournalPanel = () => {
  const { view, setView } = useHiveStore(useShallow((state) => ({ view: state.journalView, setView: state.setJournalView })))
  return (
    <aside className="journal" aria-label="Журнал">
      <div className="frame">
        <div className="frame__inner journal__inner">
          <span className="order-switch journal__views" role="group" aria-label="Что показывать в журнале">
            {VIEWS.map((item) => (
              <button key={item.id} type="button" aria-pressed={view === item.id} onClick={() => setView(item.id)}>
                {item.label}
              </button>
            ))}
          </span>
          {view === 'events' ? <JournalEvents /> : <StorageView />}
        </div>
      </div>
    </aside>
  )
}

/** The whole journal, newest first, filtered by topic and group. Pointing at a line lights its cell. */
const JournalEvents = () => {
  const { events, cells, hover } = useHiveStore(useShallow((state) => ({ events: state.events, cells: state.cells, hover: state.hover })))
  const [topic, setTopic] = useState<JournalTopic>('all')
  const [group, setGroup] = useState<string | null>(null)
  const [trace, setTrace] = useState<string | null>(null)
  const groups = useMemo(() => [...new Set(Object.values(cells).map((cell) => cell.group))].sort(), [cells])
  const sizes = useMemo(() => chainSizes(events), [events])
  // An open chain replaces the filters: it is read from the cause to the last reaction.
  const chain = useMemo(() => (trace ? chainOf(events, trace) : null), [events, trace])
  const filtered = useMemo(() => filterJournal(events, cells, topic, group), [events, cells, topic, group])
  const shown = chain ?? filtered

  return (
    <>
          <header className="journal__head">
            <h2 id="journal-title" className="section-title">
              Журнал улья
              <span className="section-title__hint">
                {shown.length} из {events.length}
              </span>
            </h2>
            {chain ? (
              <div className="journal__chain">
                <p>
                  Цепочка решений: {chain.length} {plural(chain.length, ['событие', 'события', 'событий'])} от причины к последней
                  реакции, общий traceId <code>{trace?.slice(0, 8)}</code>.
                </p>
                <button type="button" className="text-button" onClick={() => setTrace(null)}>
                  Весь журнал
                </button>
              </div>
            ) : (
              <div className="journal__filters">
                <span className="order-switch" role="group" aria-label="Что показывать">
                  {JOURNAL_TOPICS.map((item) => (
                    <button key={item.id} type="button" aria-pressed={topic === item.id} onClick={() => setTopic(item.id)}>
                      {item.label}
                    </button>
                  ))}
                </span>
                <label className="journal__group">
                  <span className="visually-hidden">Группа</span>
                  <select value={group ?? ''} onChange={(event) => setGroup(event.target.value || null)}>
                    <option value="">все группы</option>
                    {groups.map((name) => (
                      <option key={name} value={name}>
                        {name}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}
          </header>
          <div
            className="journal__scroll"
            onPointerOver={(event) => {
              const line = (event.target as HTMLElement).closest<HTMLElement>('[data-cell]')
              hover(line?.dataset.cell ?? null)
            }}
            onPointerLeave={() => hover(null)}
          >
            {shown.length ? (
              <EventList events={shown} causes chains={{ sizes, open: trace, onOpen: setTrace }} />
            ) : (
              <Empty className="inspector__empty">
                {events.length ? 'Под этот фильтр записей нет. Попробуйте «Все» или другую группу.' : 'Журнал пока пуст.'}
              </Empty>
            )}
          </div>
    </>
  )
}
