import { useMemo } from 'react'
import { getGroupHistory } from '../../state/history'
import { useHiveStore } from '../../state/hiveStore'
import type { HiveCell } from '@hive/contracts'
import { EventList } from '../EventList'
import { formatInteger, formatPercent, plural } from '../format'
import { useAnimatedNumber } from '../hooks'
import { CellComb } from './CellComb'
import { StateBar, ThresholdField, Trend } from './charts'
import { summarizeGroup, type CellOrder } from './groupStats'
import { OrderSwitch } from './OrderSwitch'
import { Empty } from '../Empty'

type GroupViewProps = {
  name: string
  cells: HiveCell[]
  /** The group's cells in the order the comb shows them. */
  ordered: HiveCell[]
  order: CellOrder
  onOrder: (order: CellOrder) => void
}

const Figure = ({ value, unit, caption }: { value: string; unit?: string; caption: string }) => (
  <div className="figure">
    <span className="numeral numeral--md">
      {value}
      {unit && <span className="figure__unit">{unit}</span>}
    </span>
    <span className="caption">{caption}</span>
  </div>
)

export const GroupView = ({ name, cells, ordered, order, onOrder }: GroupViewProps) => {
  const summary = useMemo(() => summarizeGroup(name, cells), [name, cells])
  const allEvents = useHiveStore((state) => state.events)
  const storeCells = useHiveStore((state) => state.cells)
  const events = useMemo(
    () => allEvents.filter((event) => event.cellId && storeCells[event.cellId]?.group === name).slice(0, 5),
    [allEvents, storeCells, name],
  )
  const history = getGroupHistory(name)
  const rps = useAnimatedNumber(summary.rps)
  const load = useAnimatedNumber(summary.averageLoad * 100)
  const failing = summary.moments.some(({ moment }) => moment === 'error' || moment === 'quarantine')

  return (
    <>
      <div className="figures">
        <Figure value={`${summary.active}`} unit={`/${summary.total}`} caption="работают" />
        <Figure value={formatInteger(rps)} caption="запросов в секунду" />
        <Figure value={`${Math.round(load)}`} unit="%" caption="средняя нагрузка" />
      </div>

      <section className="inspector__section">
        <h3 className="section-title">
          Нагрузка
          <span className="section-title__hint">средняя по группе за 1,5 мин</span>
        </h3>
        <Trend values={history.load} tone={failing ? 'ember' : 'glacier'} label="Средняя нагрузка группы за последние полторы минуты" />
      </section>

      <section className="inspector__section">
        <h3 className="section-title">Состояние</h3>
        <StateBar summary={summary} />
      </section>

      <section className="inspector__section">
        <h3 className="section-title">
          Соты
          <OrderSwitch value={order} onChange={onOrder} />
        </h3>
        <CellComb cells={ordered} label={`Соты группы ${name}`} />
      </section>

      {summary.queue !== null && (
        <section className="inspector__section">
          <h3 className="section-title">
            Порог реакции
            <span className="section-title__hint">механизм 1</span>
          </h3>
          <ThresholdField summary={summary} />
        </section>
      )}

      {(summary.versions.length > 0 || summary.apps.length > 0) && (
        <section className="inspector__section inspector__split">
          {summary.versions.length > 0 && (
            <div>
              <h3 className="section-title">Версии</h3>
              <Shares rows={summary.versions} total={summary.total} />
            </div>
          )}
          {summary.apps.length > 0 && (
            <div>
              <h3 className="section-title">Приложения</h3>
              <Shares rows={summary.apps} total={summary.total} />
            </div>
          )}
        </section>
      )}

      <section className="inspector__section">
        <h3 className="section-title">
          Следы группы
          <span className="section-title__hint">из журнала улья</span>
        </h3>
        {events.length ? <EventList events={events} causes /> : <Empty className="inspector__empty">С соседями по группе пока ничего не случалось.</Empty>}
      </section>
    </>
  )
}

const Shares = ({ rows, total }: { rows: { label: string; count: number }[]; total: number }) => (
  <ul className="shares">
    {rows.slice(0, 4).map((row) => (
      <li key={row.label}>
        <span className="shares__label">{row.label}</span>
        <span className="shares__count" title={`${row.count} ${plural(row.count, ['сота', 'соты', 'сот'])}`}>
          {formatPercent(row.count / Math.max(1, total))}
        </span>
        <span className="shares__bar" aria-hidden="true">
          <span style={{ transform: `scaleX(${row.count / Math.max(1, total)})` }} />
        </span>
      </li>
    ))}
  </ul>
)
