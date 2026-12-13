import { beforeEach, describe, expect, it } from 'vitest'
import type { HiveCell } from '@hive/contracts'
import { useHiveStore } from './hiveStore'

const cell = (id: string, overrides: Partial<HiveCell> = {}): HiveCell => ({
  id,
  name: id,
  group: 'auth',
  status: 'idle',
  load: 0.1,
  tier: 'core',
  brood: false,
  updatedAt: 0,
  ...overrides,
})

const store = () => useHiveStore.getState()
const apply = (message: Parameters<ReturnType<typeof store>['applyMessage']>[0]) => store().applyMessage(message)

describe('hive store', () => {
  beforeEach(() => {
    useHiveStore.setState({ order: [], cells: {}, events: [], dances: [], pings: [], queenPulses: [], selectedId: null, pinnedGroup: null, screen: 'overview', mechanismPin: null })
    apply({ type: 'snapshot', cells: [cell('a'), cell('b'), cell('c', { group: 'orders' })] })
  })

  it('keeps the snapshot order as the slot order', () => {
    expect(store().order).toEqual(['a', 'b', 'c'])
  })

  it('logs failures and recoveries in the journal, newest first', () => {
    apply({ type: 'update', cells: [{ id: 'a', status: 'error' }] })
    apply({ type: 'update', cells: [{ id: 'a', status: 'idle' }] })
    expect(store().events.map((event) => event.kind)).toEqual(['recovered', 'error'])
  })

  it('does not log ordinary work', () => {
    apply({ type: 'update', cells: [{ id: 'b', status: 'active', load: 0.9 }] })
    expect(store().events).toHaveLength(0)
  })

  it('appends cells it has not seen to the end of the order', () => {
    apply({ type: 'update', cells: [{ id: 'd', load: 0.5 }] })
    expect(store().order).toEqual(['a', 'b', 'c', 'd'])
    expect(store().cells.d.group).toBe('unknown')
  })

  it('forgets removed cells and their journal lines, and clears a removed selection', () => {
    apply({ type: 'update', cells: [{ id: 'b', status: 'error' }] })
    store().select('b')
    apply({ type: 'remove', ids: ['b'] })
    expect(store().order).toEqual(['a', 'c'])
    expect(store().events).toHaveLength(0)
    expect(store().selectedId).toBeNull()
  })

  it('sends dances to the dance floor, not the journal', () => {
    apply({ type: 'signal', signal: { kind: 'dance', cellId: 'a', cellIds: ['b', 'c'], detail: 'Мафия', at: 1 } })
    expect(store().dances[0]).toMatchObject({ from: 'a', to: ['b', 'c'], app: 'Мафия' })
    expect(store().events).toHaveLength(0)
  })

  it('sends a pulse out from the queen to the cells a decision reaches, and in from a trembling cell', () => {
    apply({ type: 'signal', signal: { kind: 'plan-approved', cellIds: ['a', 'b'], detail: 'План', at: 1 } })
    apply({ type: 'signal', signal: { kind: 'tremble', cellId: 'c', at: 2 } })
    expect(store().queenPulses.map(({ direction, cellIds }) => ({ direction, cellIds }))).toEqual([
      { direction: 'in', cellIds: ['c'] },
      { direction: 'out', cellIds: ['a', 'b'] },
    ])
    apply({ type: 'signal', signal: { kind: 'plan-approved', detail: 'Без охвата', at: 3 } })
    expect(store().queenPulses).toHaveLength(2)
  })

  it('turns a tripped breaker into a journal line and a ping on its cell', () => {
    apply({ type: 'signal', signal: { kind: 'breaker-open', cellId: 'c', detail: 'llm-provider', at: 1 } })
    expect(store().events[0].kind).toBe('breaker-open')
    expect(store().pings[0]).toMatchObject({ cellId: 'c', tone: 'ember' })
  })

  it('records the heartbeat as a pulse, not a journal line', () => {
    apply({ type: 'signal', signal: { kind: 'queen-heartbeat', at: 42 } })
    expect(store().events).toHaveLength(0)
    expect(store().hive.queen.lastHeartbeatAt).toBe(42)
    expect(Number.isFinite(store().pulses.heartbeat)).toBe(true)
  })

  it('merges partial hive state', () => {
    apply({ type: 'hive', state: { threat: 2 } })
    apply({ type: 'hive', state: { mode: 'winter' } })
    expect(store().hive).toMatchObject({ threat: 2, mode: 'winter' })
  })

  describe('inspector', () => {
    it('steps back from a cell to its group, then closes', () => {
      store().openGroup('auth')
      store().select('a')
      expect(store()).toMatchObject({ selectedId: 'a', pinnedGroup: 'auth' })
      store().back()
      expect(store()).toMatchObject({ selectedId: null, pinnedGroup: 'auth' })
      store().back()
      expect(store()).toMatchObject({ selectedId: null, pinnedGroup: null })
    })

    it('closes at once a cell opened straight from the sphere', () => {
      store().select('a')
      store().back()
      expect(store()).toMatchObject({ selectedId: null, pinnedGroup: null })
    })

    it('unpins the group when a cell of another group opens', () => {
      store().openGroup('auth')
      store().select('c')
      expect(store()).toMatchObject({ selectedId: 'c', pinnedGroup: null })
    })

    it('turns a click on a group into "show this group" while a cell is open', () => {
      store().select('a')
      store().togglePinnedGroup('orders')
      expect(store()).toMatchObject({ selectedId: null, pinnedGroup: 'orders' })
      store().togglePinnedGroup('orders')
      expect(store().pinnedGroup).toBeNull()
    })
  })

  describe('delivery', () => {
    const alarm = { type: 'signal' as const, signal: { id: 'aaaa000011112222', traceId: 't'.repeat(32), kind: 'alarm' as const, at: 5, cause: 'аномалии' } }

    it('applies a repeated signal only once', () => {
      apply(alarm)
      apply(alarm)
      expect(store().events.filter((event) => event.kind === 'alarm')).toHaveLength(1)
    })

    it('keeps the cause and the trace of a signal in its journal line', () => {
      apply({ ...alarm, signal: { ...alarm.signal, id: 'bbbb000011112222' } })
      expect(store().events[0]).toMatchObject({ kind: 'alarm', cause: 'аномалии', traceId: 't'.repeat(32) })
    })

    it('applies signals without an id, as protocol 1.0 sends them', () => {
      apply({ type: 'signal', signal: { kind: 'winter', at: 1 } })
      apply({ type: 'signal', signal: { kind: 'winter', at: 1 } })
      expect(store().events.filter((event) => event.kind === 'winter')).toHaveLength(2)
    })
  })

  describe('screens', () => {
    it('opens the groups screen when a cell or a group is chosen', () => {
      store().select('a')
      expect(store().screen).toBe('groups')
      store().setScreen('overview')
      store().openGroup('orders')
      expect(store().screen).toBe('groups')
    })

    it('clears the selection when leaving the groups screen', () => {
      store().select('a')
      store().setScreen('journal')
      expect(store()).toMatchObject({ screen: 'journal', selectedId: null, pinnedGroup: null })
    })

    it('pins a mechanism when one is named and keeps the pin otherwise', () => {
      store().setScreen('mechanisms', 9)
      expect(store().mechanismPin).toBe(9)
      store().setScreen('journal')
      store().setScreen('mechanisms')
      expect(store().mechanismPin).toBe(9)
    })
  })
})
