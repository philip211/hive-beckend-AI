import { beforeEach, describe, expect, it } from 'vitest'
import type { HiveCell } from '@hive/contracts'
import { clearHistory, forgetCell, getCellHistory, getGroupHistory, HISTORY_LENGTH, historyVersion, sampleHistory, subscribeHistory } from './history'

const cell = (id: string, overrides: Partial<HiveCell> = {}): HiveCell => ({
  id,
  name: id,
  group: 'auth',
  status: 'idle',
  load: 0.2,
  tier: 'core',
  brood: false,
  updatedAt: 0,
  ...overrides,
})

describe('history', () => {
  beforeEach(() => clearHistory())

  it('samples every cell and averages every group', () => {
    sampleHistory([cell('a', { load: 0.8, rps: 100, status: 'active' }), cell('b', { load: 0.2, rps: 50 })])
    expect(getCellHistory('a')).toEqual({ load: [0.8], rps: [100], state: ['active'] })
    const group = getGroupHistory('auth')
    expect(group.load[0]).toBeCloseTo(0.5)
    expect(group.rps).toEqual([150])
    expect(group.active).toEqual([1])
  })

  it('records a trembling cell as tremble, whatever its status', () => {
    sampleHistory([cell('a', { status: 'active', trembling: true })])
    expect(getCellHistory('a').state).toEqual(['tremble'])
  })

  it('keeps only the last minute and a half', () => {
    for (let i = 0; i < HISTORY_LENGTH + 10; i++) sampleHistory([cell('a', { load: i / 100 })])
    const load = getCellHistory('a').load
    expect(load).toHaveLength(HISTORY_LENGTH)
    expect(load.at(-1)).toBeCloseTo((HISTORY_LENGTH + 9) / 100)
  })

  it('tells subscribers about each sample and forgets removed cells', () => {
    let heard = 0
    const stop = subscribeHistory(() => heard++)
    const before = historyVersion()
    sampleHistory([cell('a')])
    stop()
    sampleHistory([cell('a')])
    expect(heard).toBe(1)
    expect(historyVersion()).toBe(before + 2)
    forgetCell('a')
    expect(getCellHistory('a').load).toEqual([])
  })
})
