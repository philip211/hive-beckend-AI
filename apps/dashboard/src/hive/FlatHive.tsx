import { useMemo } from 'react'
import type { HiveCell } from '@hive/contracts'
import { useHiveStore } from '../state/hiveStore'

/**
 * The hive without 3D: one honeycomb per group, a hexagon per cell, coloured by status. For weak
 * machines and for people who find the sphere too much. On a phone the summary covers the scene, so
 * there the setting only means no WebGL.
 * Clicking a cell selects it, exactly as on the sphere, so the inspector and every page work the same.
 */

const R = 7
const W = Math.sqrt(3) * R
const ROW = 1.5 * R
const HEX = Array.from({ length: 6 }, (_, i) => {
  const angle = (Math.PI / 3) * i - Math.PI / 2
  return `${(Math.cos(angle) * (R - 0.8)).toFixed(2)},${(Math.sin(angle) * (R - 0.8)).toFixed(2)}`
}).join(' ')

const STATUS_LABEL: Record<HiveCell['status'], string> = {
  active: 'работает',
  idle: 'ждёт',
  error: 'ошибка',
  offline: 'нет связи',
  quarantine: 'карантин',
  asleep: 'спит',
}

const Comb = ({ group, cells }: { group: string; cells: HiveCell[] }) => {
  const selectedId = useHiveStore((state) => state.selectedId)
  const select = useHiveStore((state) => state.select)
  const hover = useHiveStore((state) => state.hover)
  const columns = Math.max(4, Math.ceil(Math.sqrt(cells.length * 1.8)))
  const rows = Math.ceil(cells.length / columns)
  const failing = cells.filter((cell) => cell.status === 'error').length
  return (
    <section className="flat-hive__comb">
      <h2 className="flat-hive__group">
        {group} <span className="muted">{cells.length}</span>
        {failing > 0 && <span className="text-alarm"> · {failing} с ошибкой</span>}
      </h2>
      <svg
        viewBox={`${-W / 2 - 1} ${-R - 1} ${columns * W + W / 2 + 2} ${(rows - 1) * ROW + 2 * R + 2}`}
        width={columns * W + W / 2 + 2}
        role="group"
        aria-label={`Группа ${group}, сот: ${cells.length}`}
      >
        {cells.map((cell, index) => {
          const row = Math.floor(index / columns)
          const x = (index % columns) * W + (row % 2 ? W / 2 : 0)
          const y = row * ROW
          return (
            <polygon
              key={cell.id}
              points={HEX}
              transform={`translate(${x.toFixed(2)} ${y.toFixed(2)})`}
              className="flat-hive__cell"
              data-status={cell.status}
              data-selected={cell.id === selectedId}
              data-trembling={cell.trembling || undefined}
              style={{ opacity: cell.status === 'active' ? 0.55 + 0.45 * cell.load : undefined }}
              onClick={() => select(cell.id)}
              onPointerEnter={() => hover(cell.id)}
              onPointerLeave={() => hover(null)}
            >
              <title>{`${cell.name} · ${STATUS_LABEL[cell.status]} · нагрузка ${Math.round(cell.load * 100)}%${cell.app ? ` · ${cell.app}` : ''}`}</title>
            </polygon>
          )
        })}
      </svg>
    </section>
  )
}

export const FlatHive = () => {
  const order = useHiveStore((state) => state.order)
  const cells = useHiveStore((state) => state.cells)
  const groups = useMemo(() => {
    const byGroup = new Map<string, HiveCell[]>()
    for (const id of order) {
      const cell = cells[id]
      if (!cell) continue
      const list = byGroup.get(cell.group) ?? []
      list.push(cell)
      byGroup.set(cell.group, list)
    }
    return [...byGroup.entries()]
  }, [order, cells])

  return (
    <div className="flat-hive" aria-label="Улей плоско: соты по группам, по соте можно кликнуть">
      {groups.length === 0 && <p className="muted flat-hive__empty">Сот пока нет: улей ещё не прислал ни одной.</p>}
      {groups.map(([group, list]) => (
        <Comb key={group} group={group} cells={list} />
      ))}
    </div>
  )
}
