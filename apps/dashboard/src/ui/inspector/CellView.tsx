import { useState } from 'react'
import { getCellHistory, getGroupHistory } from '../../state/history'
import type { HiveCell } from '@hive/contracts'
import { CopyButton, Tabs } from '../kit/kit'
import { BroodMark } from '../BroodMark'
import { formatClock, formatInteger } from '../format'
import { useAnimatedNumber } from '../hooks'
import { STAGE_LABEL, STATUS_LABEL, TIER_LABEL } from '../labels'
import { CellComb } from './CellComb'
import { CellTerminal } from './CellTerminal'
import { AmongNeighbours, StatusTrack, Trend } from './charts'
import { loadRank } from './groupStats'
import { groupReaction, thresholdReason } from './thresholdReason'

/** Queue depth against the cell's own reaction threshold (1): the cell works when the bar passes the tick. */
const ThresholdBar = ({ queue, threshold }: { queue: number; threshold: number }) => (
  <span className="threshold" aria-hidden="true">
    <span className="threshold__queue" data-over={queue > threshold} style={{ transform: `scaleX(${queue})` }} />
    <span className="threshold__tick" style={{ left: `${threshold * 100}%` }} />
  </span>
)

type CellTab = 'terminal' | 'data' | 'manifest' | 'history' | 'links'

const CELL_TABS: { id: CellTab; label: string }[] = [
  { id: 'terminal', label: 'Терминал' },
  { id: 'data', label: 'Данные' },
  { id: 'manifest', label: 'Манифест' },
  { id: 'history', label: 'История' },
  { id: 'links', label: 'Связи' },
]

/** The tab outlives the cell: stepping through a group with ← → keeps you on the same tab. */
let lastTab: CellTab = 'terminal'

/**
 * What the hive knows about the cell, written as its manifest. Only fields the stream really reports:
 * nothing here is made up to look complete.
 */
const manifestOf = (cell: HiveCell) =>
  [
    `cell: ${cell.id}`,
    `service: ${cell.name}`,
    `group: ${cell.group}`,
    `tier: ${cell.tier}`,
    `brood: ${cell.brood}${cell.brood ? '   # строгий SLO' : ''}`,
    cell.app ? `app: ${cell.app}` : null,
    cell.version ? `version: ${cell.version}` : null,
    cell.stage ? `rollout: ${cell.stage}` : null,
    cell.threshold !== undefined ? `threshold: ${cell.threshold.toFixed(2)}   # порог реакции на очередь` : null,
  ]
    .filter(Boolean)
    .join('\n')

type CellViewProps = {
  cell: HiveCell
  /** The cell's group, in the comb's order. */
  siblings: HiveCell[]
}

export const CellView = ({ cell, siblings }: CellViewProps) => {
  const history = getCellHistory(cell.id)
  const groupHistory = getGroupHistory(cell.group)
  const load = useAnimatedNumber(cell.load * 100)
  const failing = cell.status === 'error' || cell.status === 'quarantine'
  const working = cell.status === 'active' || cell.status === 'idle'
  const reason = thresholdReason(cell, history.state)
  const reaction = groupReaction(siblings)
  const [tab, setTab] = useState<CellTab>(lastTab)
  const chooseTab = (next: CellTab) => {
    lastTab = next
    setTab(next)
  }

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

      <Tabs items={CELL_TABS} value={tab} onChange={chooseTab} label="Разделы соты" />

      {tab === 'terminal' && (
        <section className="inspector__section">
          <h3 className="section-title">
            Терминал соты
            <span className="section-title__hint">поток её событий</span>
          </h3>
          <CellTerminal cell={cell} />
        </section>
      )}

      {tab === 'data' && (
        <>
          {reason && cell.queueDepth !== undefined && cell.threshold !== undefined && (
            <section className="inspector__section">
              <h3 className="section-title">
                Порог реакции
                <span className="section-title__hint">почему сота так себя ведёт</span>
              </h3>
              <ThresholdBar queue={cell.queueDepth} threshold={cell.threshold} />
              <p className="inspector__reason">{reason}</p>
              {reaction && <p className="inspector__reason inspector__reason--quiet">{reaction}</p>}
            </section>
          )}
          <section className="inspector__section">
            <dl className="facts">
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
        </>
      )}

      {tab === 'manifest' && (
        <section className="inspector__section">
          <h3 className="section-title">
            Манифест
            <span className="section-title__hint">что о соте сообщает поток</span>
          </h3>
          <div className="code-block">
            <pre className="mono">{manifestOf(cell)}</pre>
            <CopyButton text={manifestOf(cell)} label="Скопировать манифест" />
          </div>
        </section>
      )}

      {tab === 'history' && (
        <section className="inspector__section">
          <h3 className="section-title">
            Что делала
            <span className="section-title__hint">последние полторы минуты</span>
          </h3>
          {history.state.length > 1 ? <StatusTrack states={history.state} /> : <p className="inspector__reason inspector__reason--quiet">История копится с момента, как дашборд открыт.</p>}
          <dl className="facts">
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
          </dl>
        </section>
      )}

      {tab === 'links' && (
        <>
          {working && siblings.length > 1 && (
            <section className="inspector__section">
              <h3 className="section-title">
                Среди соседей
                <span className="section-title__hint">нагрузка сот группы</span>
              </h3>
              <AmongNeighbours cell={cell} group={siblings} rank={loadRank(cell, siblings)} />
            </section>
          )}
          {siblings.length > 1 ? (
            <section className="inspector__section">
              <h3 className="section-title">
                Соседи по группе
                <span className="section-title__hint">← → листают</span>
              </h3>
              <CellComb cells={siblings} currentId={cell.id} compact label={`Соседи по группе ${cell.group}`} />
            </section>
          ) : (
            <p className="inspector__reason inspector__reason--quiet">Сота одна в своей группе.</p>
          )}
        </>
      )}
    </>
  )
}
