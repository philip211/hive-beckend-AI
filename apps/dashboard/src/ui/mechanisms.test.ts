import { describe, expect, it } from 'vitest'
import { makeCell, makeHive } from '../test/fixtures'
import { MECHANISMS, liveStatus, type LiveContext } from './mechanisms'

const context = (overrides: Partial<LiveContext> = {}): LiveContext => ({
  hive: makeHive(),
  cells: [],
  events: [],
  dances: [],
  clock: 100_000,
  now: 1_000_000,
  ...overrides,
})

describe('MECHANISMS', () => {
  it('describes all twelve, in order', () => {
    expect(MECHANISMS.map((mechanism) => mechanism.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  })
})

describe('liveStatus', () => {
  it('is quiet for a calm hive', () => {
    const busy = MECHANISMS.filter((mechanism) => liveStatus(mechanism.number, context()).busy)
    expect(busy).toEqual([])
  })

  it('reports trembling cells', () => {
    expect(liveStatus(3, context({ cells: [makeCell('a', { trembling: true })] }))).toEqual({ text: 'дрожат 1 сота', busy: true })
  })

  it('counts only dances from the last minute', () => {
    const dances = [
      { key: 2, from: 'a', to: ['b'], app: 'x', at: 99_000 },
      { key: 1, from: 'a', to: ['b'], app: 'x', at: 10_000 },
    ]
    expect(liveStatus(2, context({ dances }))).toEqual({ text: '1 танец за минуту', busy: true })
  })

  it('names the first tripped breaker', () => {
    const hive = makeHive({ breakers: [{ name: 'llm-provider', state: 'open', fallback: 'cache' }] })
    expect(liveStatus(4, context({ hive })).busy).toBe(true)
  })

  it('shows the swarm while it migrates', () => {
    const hive = makeHive({ swarm: { app: 'Мафия', stage: 'migrating', progress: 0.4, cells: 30 } })
    expect(liveStatus(12, context({ hive }))).toEqual({ text: '«Мафия» переезжает', busy: true })
  })
})
