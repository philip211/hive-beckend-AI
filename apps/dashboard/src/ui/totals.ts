import type { HiveCell } from '@hive/contracts'
import { plural } from './format'

/**
 * One count of cells by state, shared by the headline and the group list, so the numbers on the
 * left always add up: working + waiting + asleep + failing + offline = total, and the groups'
 * working cells sum to the headline.
 */
export type CellCounts = {
  total: number
  /** Status active, trembling cells included: they are working, just slowed down. */
  active: number
  idle: number
  asleep: number
  /** In error or quarantine. */
  failing: number
  offline: number
  rps: number
  /** Cells that report a request rate at all; a live hive's vectors carry none yet. */
  rpsReported: number
}

const empty = (): CellCounts => ({ total: 0, active: 0, idle: 0, asleep: 0, failing: 0, offline: 0, rps: 0, rpsReported: 0 })

const add = (counts: CellCounts, cell: HiveCell) => {
  counts.total += 1
  counts.rps += cell.rps ?? 0
  if (cell.rps !== undefined) counts.rpsReported += 1
  if (cell.status === 'active') counts.active += 1
  else if (cell.status === 'idle') counts.idle += 1
  else if (cell.status === 'asleep') counts.asleep += 1
  else if (cell.status === 'error' || cell.status === 'quarantine') counts.failing += 1
  else counts.offline += 1
  return counts
}

export const countCells = (cells: Iterable<HiveCell>) => {
  const counts = empty()
  for (const cell of cells) add(counts, cell)
  return counts
}

export type GroupCounts = CellCounts & { name: string; brood: boolean; tier: HiveCell['tier'] }

/** Counts per group: core first, then mantle, the order the hive gives up in winter. */
export const countGroups = (cells: Iterable<HiveCell>): GroupCounts[] => {
  const byName = new Map<string, GroupCounts>()
  for (const cell of cells) {
    const group = byName.get(cell.group) ?? { ...empty(), name: cell.group, brood: cell.brood, tier: cell.tier }
    add(group, cell)
    byName.set(cell.group, group)
  }
  return [...byName.values()].sort((a, b) => (a.tier === b.tier ? a.name.localeCompare(b.name) : a.tier === 'core' ? -1 : 1))
}

const verb = (count: number, one: string, many: string) => (count % 10 === 1 && count % 100 !== 11 ? one : many)

/** The rest of the hive after the working cells: «ещё 401 ждут работы, 90 спят, 2 в ошибке». */
export const restOfHive = (counts: CellCounts) => {
  const parts = [
    counts.idle && `${counts.idle} ${verb(counts.idle, 'ждёт', 'ждут')} работы`,
    counts.asleep && `${counts.asleep} ${verb(counts.asleep, 'спит', 'спят')}`,
    counts.failing && `${counts.failing} в ошибке или на карантине`,
    counts.offline && `${counts.offline} ${plural(counts.offline, ['отключена', 'отключены', 'отключены'])}`,
  ].filter(Boolean)
  return parts.length ? `ещё ${parts.join(', ')}` : 'остальных нет: работают все'
}
