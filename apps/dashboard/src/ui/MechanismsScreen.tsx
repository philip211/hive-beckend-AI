import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import { focusedMechanism, MECHANISM_OF } from '../state/screens'
import type { HiveCell, SignalKind } from '@hive/contracts'
import { DanceFloor } from './DanceFloor'
import { EventList } from './EventList'
import { formatAgo, formatPercent, plural } from './format'
import { useNow } from './hooks'
import { ThresholdField } from './inspector/charts'
import { summarizeGroup } from './inspector/groupStats'
import { BREAKER_LABEL, describeEvent, LADDER_STEPS, THREAT_LABEL } from './labels'
import { liveStatus, MECHANISMS, type LiveContext } from './mechanisms'
import { PlanCard, useLatestPlan } from './PlanPanel'
import { Empty } from './Empty'

/** Everything the live status lines read, refreshed once a second and on every store change. */
const useLiveContext = (): LiveContext => {
  const { hive, cells, events, dances } = useHiveStore(
    useShallow((state) => ({ hive: state.hive, cells: state.cells, events: state.events, dances: state.dances })),
  )
  const now = useNow()
  const list = useMemo(() => Object.values(cells), [cells])
  return { hive, cells: list, events, dances, now, clock: performance.now() }
}

/** The mechanism being shown and whether the person picked it or it follows the hive. */
export const useFocusedMechanism = () => {
  const { pin, events } = useHiveStore(useShallow((state) => ({ pin: state.mechanismPin, events: state.events })))
  return { number: focusedMechanism(pin, events), pinned: pin !== null }
}

/**
 * The catalogue of the twelve mechanisms, numbered as in the architecture document.
 * Each line says what the mechanism is doing now; a lit marker means it is at work.
 */
export const MechanismList = () => {
  const context = useLiveContext()
  const { number, pinned } = useFocusedMechanism()
  const pinMechanism = useHiveStore((state) => state.pinMechanism)

  return (
    <section className="mechanisms" aria-labelledby="mechanisms-title">
      <h2 id="mechanisms-title" className="section-title">
        Двенадцать механизмов
        {pinned ? (
          <button type="button" className="text-button" onClick={() => pinMechanism(null)}>
            следить за ульем
          </button>
        ) : (
          <span className="section-title__hint">следим за ульем</span>
        )}
      </h2>
      <ol className="mechanisms__list">
        {MECHANISMS.map((mechanism) => {
          const status = liveStatus(mechanism.number, context)
          return (
            <li key={mechanism.number}>
              <button
                type="button"
                className="mechanism"
                aria-current={mechanism.number === number ? 'true' : undefined}
                data-busy={status.busy}
                onClick={() => pinMechanism(mechanism.number)}
              >
                <span className="mechanism__number">{mechanism.number}</span>
                <span className="mechanism__title">{mechanism.title}</span>
                <span className="mechanism__status">{status.text}</span>
              </button>
            </li>
          )
        })}
      </ol>
    </section>
  )
}

const CELLS: [string, string, string] = ['сота', 'соты', 'сот']

/** Cells as links, for mechanisms that act on a few named cells. */
const CellLinks = ({ cells, empty }: { cells: HiveCell[]; empty: string }) => {
  const select = useHiveStore((state) => state.select)
  if (!cells.length) return <Empty className="mechanism-live__empty">{empty}</Empty>
  return (
    <ul className="cell-links">
      {cells.slice(0, 8).map((cell) => (
        <li key={cell.id}>
          <button type="button" onClick={() => select(cell.id)}>
            {cell.name}
          </button>
        </li>
      ))}
      {cells.length > 8 && <li className="cell-links__more">и ещё {cells.length - 8}</li>}
    </ul>
  )
}

/** The live part of a mechanism: the data it works on, right now. */
const LiveData = ({ number, context }: { number: number; context: LiveContext }) => {
  const { hive, cells, events } = context
  const { plan, current } = useLatestPlan()

  switch (number) {
    case 1: {
      // The group under the most pressure shows thresholds best.
      const groups = new Map<string, HiveCell[]>()
      cells.forEach((cell) => groups.set(cell.group, [...(groups.get(cell.group) ?? []), cell]))
      const summaries = [...groups.entries()].map(([name, members]) => summarizeGroup(name, members))
      const busiest = summaries.filter((summary) => summary.queue !== null).sort((a, b) => b.queue! - a.queue!)[0]
      if (!busiest) return null
      return (
        <>
          <p className="mechanism-live__lead">Группа {busiest.name}, у неё сейчас самая длинная очередь</p>
          <ThresholdField summary={busiest} />
        </>
      )
    }
    case 2:
      return <DanceFloor />
    case 3:
      return <CellLinks cells={cells.filter((cell) => cell.trembling)} empty="Заторов нет: передача работы идёт вовремя." />
    case 4:
      return (
        <ul className="breakers">
          {hive.breakers.map((breaker) => (
            <li key={breaker.name} data-state={breaker.state}>
              <span className="breakers__name">{breaker.name}</span>
              <span className="breakers__state">
                {BREAKER_LABEL[breaker.state]}
                {breaker.state === 'open' ? `, запасной путь ${breaker.fallback}` : ''}
              </span>
            </li>
          ))}
        </ul>
      )
    case 5:
      return plan ? (
        <>
          {!current && <p className="mechanism-live__lead">Сейчас планов нет, последний был такой:</p>}
          <PlanCard plan={plan} />
        </>
      ) : (
        <Empty className="mechanism-live__empty">Матка ещё ничего не предлагала.</Empty>
      )
    case 6:
      return (
        <ol className="ladder-steps">
          <li data-on={hive.ladder === 0}>SLO в норме, ничего не нужно</li>
          {LADDER_STEPS.map((step, i) => (
            <li key={step} data-on={hive.ladder === i + 1} data-passed={hive.ladder > i + 1}>
              {step}
            </li>
          ))}
        </ol>
      )
    case 7: {
      const asleep = cells.filter((cell) => cell.status === 'asleep').length
      const mantle = cells.filter((cell) => cell.tier === 'mantle').length
      return (
        <p className="mechanism-live__lead">
          {hive.mode === 'winter'
            ? `Зима: спят ${asleep} из ${mantle} сот мантии, ядро работает.`
            : `Лето: работают все, в мантии ${mantle} ${plural(mantle, CELLS)}, они уснут первыми.`}
        </p>
      )
    }
    case 8:
      return (
        <div className="threat-live">
          <span className="meter meter--large" data-level={hive.threat} aria-hidden="true">
            {[1, 2, 3].map((level) => (
              <i key={level} data-on={hive.threat >= level} />
            ))}
          </span>
          <span>{THREAT_LABEL[hive.threat]}</span>
        </div>
      )
    case 9:
      return (
        <CellLinks
          cells={cells.filter((cell) => cell.status === 'quarantine' || cell.status === 'error')}
          empty="Больных сот нет: обход ничего не находит."
        />
      )
    case 10:
      return (
        <p className="mechanism-live__lead">
          {hive.queen.state === 'alive'
            ? `${hive.queen.leader} на связи, пульс раз в несколько секунд.`
            : hive.queen.state === 'silent'
              ? 'Матка молчит: соты работают по последним правилам, резерв готовится к выборам.'
              : `Выборы: ${hive.queen.candidates?.join(', ') ?? 'кандидаты'}.`}
        </p>
      )
    case 11:
      return events.length ? <EventList events={events.slice(0, 5)} causes /> : <Empty className="mechanism-live__empty">Журнал пока пуст.</Empty>
    case 12:
      return hive.swarm ? (
        <div className="swarm-live">
          <p className="mechanism-live__lead">
            {hive.swarm.stage === 'migrating' ? `«${hive.swarm.app}» переезжает в свой улей` : `У «${hive.swarm.app}» свой улей`}
          </p>
          <span className="swarm-live__bar" aria-hidden="true">
            <i style={{ transform: `scaleX(${hive.swarm.progress})` }} />
          </span>
          <span className="caption">переехало {formatPercent(hive.swarm.progress)}</span>
        </div>
      ) : (
        <Empty className="mechanism-live__empty">Ни одно приложение не переросло общий улей.</Empty>
      )
    default:
      return null
  }
}

/**
 * The mechanism's latest reaction and why it happened, in numbers: a self-regulating hive must
 * explain itself, or it becomes a black box.
 */
const LastDecision = ({ number }: { number: number }) => {
  const { events, cells } = useHiveStore(useShallow((state) => ({ events: state.events, cells: state.cells })))
  const now = useNow()
  const event = events.find((item) => item.cause && MECHANISM_OF[item.kind as SignalKind] === number)
  if (!event) return null
  const { subject, text } = describeEvent(event, cells)
  return (
    <section className="last-decision" aria-label="Последнее решение">
      <p className="last-decision__what">
        {subject && <b>{subject} </b>}
        {text}
        <time dateTime={new Date(event.at).toISOString()}>{formatAgo(event.at, now)}</time>
      </p>
      <p className="last-decision__why">
        <span>потому что</span> {event.cause}
      </p>
    </section>
  )
}

/** The selected mechanism: bees, backend, what to look for on the sphere, and its live data. */
export const MechanismDetail = () => {
  const context = useLiveContext()
  const { number } = useFocusedMechanism()
  const { scenario, control } = useHiveStore(useShallow((state) => ({ scenario: state.scenario, control: state.control })))
  const mechanism = MECHANISMS.find((item) => item.number === number) ?? MECHANISMS[0]
  const chapter = scenario?.chapters.find((item) => item.mechanisms.includes(mechanism.number))
  const canPlay = !!chapter && !!scenario?.controllable && !!control
  const pinMechanism = useHiveStore((state) => state.pinMechanism)
  const step = (by: number) => pinMechanism(((mechanism.number - 1 + by + MECHANISMS.length) % MECHANISMS.length) + 1)

  return (
    <aside className="mechanism-detail" aria-labelledby="mechanism-title">
      <div className="frame">
        <div className="frame__inner mechanism-detail__inner" key={mechanism.number}>
          <header className="mechanism-detail__head">
            <h2 id="mechanism-title" className="mechanism-detail__title">
              <span>{mechanism.number}</span>
              {mechanism.title}
            </h2>
            {/* The list is hidden on a phone, so the card steps through the mechanisms itself. */}
            <div className="mechanism-detail__step">
              <button type="button" aria-label="Предыдущий механизм" onClick={() => step(-1)}>
                ‹
              </button>
              <button type="button" aria-label="Следующий механизм" onClick={() => step(1)}>
                ›
              </button>
            </div>
          </header>
          <dl className="mechanism-detail__facts">
            <div>
              <dt>У пчёл</dt>
              <dd>{mechanism.bees}</dd>
            </div>
            <div>
              <dt>В бэкенде</dt>
              <dd>{mechanism.backend}</dd>
            </div>
            <div className="mechanism-detail__sphere">
              <dt>На сфере</dt>
              <dd>{mechanism.sphere}</dd>
            </div>
          </dl>
          <LastDecision number={mechanism.number} />
          <section className="mechanism-live">
            <h3 className="section-title">Сейчас</h3>
            <LiveData number={mechanism.number} context={context} />
          </section>
          {canPlay && (
            <button type="button" className="play" onClick={() => control?.({ type: 'jump', at: chapter.at })}>
              Сыграть главу «{chapter.title}»
            </button>
          )}
        </div>
      </div>
    </aside>
  )
}
