import { momentOf, type CellMoment } from '../../state/history'
import type { HiveCell } from '@hive/contracts'
import { STAGE_LABEL } from '../labels'

/** Order of states from the most to the least urgent: problems first, then work, then rest. */
export const MOMENT_ORDER: CellMoment[] = ['error', 'quarantine', 'tremble', 'offline', 'active', 'idle', 'asleep']

export const MOMENT_LABEL: Record<CellMoment, string> = {
  error: 'Ошибка',
  quarantine: 'Карантин',
  tremble: 'Тремор',
  offline: 'Отключены',
  active: 'Работают',
  idle: 'Ждут работы',
  asleep: 'Спят',
}

/** The same states for one cell, in the past tense: what it did during the last minute and a half. */
export const CELL_MOMENT_LABEL: Record<CellMoment, string> = {
  error: 'в ошибке',
  quarantine: 'на карантине',
  tremble: 'тремор',
  offline: 'отключена',
  active: 'работала',
  idle: 'ждала работы',
  asleep: 'спала',
}

export type CellOrder = 'urgency' | 'load'

const urgency = (cell: HiveCell) => MOMENT_ORDER.indexOf(momentOf(cell))

/**
 * Cells for the honeycomb: by urgency (problems first, the busiest next) or simply by load.
 * Ties keep the slot order, so the comb does not shuffle while nothing changes.
 */
export const orderCells = (cells: HiveCell[], by: CellOrder) =>
  cells
    .map((cell, index) => ({ cell, index }))
    .sort((a, b) => {
      if (by === 'urgency') {
        const byState = urgency(a.cell) - urgency(b.cell)
        if (byState) return byState
      }
      const byLoad = b.cell.load - a.cell.load
      return Math.abs(byLoad) > 0.02 ? byLoad : a.index - b.index
    })
    .map(({ cell }) => cell)

export type GroupSummary = {
  name: string
  total: number
  tier: HiveCell['tier']
  brood: boolean
  /** Cells per state, in MOMENT_ORDER; states with no cells are left out. */
  moments: { moment: CellMoment; count: number }[]
  active: number
  rps: number
  averageLoad: number
  /** The group's queue depth (1): every cell of a service sees the same queue. */
  queue: number | null
  /** Cells that know their reaction threshold, lowest first. */
  thresholds: { id: string; threshold: number; working: boolean }[]
  versions: { label: string; count: number }[]
  apps: { label: string; count: number }[]
}

const countBy = (values: string[]) => {
  const counts = new Map<string, number>()
  values.forEach((value) => counts.set(value, (counts.get(value) ?? 0) + 1))
  return [...counts.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
}

const versionLabel = (cell: HiveCell) =>
  cell.version ? `${cell.version}${cell.stage && cell.stage !== 'full' ? `, ${STAGE_LABEL[cell.stage]}` : ''}` : ''

export const summarizeGroup = (name: string, cells: HiveCell[]): GroupSummary => {
  const moments = new Map<CellMoment, number>()
  let active = 0
  let rps = 0
  let load = 0
  let queue = 0
  let queued = 0
  for (const cell of cells) {
    const moment = momentOf(cell)
    moments.set(moment, (moments.get(moment) ?? 0) + 1)
    if (cell.status === 'active') active += 1
    rps += cell.rps ?? 0
    load += cell.load
    if (cell.queueDepth !== undefined) {
      queue += cell.queueDepth
      queued += 1
    }
  }

  return {
    name,
    total: cells.length,
    tier: cells[0]?.tier ?? 'core',
    brood: cells.some((cell) => cell.brood),
    moments: MOMENT_ORDER.flatMap((moment) => (moments.get(moment) ? [{ moment, count: moments.get(moment)! }] : [])),
    active,
    rps,
    averageLoad: cells.length ? load / cells.length : 0,
    queue: queued ? queue / queued : null,
    thresholds: cells
      .flatMap((cell) => (cell.threshold === undefined ? [] : [{ id: cell.id, threshold: cell.threshold, working: cell.status === 'active' }]))
      .sort((a, b) => a.threshold - b.threshold),
    versions: countBy(cells.map(versionLabel).filter(Boolean)),
    apps: countBy(cells.flatMap((cell) => (cell.app ? [cell.app] : []))),
  }
}

/** Share of the other cells of the group that carry less load than this one, 0 to 1. */
export const loadRank = (cell: HiveCell, group: HiveCell[]) => {
  const others = group.filter((other) => other.id !== cell.id)
  if (!others.length) return null
  return others.filter((other) => other.load < cell.load).length / others.length
}

/** Median load of the group: half of the cells carry less, half more. */
export const medianLoad = (group: HiveCell[]) => {
  if (!group.length) return 0
  const loads = group.map((cell) => cell.load).sort((a, b) => a - b)
  const middle = Math.floor(loads.length / 2)
  return loads.length % 2 ? loads[middle] : (loads[middle - 1] + loads[middle]) / 2
}

/** The cell's place in its group in plain words, from loadRank. */
export const neighbourSentence = (rank: number | null) => {
  if (rank === null) return 'В группе больше никого нет.'
  if (rank >= 0.8) return 'Одна из самых загруженных сот группы.'
  if (rank > 0.6) return 'Загружена больше, чем большинство соседей.'
  if (rank >= 0.4) return 'Примерно посередине группы.'
  if (rank >= 0.2) return 'Загружена меньше, чем большинство соседей.'
  return 'Одна из самых свободных сот группы.'
}

/** Consecutive samples with the same state, merged, for the status track. */
export const runsOf = (states: CellMoment[]) => {
  const runs: { moment: CellMoment; from: number; length: number }[] = []
  states.forEach((moment, index) => {
    const last = runs[runs.length - 1]
    if (last && last.moment === moment) last.length += 1
    else runs.push({ moment, from: index, length: 1 })
  })
  return runs
}
