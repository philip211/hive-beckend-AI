import { describe, expect, it } from 'vitest'
import type { HiveEvent } from '../state/hiveStore'
import { makeCell } from '../test/fixtures'
import { chainOf, chainSizes, countSince, filterJournal } from './journal'

const event = (key: number, kind: HiveEvent['kind'], at: number, cellId?: string): HiveEvent => ({ key, kind, at, cellId })

const cells = { a: makeCell('a'), b: makeCell('b', { group: 'orders' }) }
const events = [
  event(1, 'error', 100, 'a'),
  event(2, 'tremble', 200, 'b'),
  event(3, 'plan-proposed', 300),
  event(4, 'respawn', 400, 'b'),
]

describe('filterJournal', () => {
  it('keeps every line for all topics and groups', () => {
    expect(filterJournal(events, cells, 'all', null)).toHaveLength(4)
  })

  it('filters by topic', () => {
    expect(filterJournal(events, cells, 'failures', null).map((e) => e.key)).toEqual([1, 4])
    expect(filterJournal(events, cells, 'queen', null).map((e) => e.key)).toEqual([3])
  })

  it('filters by the group of the line’s cell, dropping hive-wide lines', () => {
    expect(filterJournal(events, cells, 'all', 'orders').map((e) => e.key)).toEqual([2, 4])
  })
})

describe('chains', () => {
  // Newest first, as the store keeps the journal.
  const traced = [
    { ...event(3, 'breaker-closed', 300), traceId: 't1' },
    { ...event(2, 'error', 200, 'a') },
    { ...event(1, 'breaker-open', 100), traceId: 't1' },
  ]

  it('counts lines per trace', () => {
    expect(chainSizes(traced)).toEqual(new Map([['t1', 2]]))
  })

  it('reads a chain from the cause to the last reaction', () => {
    expect(chainOf(traced, 't1').map((e) => e.kind)).toEqual(['breaker-open', 'breaker-closed'])
  })
})

describe('countSince', () => {
  it('counts only lines at or after the moment', () => {
    expect(countSince(events, 150)).toEqual({ failures: 0, recovered: 1, quarantine: 0, alarms: 0, plans: 1 })
    expect(countSince(events, 0).failures).toBe(1)
  })
})
