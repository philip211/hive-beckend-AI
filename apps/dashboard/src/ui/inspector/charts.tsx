import { useId } from 'react'
import { HISTORY_LENGTH, type CellMoment } from '../../state/history'
import type { HiveCell } from '@hive/contracts'
import { formatPercent } from '../format'
import { CELL_MOMENT_LABEL, MOMENT_LABEL, runsOf, type GroupSummary } from './groupStats'

const VIEW_W = 300
const VIEW_H = 64

const pathOf = (values: number[], max: number) => {
  // The newest sample sits at the right edge; a short history starts part-way across.
  const step = VIEW_W / (HISTORY_LENGTH - 1)
  const offset = (HISTORY_LENGTH - values.length) * step
  const points = values.map((value, i) => [offset + i * step, VIEW_H - 2 - (Math.min(value, max) / max) * (VIEW_H - 6)] as const)
  return { line: points.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(''), points, offset }
}

type TrendProps = {
  values: number[]
  /** A second series drawn dashed for comparison, e.g. the group's average. */
  reference?: number[]
  max?: number
  tone?: 'glacier' | 'ember' | 'honey'
  label: string
}

/** Load over the last minute and a half, stretched to the panel's width. */
export const Trend = ({ values, reference, max = 1, tone = 'glacier', label }: TrendProps) => {
  const gradient = useId()
  const main = values.length > 1 ? pathOf(values, max) : null
  const compare = reference && reference.length > 1 ? pathOf(reference, max) : null
  const last = main?.points[main.points.length - 1]

  return (
    <div className={`trend trend--${tone}`}>
      <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="none" role="img" aria-label={label}>
        <defs>
          <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.26" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((share) => (
          <line key={share} className="trend__grid" x1="0" x2={VIEW_W} y1={VIEW_H * share} y2={VIEW_H * share} />
        ))}
        {compare && <path className="trend__reference" d={compare.line} />}
        {main && (
          <>
            <path d={`${main.line}L${VIEW_W},${VIEW_H}L${main.offset},${VIEW_H}Z`} fill={`url(#${gradient})`} />
            <path className="trend__line" d={main.line} />
          </>
        )}
      </svg>
      {last && <i className="trend__dot" style={{ top: `${(last[1] / VIEW_H) * 100}%` }} aria-hidden="true" />}
    </div>
  )
}

/** How the group's cells split between states: one bar, then the counts. */
export const StateBar = ({ summary }: { summary: GroupSummary }) => (
  <div className="state-bar">
    <div className="state-bar__track" aria-hidden="true">
      {summary.moments.map(({ moment, count }) => (
        <span key={moment} className={`moment moment--${moment}`} style={{ flexGrow: count }} />
      ))}
    </div>
    <ul className="state-bar__legend">
      {summary.moments.map(({ moment, count }) => (
        <li key={moment}>
          <i className={`moment moment--${moment}`} aria-hidden="true" />
          {MOMENT_LABEL[moment]}
          <b>{count}</b>
        </li>
      ))}
    </ul>
  </div>
)

/**
 * Reaction thresholds (1): every cell has its own, and works while the shared queue is above it.
 * The shaded zone is where the queue reaches; lit ticks are the cells working right now.
 */
export const ThresholdField = ({ summary }: { summary: GroupSummary }) => {
  if (!summary.thresholds.length || summary.queue === null) return null
  const working = summary.thresholds.filter((cell) => cell.working).length
  return (
    <figure className="thresholds">
      <div className="thresholds__field" aria-hidden="true">
        <span className="thresholds__reach" style={{ width: `${summary.queue * 100}%` }} />
        {summary.thresholds.map((cell) => (
          <span key={cell.id} className="thresholds__tick" data-working={cell.working} style={{ left: `${cell.threshold * 100}%` }} />
        ))}
        <span
          className="thresholds__queue"
          data-edge={summary.queue < 0.2 ? 'start' : summary.queue > 0.8 ? 'end' : undefined}
          style={{ left: `${summary.queue * 100}%` }}
        >
          <span>очередь {formatPercent(summary.queue)}</span>
        </span>
      </div>
      <div className="axis" aria-hidden="true">
        <span>порог 0%</span>
        <span>100%</span>
      </div>
      <figcaption>
        Работают соты, чей порог ниже очереди: {working} из {summary.thresholds.length}. Растёт очередь, и в работу
        втягиваются соты с порогом повыше.
      </figcaption>
    </figure>
  )
}

/** Where this cell's load sits among the rest of its group. */
export const AmongNeighbours = ({ cell, group, rank }: { cell: HiveCell; group: HiveCell[]; rank: number | null }) => {
  const average = group.reduce((sum, other) => sum + other.load, 0) / Math.max(1, group.length)
  const sentence =
    rank === null
      ? 'В группе больше никого нет.'
      : rank >= 0.5
        ? `Нагрузка выше, чем у ${formatPercent(rank)} соседей.`
        : `Нагрузка ниже, чем у ${formatPercent(1 - rank)} соседей.`
  return (
    <figure className="neighbours">
      <div className="neighbours__field" aria-hidden="true">
        {group.map((other) =>
          other.id === cell.id ? null : <span key={other.id} className="neighbours__dot" style={{ left: `${other.load * 100}%` }} />,
        )}
        <span className="neighbours__average" style={{ left: `${average * 100}%` }} />
        <span className="neighbours__self" style={{ left: `${cell.load * 100}%` }} />
      </div>
      <div className="axis" aria-hidden="true">
        <span>0%</span>
        <span className="axis__average">среднее {formatPercent(average)}</span>
        <span>100%</span>
      </div>
      <figcaption>{sentence}</figcaption>
    </figure>
  )
}

const DURATION_ORDER: CellMoment[] = ['active', 'tremble', 'error', 'quarantine', 'offline', 'asleep', 'idle']

/** What the cell did, second by second, for the last minute and a half. */
export const StatusTrack = ({ states }: { states: CellMoment[] }) => {
  if (!states.length) return null
  const runs = runsOf(states)
  const seconds = new Map<CellMoment, number>()
  states.forEach((moment) => seconds.set(moment, (seconds.get(moment) ?? 0) + 1))
  const parts = DURATION_ORDER.filter((moment) => seconds.get(moment)).map(
    (moment) => `${CELL_MOMENT_LABEL[moment]} ${seconds.get(moment)} с`,
  )

  return (
    <figure className="track">
      <div className="track__bar" role="img" aria-label={`За ${states.length} с: ${parts.join(', ')}`}>
        {runs.map((run) => (
          <span key={run.from} className={`moment moment--${run.moment}`} style={{ width: `${(run.length / HISTORY_LENGTH) * 100}%` }} />
        ))}
      </div>
      <div className="axis" aria-hidden="true">
        <span>{states.length >= HISTORY_LENGTH ? '1,5 мин назад' : `${states.length} с назад`}</span>
        <span>сейчас</span>
      </div>
      <figcaption>{parts.join(', ').replace(/^./, (first) => first.toUpperCase())}.</figcaption>
    </figure>
  )
}
