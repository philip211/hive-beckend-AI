import { useMemo } from 'react'
import { getCellHistory, getGroupHistory } from '../../state/history'
import { useHiveStore } from '../../state/hiveStore'
import type { HiveCell } from '@hive/contracts'
import { BroodMark } from '../BroodMark'
import { EventList } from '../EventList'
import { formatClock, formatInteger, formatPercent } from '../format'
import { useAnimatedNumber } from '../hooks'
import { STAGE_LABEL, STATUS_LABEL, TIER_LABEL } from '../labels'
import { CellComb } from './CellComb'
import { AmongNeighbours, StatusTrack, Trend } from './charts'
import { loadRank } from './groupStats'

/** Queue depth against the cell's own reaction threshold (1): the cell works when the bar passes the tick. */
const ThresholdBar = ({ queue, threshold }: { queue: number; threshold: number }) => (
  <span className="threshold" aria-hidden="true">
    <span className="threshold__queue" data-over={queue > threshold} style={{ transform: `scaleX(${queue})` }} />
    <span className="threshold__tick" style={{ left: `${threshold * 100}%` }} />
  </span>
)

type CellViewProps = {
  cell: HiveCell
  /** The cell's group, in the comb's order. */
  siblings: HiveCell[]
}

export const CellView = ({ cell, siblings }: CellViewProps) => {
  const allEvents = useHiveStore((state) => state.events)
  const events = useMemo(() => allEvents.filter((event) => event.cellId === cell.id).slice(0, 5), [allEvents, cell.id])
  const history = getCellHistory(cell.id)
  const groupHistory = getGroupHistory(cell.group)
  const load = useAnimatedNumber(cell.load * 100, 450)
  const failing = cell.status === 'error' || cell.status === 'quarantine'
  const working = cell.status === 'active' || cell.status === 'idle'

  return (
    <>
      <div className="chips">
        <span className={`status status--${cell.trembling ? 'tremble' : cell.status}`}>
          <i aria-hidden="true" />
          {cell.trembling ? 'Тремор: затор на передаче' : STATUS_LABEL[cell.status]}
        </span>
        <span className="chip">{TIER_LABEL[cell.tier]}</span>
        {cell.brood && (
          <span className="chip chip--brood">
            <BroodMark /> Расплод, строгий SLO
          </span>
        )}
      </div>

      <section className="inspector__section">
        <div className="inspector__load">
          <div>
            <span className="numeral numeral--lg">{Math.round(load)}</span>
            <span className="numeral-unit">%</span>
            <span className="caption">нагрузка</span>
          </div>
          <ul className="trend-legend" aria-hidden="true">
            <li className="trend-legend__self">сота</li>
            <li className="trend-legend__group">средняя по группе</li>
          </ul>
        </div>
        <Trend
          values={history.load}
          reference={groupHistory.load}
          tone={failing ? 'ember' : cell.trembling ? 'honey' : 'glacier'}
          label="Нагрузка соты и средняя по группе за последние полторы минуты"
        />
      </section>

      {working && siblings.length > 1 && (
        <section className="inspector__section">
          <h3 className="section-title">
            Среди соседей
            <span className="section-title__hint">нагрузка сот группы</span>
          </h3>
          <AmongNeighbours cell={cell} group={siblings} rank={loadRank(cell, siblings)} />
        </section>
      )}

      {history.state.length > 1 && (
        <section className="inspector__section">
          <h3 className="section-title">Что делала</h3>
          <StatusTrack states={history.state} />
        </section>
      )}

      <section className="inspector__section">
        <dl className="facts">
          {cell.queueDepth !== undefined && cell.threshold !== undefined && (
            <div className="facts__wide">
              <dt>
                Очередь {formatPercent(cell.queueDepth)} при пороге {formatPercent(cell.threshold)}
              </dt>
              <dd>
                <ThresholdBar queue={cell.queueDepth} threshold={cell.threshold} />
              </dd>
            </div>
          )}
          {cell.handoffWaitMs !== undefined && (
            <div>
              <dt>Ожидание передачи</dt>
              <dd className={cell.trembling ? 'facts__honey' : undefined}>{formatInteger(cell.handoffWaitMs)} мс</dd>
            </div>
          )}
          {cell.rps !== undefined && (
            <div>
              <dt>Запросов в секунду</dt>
              <dd>{formatInteger(cell.rps)}</dd>
            </div>
          )}
          {cell.app && (
            <div>
              <dt>Приложение</dt>
              <dd>{cell.app}</dd>
            </div>
          )}
          {cell.version && (
            <div>
              <dt>Версия</dt>
              <dd>
                {cell.version}
                {cell.stage && cell.stage !== 'full' ? `, ${STAGE_LABEL[cell.stage]}` : ''}
              </dd>
            </div>
          )}
          {cell.respawnedAt && (
            <div>
              <dt>Пересоздана</dt>
              <dd>{formatClock(cell.respawnedAt)}</dd>
            </div>
          )}
          <div>
            <dt>Обновлено</dt>
            <dd>{formatClock(cell.updatedAt)}</dd>
          </div>
          <div>
            <dt>Идентификатор</dt>
            <dd className="facts__id">{cell.id}</dd>
          </div>
        </dl>
      </section>

      <section className="inspector__section">
        <h3 className="section-title">
          Следы соты
          <span className="section-title__hint">из журнала улья</span>
        </h3>
        {events.length ? (
          <EventList events={events} currentCellId={cell.id} causes />
        ) : (
          <p className="inspector__empty">Сота не попадала в журнал: не падала, не дрожала, на карантин не уходила.</p>
        )}
      </section>

      {siblings.length > 1 && (
        <section className="inspector__section">
          <h3 className="section-title">
            Соседи по группе
            <span className="section-title__hint">← → листают</span>
          </h3>
          <CellComb cells={siblings} currentId={cell.id} compact label={`Соседи по группе ${cell.group}`} />
        </section>
      )}
    </>
  )
}
