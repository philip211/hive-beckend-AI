import { useMemo, useState, type KeyboardEvent } from 'react'
import { momentOf } from '../../state/history'
import { useHiveStore } from '../../state/hiveStore'
import type { HiveCell } from '@hive/contracts'
import { formatPercent } from '../format'
import { STAGE_LABEL, STATUS_LABEL } from '../labels'

/** Width the comb is laid out for: the inspector's inner width. */
const WIDTH = 314
const GAP = 2.4

/** Pointy-top hexagon around the origin, the same shape as the hive's mark. */
const hexPath = (r: number) => {
  const points = Array.from({ length: 6 }, (_, k) => {
    const angle = (Math.PI / 3) * k - Math.PI / 2
    return `${(Math.cos(angle) * r).toFixed(2)},${(Math.sin(angle) * r).toFixed(2)}`
  })
  return `M${points.join('L')}Z`
}

/** The largest cells that still keep the comb under `maxHeight`. */
export const combLayout = (count: number, maxHeight: number, largest: number) => {
  for (let r = largest; r >= 4; r -= 0.5) {
    const width = Math.sqrt(3) * r
    const pitch = width + GAP
    const columns = Math.max(1, Math.floor((WIDTH - width / 2 - pitch / 2) / pitch) + 1)
    const rows = Math.ceil(count / columns)
    const rowStep = 1.5 * r + GAP * 0.87
    const height = (rows - 1) * rowStep + 2 * r + 2
    if (height <= maxHeight || r <= 4) return { r, width, pitch, columns, rowStep, height }
  }
  throw new Error('unreachable')
}

type CellCombProps = {
  cells: HiveCell[]
  /** The open cell, outlined. */
  currentId?: string | null
  compact?: boolean
  label: string
}

/**
 * The group unrolled from the sphere into a flat comb, in the sphere's own colours:
 * brightness is load, red is failure, honey is tremor, indigo is sleep, a dashed edge is a new version.
 * Pointing at a cell lights it on the sphere; a click or Enter opens it. Arrow keys walk the comb.
 */
export const CellComb = ({ cells, currentId, compact = false, label }: CellCombProps) => {
  const hover = useHiveStore((state) => state.hover)
  const select = useHiveStore((state) => state.select)
  const hoveredId = useHiveStore((state) => state.hoveredId)
  const [cursor, setCursor] = useState<number | null>(null)

  const layout = useMemo(() => combLayout(cells.length, compact ? 70 : 150, compact ? 6.5 : 9.5), [cells.length, compact])
  const hex = useMemo(() => hexPath(layout.r), [layout.r])

  const positionOf = (index: number) => {
    const row = Math.floor(index / layout.columns)
    const column = index % layout.columns
    return [layout.width / 2 + 1 + column * layout.pitch + (row % 2 ? layout.pitch / 2 : 0), layout.r + 1 + row * layout.rowStep] as const
  }

  const moveCursor = (index: number) => {
    const next = Math.max(0, Math.min(cells.length - 1, index))
    setCursor(next)
    hover(cells[next]?.id ?? null)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const at = cursor ?? Math.max(0, cells.findIndex((cell) => cell.id === currentId))
    const moves: Record<string, number> = {
      ArrowRight: at + 1,
      ArrowLeft: at - 1,
      ArrowDown: at + layout.columns,
      ArrowUp: at - layout.columns,
      Home: 0,
      End: cells.length - 1,
    }
    if (event.key in moves) {
      event.preventDefault()
      event.stopPropagation()
      moveCursor(moves[event.key])
    } else if ((event.key === 'Enter' || event.key === ' ') && cursor !== null && cells[cursor]) {
      event.preventDefault()
      select(cells[cursor].id)
    }
  }

  const pointed = cursor !== null ? cells[cursor] : cells.find((cell) => cell.id === hoveredId)
  const readout = pointed ?? (compact ? undefined : null)

  return (
    <div className="comb" data-compact={compact}>
      <div
        className="comb__field"
        role="group"
        tabIndex={0}
        aria-label={`${label}: стрелки выбирают соту, Enter открывает`}
        onKeyDown={onKeyDown}
        onFocus={() => cursor === null && moveCursor(Math.max(0, cells.findIndex((cell) => cell.id === currentId)))}
        onBlur={() => {
          setCursor(null)
          hover(null)
        }}
      >
        <svg width={WIDTH} height={layout.height} viewBox={`0 0 ${WIDTH} ${layout.height}`} aria-hidden="true">
          <defs>
            <pattern id="comb-hatch" width="3" height="3" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="1.4" height="3" fill="currentColor" />
            </pattern>
          </defs>
          {cells.map((cell, index) => {
            const [x, y] = positionOf(index)
            const moment = momentOf(cell)
            const rolling = cell.stage && cell.stage !== 'full'
            return (
              <path
                key={cell.id}
                d={hex}
                transform={`translate(${x.toFixed(1)} ${y.toFixed(1)})`}
                className={`comb__cell comb__cell--${moment}`}
                style={{ ['--load' as string]: cell.load.toFixed(2) }}
                data-rolling={rolling || undefined}
                data-current={cell.id === currentId || undefined}
                data-pointed={cell.id === pointed?.id || undefined}
                onPointerEnter={() => hover(cell.id)}
                onPointerLeave={() => hover(null)}
                onClick={() => select(cell.id)}
              />
            )
          })}
        </svg>
      </div>
      {readout !== undefined && (
        <p className="comb__readout" aria-live="polite">
          {readout ? (
            <>
              <b>{readout.name}</b>
              <span className={`status status--${readout.trembling ? 'tremble' : readout.status}`}>
                <i aria-hidden="true" />
                {readout.trembling ? 'Тремор' : STATUS_LABEL[readout.status]}
              </span>
              <span>{formatPercent(readout.load)}</span>
              {readout.stage && readout.stage !== 'full' && <span>{STAGE_LABEL[readout.stage]}</span>}
            </>
          ) : (
            <span className="comb__hint">Наведите, чтобы найти соту на сфере.</span>
          )}
        </p>
      )}
    </div>
  )
}
