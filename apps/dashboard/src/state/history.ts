import type { HiveCell } from '@hive/contracts'

/**
 * Recent history of every cell and group, sampled once a second.
 * Kept outside React state: only the inspector reads it, and it would otherwise re-render
 * the whole interface every second.
 */

/** One and a half minutes at one sample a second. */
export const HISTORY_LENGTH = 90
export const SAMPLE_MS = 1000

/** What the cell was doing in a sample: its status, or "tremble" while it trembles (3). */
export type CellMoment = HiveCell['status'] | 'tremble'

export type CellHistory = { load: number[]; rps: number[]; state: CellMoment[] }
export type GroupHistory = { load: number[]; rps: number[]; active: number[] }

const cellHistory = new Map<string, CellHistory>()
const groupHistory = new Map<string, GroupHistory>()
const listeners = new Set<() => void>()
let samples = 0

const push = <T,>(series: T[], value: T) => {
  series.push(value)
  if (series.length > HISTORY_LENGTH) series.shift()
}

export const momentOf = (cell: Pick<HiveCell, 'status' | 'trembling'>): CellMoment => (cell.trembling ? 'tremble' : cell.status)

/** Takes one sample of every cell and every group, then tells the inspector. */
export const sampleHistory = (cells: Iterable<HiveCell>) => {
  const groups = new Map<string, { load: number; rps: number; active: number; count: number }>()
  for (const cell of cells) {
    const history = cellHistory.get(cell.id) ?? { load: [], rps: [], state: [] }
    push(history.load, cell.load)
    push(history.rps, cell.rps ?? 0)
    push(history.state, momentOf(cell))
    cellHistory.set(cell.id, history)

    const group = groups.get(cell.group) ?? { load: 0, rps: 0, active: 0, count: 0 }
    group.load += cell.load
    group.rps += cell.rps ?? 0
    group.active += cell.status === 'active' ? 1 : 0
    group.count += 1
    groups.set(cell.group, group)
  }
  groups.forEach((sum, name) => {
    const history = groupHistory.get(name) ?? { load: [], rps: [], active: [] }
    push(history.load, sum.load / sum.count)
    push(history.rps, sum.rps)
    push(history.active, sum.active)
    groupHistory.set(name, history)
  })
  samples += 1
  listeners.forEach((listener) => listener())
}

const EMPTY_CELL: CellHistory = { load: [], rps: [], state: [] }
const EMPTY_GROUP: GroupHistory = { load: [], rps: [], active: [] }

export const getCellHistory = (id: string) => cellHistory.get(id) ?? EMPTY_CELL
export const getGroupHistory = (name: string) => groupHistory.get(name) ?? EMPTY_GROUP

export const forgetCell = (id: string) => cellHistory.delete(id)

export const clearHistory = () => {
  cellHistory.clear()
  groupHistory.clear()
  samples = 0
}

/** For useSyncExternalStore: the number of samples taken so far changes once a second. */
export const subscribeHistory = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export const historyVersion = () => samples
