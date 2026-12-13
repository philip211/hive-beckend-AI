import { describe, expect, it } from 'vitest'
import type { CellEvent, HiveCell } from '@hive/contracts'
import { createDerivedFeed, createFeedHub } from './cellFeed.ts'

const cell = (overrides: Partial<HiveCell> = {}): HiveCell => ({
  id: 'cache-33',
  name: 'cache-33',
  group: 'cache',
  status: 'idle',
  load: 0.2,
  tier: 'core',
  brood: false,
  queueDepth: 0.4,
  threshold: 0.6,
  handoffWaitMs: 20,
  rps: 240,
  updatedAt: 0,
  ...overrides,
})

const event = (id: string): CellEvent => ({ id, at: 0, kind: 'vitals', summary: id, origin: 'simulation', envelope: null })

describe('the feed hub', () => {
  it('keeps the newest lines of a cell and hands them to a new watcher first', () => {
    const hub = createFeedHub(3)
    ;['a', 'b', 'c', 'd'].forEach((id) => hub.push('cell', event(id)))
    const seen: string[][] = []
    const stop = hub.watch('cell', (events) => seen.push(events.map((line) => line.id)))
    hub.push('cell', event('e'))
    hub.push('other', event('x'))
    stop()
    hub.push('cell', event('f'))
    expect(seen).toEqual([['b', 'c', 'd'], ['e']])
    expect(hub.watched('cell')).toBe(false)
  })
})

describe('a feed made from hive.stream messages', () => {
  const watch = (now: { t: number }) => {
    const feed = createDerivedFeed('simulation', () => now.t)
    feed.observe({ type: 'snapshot', cells: [cell(), cell({ id: 'cache-34', name: 'cache-34' })] })
    const seen: CellEvent[] = []
    feed.watch('cache-33', (events) => seen.push(...events))
    return { feed, seen }
  }

  it('starts with the current vector and then prints at most one a second', () => {
    const now = { t: 1000 }
    const { feed, seen } = watch(now)
    feed.observe({ type: 'update', cells: [{ id: 'cache-33', load: 0.3 }] })
    now.t += 1000
    feed.observe({ type: 'update', cells: [{ id: 'cache-33', load: 0.35 }] })
    expect(seen.map((line) => line.summary)).toEqual([
      'нагрузка 20%  очередь 40% (порог 60%)  ожидание 20 мс  240 запр/с',
      'нагрузка 35%  очередь 40% (порог 60%)  ожидание 20 мс  240 запр/с',
    ])
    expect(seen.every((line) => line.origin === 'simulation')).toBe(true)
  })

  it('says why the status changed, from the queue and the threshold', () => {
    const now = { t: 1000 }
    const { feed, seen } = watch(now)
    seen.length = 0
    feed.observe({ type: 'update', cells: [{ id: 'cache-33', status: 'active', queueDepth: 0.73 }] })
    expect(seen[0]).toMatchObject({ kind: 'lifecycle', summary: 'взялась за работу: очередь 73% выше порога 60%' })
  })

  it('prints the signals that name the cell, with the other cells they name', () => {
    const now = { t: 1000 }
    const { feed, seen } = watch(now)
    seen.length = 0
    feed.observe({
      type: 'signal',
      signal: { id: '0123456789abcdef', traceId: 'f'.repeat(32), kind: 'dance', cellId: 'cache-34', cellIds: ['cache-33'], detail: 'Мафия', at: 5 },
    })
    feed.observe({ type: 'signal', signal: { kind: 'tremble', cellId: 'cache-34', at: 6 } })
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ id: '0123456789abcdef', kind: 'signal', cellIds: ['cache-34'], summary: 'танец Мафия', at: 5 })
  })

  it('says when the cell leaves the hive', () => {
    const now = { t: 1000 }
    const { feed, seen } = watch(now)
    feed.observe({ type: 'remove', ids: ['cache-33'] })
    expect(seen.at(-1)).toMatchObject({ kind: 'lifecycle', summary: 'ушла из улья' })
  })
})
