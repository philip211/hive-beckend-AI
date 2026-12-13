import { describe, expect, it } from 'vitest'
import type { HiveCell } from '@hive/contracts'
import { makeCell } from '../test/fixtures'
import { countCells, countGroups, restOfHive } from './totals'

const STATUSES: HiveCell['status'][] = ['active', 'idle', 'asleep', 'error', 'quarantine', 'offline']
const GROUPS = ['auth', 'cache', 'orders', 'ai']

describe('cell counts', () => {
  it('add up: groups to the headline, states to the total', () => {
    const cells = Array.from({ length: 812 }, (_, i) =>
      makeCell(`c${i}`, { status: STATUSES[(i * 7) % STATUSES.length], group: GROUPS[i % GROUPS.length], trembling: i % 50 === 0 }),
    )
    const total = countCells(cells)
    const groups = countGroups(cells)
    expect(groups.reduce((sum, group) => sum + group.active, 0)).toBe(total.active)
    expect(groups.reduce((sum, group) => sum + group.total, 0)).toBe(total.total)
    expect(total.active + total.idle + total.asleep + total.failing + total.offline).toBe(total.total)
  })

  it('counts a trembling cell as working', () => {
    expect(countCells([makeCell('a', { status: 'active', trembling: true })]).active).toBe(1)
  })

  it('names the rest of the hive with the right verb forms', () => {
    const counts = countCells([
      ...Array.from({ length: 21 }, (_, i) => makeCell(`i${i}`, { status: 'idle' })),
      ...Array.from({ length: 3 }, (_, i) => makeCell(`s${i}`, { status: 'asleep' })),
      makeCell('e', { status: 'quarantine' }),
    ])
    expect(restOfHive(counts)).toBe('ещё 21 ждёт работы, 3 спят, 1 в ошибке или на карантине')
    expect(restOfHive(countCells([makeCell('a', { status: 'active' })]))).toBe('остальных нет: работают все')
  })

  it('puts core groups before mantle', () => {
    const groups = countGroups([makeCell('m', { group: 'ai', tier: 'mantle' }), makeCell('c', { group: 'orders', tier: 'core' })])
    expect(groups.map((group) => group.name)).toEqual(['orders', 'ai'])
  })
})
