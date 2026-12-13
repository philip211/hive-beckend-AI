import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { historyVersion, subscribeHistory } from '../../state/history'
import { useDisplayedCells } from '../../state/displayClock'
import { useHiveStore } from '../../state/hiveStore'
import type { HiveCell } from '@hive/contracts'
import { plural } from '../format'
import { TIER_LABEL } from '../labels'
import { CellView } from './CellView'
import { GroupView } from './GroupView'
import { orderCells, type CellOrder } from './groupStats'

type View = { kind: 'group'; group: string } | { kind: 'cell'; group: string; cellId: string }

const Chevron = ({ direction }: { direction: 'left' | 'right' }) => (
  <svg viewBox="0 0 16 16" aria-hidden="true">
    <path d={direction === 'left' ? 'M10 3.5 5.5 8l4.5 4.5' : 'M6 3.5 10.5 8 6 12.5'} fill="none" stroke="currentColor" strokeWidth="1.5" />
  </svg>
)

/**
 * The breakdown of a group or of one cell, docked on the right.
 * A group opens from the list on the left or the labels under the hive; a cell from the sphere,
 * the comb or the journal. From a cell, the group is one step back; Escape takes that step.
 */
export const Inspector = () => {
  const { selectedId, pinnedGroup, order, wide } = useHiveStore(
    useShallow((state) => ({ selectedId: state.selectedId, pinnedGroup: state.pinnedGroup, order: state.order, wide: state.wide })),
  )
  const cells = useDisplayedCells()
  const { select, openGroup, closeInspector } = useHiveStore(
    useShallow((state) => ({ select: state.select, openGroup: state.openGroup, closeInspector: state.closeInspector })),
  )
  // Charts read the history directly; this re-renders the panel once a second when a sample lands.
  useSyncExternalStore(subscribeHistory, historyVersion)

  const selected = selectedId ? cells[selectedId] : undefined
  const current: View | null = selected
    ? { kind: 'cell', group: selected.group, cellId: selected.id }
    : pinnedGroup
      ? { kind: 'group', group: pinnedGroup }
      : null

  // Keep showing the last view while the panel slides out.
  const lastView = useRef<View | null>(null)
  if (current) lastView.current = current
  const view = current ?? lastView.current

  const groupName = view?.group ?? null
  const groupCells = useMemo(
    () => (groupName ? order.flatMap((id) => (cells[id]?.group === groupName ? [cells[id]] : [])) : []),
    [order, cells, groupName],
  )

  // The comb's order is taken when the group opens or the person asks, then holds still.
  const [sort, setSort] = useState<{ order: CellOrder; nonce: number }>({ order: 'urgency', nonce: 0 })
  const latestCells = useRef(groupCells)
  latestCells.current = groupCells
  const sortedIds = useMemo(() => orderCells(latestCells.current, sort.order).map((cell) => cell.id), [groupName, sort])
  const ordered = useMemo(() => {
    const known = new Set(sortedIds)
    const byId = new Map(groupCells.map((cell) => [cell.id, cell]))
    const kept = sortedIds.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
    return [...kept, ...groupCells.filter((cell) => !known.has(cell.id))]
  }, [sortedIds, groupCells])

  const index = view?.kind === 'cell' ? ordered.findIndex((cell) => cell.id === view.cellId) : -1
  const step = (by: number) => {
    if (index < 0 || ordered.length < 2) return
    select(ordered[(index + by + ordered.length) % ordered.length].id)
  }

  // ← → step through the group while a cell is open, unless the comb is taking the arrows itself.
  const stepRef = useRef(step)
  stepRef.current = step
  const cellOpen = current?.kind === 'cell'
  useEffect(() => {
    if (!cellOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return
      if ((event.target as HTMLElement | null)?.closest?.('.comb__field, input, textarea, [role="tab"]')) return
      if (event.key === 'ArrowRight') stepRef.current(1)
      if (event.key === 'ArrowLeft') stepRef.current(-1)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cellOpen])

  // Between a group and a cell the content is new, so start from its top; stepping between cells keeps the place.
  const scroller = useRef<HTMLDivElement>(null)
  const viewKind = view?.kind
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 })
  }, [viewKind, groupName])

  if (!view || !groupName) return null
  const open = !!current
  const cell: HiveCell | undefined = view.kind === 'cell' ? cells[view.cellId] : undefined
  const sample = groupCells[0]
  const tabIndex = open ? 0 : -1

  return (
    <aside className="inspector" data-open={open} data-wide={wide && !!cell} aria-hidden={!open} aria-label={cell ? `Сота ${cell.name}` : `Группа ${groupName}`}>
      <div className="frame">
        <div className="frame__inner inspector__inner">
          <header className="inspector__head">
            {cell ? (
              <div className="inspector__nav">
                <button type="button" className="crumb" onClick={() => openGroup(groupName)} tabIndex={tabIndex}>
                  <Chevron direction="left" />
                  {groupName}
                </button>
                {ordered.length > 1 && index >= 0 && (
                  <span className="stepper">
                    <button type="button" onClick={() => step(-1)} aria-label="Предыдущая сота группы" tabIndex={tabIndex}>
                      <Chevron direction="left" />
                    </button>
                    <span>
                      {index + 1} из {ordered.length}
                    </span>
                    <button type="button" onClick={() => step(1)} aria-label="Следующая сота группы" tabIndex={tabIndex}>
                      <Chevron direction="right" />
                    </button>
                  </span>
                )}
              </div>
            ) : (
              <p className="inspector__kind">Разбор группы</p>
            )}
            <button type="button" className="close" onClick={closeInspector} aria-label="Закрыть разбор" tabIndex={tabIndex}>
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              </svg>
            </button>
          </header>

          <h2 className="inspector__name">
            <span className="arrive" key={cell?.name ?? groupName}>{cell?.name ?? groupName}</span>
          </h2>
          {!cell && sample && (
            <p className="caption inspector__about">
              {TIER_LABEL[sample.tier]}
              {groupCells.some((other) => other.brood) ? ', расплод: строгий SLO' : ''}, {groupCells.length}{' '}
              {plural(groupCells.length, ['сота', 'соты', 'сот'])}
              {sample.tier === 'mantle' ? '; зимой засыпает первой' : ''}
            </p>
          )}

          <div className="inspector__scroll" ref={scroller}>
          <div className="inspector__body" key={cell ? cell.id : groupName}>
            {cell ? (
              <CellView cell={cell} siblings={ordered} />
            ) : (
              <GroupView
                name={groupName}
                cells={groupCells}
                ordered={ordered}
                order={sort.order}
                onOrder={(next) => setSort((previous) => ({ order: next, nonce: previous.nonce + 1 }))}
              />
            )}
          </div>
          </div>
        </div>
      </div>
    </aside>
  )
}
