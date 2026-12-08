import { describe, expect, it } from 'vitest'
import type { HiveCell } from '@hive/contracts'
import { combLayout } from './CellComb'
import { loadRank, orderCells, runsOf, summarizeGroup } from './groupStats'

const cell = (id: string, overrides: Partial<HiveCell> = {}): HiveCell => ({
  id,
  name: id,
  group: 'orders',
  status: 'idle',
  load: 0.1,
  tier: 'mantle',
  brood: false,
  updatedAt: 0,
  ...overrides,
})

describe('orderCells', () => {
  const cells = [
    cell('calm', { load: 0.2 }),
    cell('busy', { status: 'active', load: 0.9 }),
    cell('broken', { status: 'error', load: 0.05 }),
    cell('shaking', { status: 'active', load: 0.6, trembling: true }),
    cell('asleep', { status: 'asleep', load: 0 }),
  ]

  it('puts problems first, then work, then rest', () => {
    expect(orderCells(cells, 'urgency').map((c) => c.id)).toEqual(['broken', 'shaking', 'busy', 'calm', 'asleep'])
  })

  it('sorts by load alone when asked', () => {
    expect(orderCells(cells, 'load').map((c) => c.id)).toEqual(['busy', 'shaking', 'calm', 'broken', 'asleep'])
  })

  it('keeps the slot order for near-equal loads, so the comb does not shuffle', () => {
    const even = [cell('a', { load: 0.5 }), cell('b', { load: 0.51 }), cell('c', { load: 0.49 })]
    expect(orderCells(even, 'load').map((c) => c.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('summarizeGroup', () => {
  const cells = [
    cell('a', { status: 'active', load: 0.8, rps: 300, threshold: 0.3, queueDepth: 0.6, version: 'v2.4', stage: 'full', app: 'Мафия' }),
    cell('b', { status: 'active', load: 0.6, rps: 200, threshold: 0.5, queueDepth: 0.62, version: 'v2.5', stage: 'canary', app: 'Мафия' }),
    cell('c', { status: 'idle', load: 0.1, rps: 0, threshold: 0.9, queueDepth: 0.58, version: 'v2.4', stage: 'full', app: 'SUSHIPAK-OS', brood: true }),
  ]
  const summary = summarizeGroup('orders', cells)

  it('adds up work and load', () => {
    expect(summary).toMatchObject({ total: 3, active: 2, rps: 500, tier: 'mantle', brood: true })
    expect(summary.averageLoad).toBeCloseTo(0.5)
    expect(summary.queue).toBeCloseTo(0.6)
  })

  it('counts states in order of urgency and leaves out empty ones', () => {
    expect(summary.moments).toEqual([
      { moment: 'active', count: 2 },
      { moment: 'idle', count: 1 },
    ])
  })

  it('lists thresholds lowest first, marking the cells at work', () => {
    expect(summary.thresholds.map((t) => [t.id, t.working])).toEqual([
      ['a', true],
      ['b', true],
      ['c', false],
    ])
  })

  it('names versions with their rollout stage, most common first', () => {
    expect(summary.versions).toEqual([
      { label: 'v2.4', count: 2 },
      { label: 'v2.5, тестовый трафик', count: 1 },
    ])
    expect(summary.apps[0]).toEqual({ label: 'Мафия', count: 2 })
  })

  it('has no queue when cells do not report one', () => {
    expect(summarizeGroup('x', [cell('a')]).queue).toBeNull()
  })
})

describe('loadRank', () => {
  it('is the share of neighbours with less load', () => {
    const group = [cell('a', { load: 0.1 }), cell('b', { load: 0.5 }), cell('c', { load: 0.9 })]
    expect(loadRank(group[1], group)).toBe(0.5)
    expect(loadRank(group[2], group)).toBe(1)
    expect(loadRank(group[0], [group[0]])).toBeNull()
  })
})

describe('runsOf', () => {
  it('merges consecutive samples with the same state', () => {
    expect(runsOf(['idle', 'idle', 'active', 'tremble', 'tremble', 'tremble'])).toEqual([
      { moment: 'idle', from: 0, length: 2 },
      { moment: 'active', from: 2, length: 1 },
      { moment: 'tremble', from: 3, length: 3 },
    ])
  })
})

describe('combLayout', () => {
  it('keeps a typical group in a few rows of large cells', () => {
    const layout = combLayout(68, 150, 9.5)
    expect(layout.r).toBe(9.5)
    expect(layout.height).toBeLessThanOrEqual(150)
  })

  it('shrinks the cells of a large group to stay within the height', () => {
    const layout = combLayout(400, 150, 9.5)
    expect(layout.r).toBeLessThan(9.5)
    expect(layout.height).toBeLessThanOrEqual(150)
  })
})
