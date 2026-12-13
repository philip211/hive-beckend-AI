import { describe, expect, it } from 'vitest'
import type { HiveCell } from '@hive/contracts'
import { openHistory, type Queryable } from './history.ts'
import { createMemoryStore, createRecorder, HOUR, MINUTE, type Row } from './rollup.ts'

/** Tuesday 8 December 2026, 14:00 UTC. */
const NOW = Date.parse('2026-12-08T14:00:00.000Z')

const row = (at: number, fields: Partial<Row> = {}): Row => ({ at, cells: 10, load: 0.5, rps: 1000, failing: 0, offline: 0, trembling: 0, ...fields })
const cell = (id: string, fields: Partial<HiveCell> = {}): HiveCell => ({ id, name: id, group: 'auth', status: 'active', load: 0.5, tier: 'core', brood: true, updatedAt: 0, ...fields })

/** Answers the history's queries from fixed rows and keeps what it was asked to write. */
const fakeDb = ({ rollups = [] as Record<string, unknown>[], events = [] as Record<string, unknown>[] } = {}) => {
  const asked: { text: string; values: unknown[] }[] = []
  let down = false
  const db: Queryable = {
    query: async (text, values = []) => {
      if (down) throw new Error('connection refused')
      asked.push({ text, values })
      if (text.includes('FROM rollups') && text.trimStart().startsWith('SELECT')) return { rows: rollups }
      if (text.includes('FROM events') && text.trimStart().startsWith('SELECT')) return { rows: events }
      return { rows: [] }
    },
  }
  const writes = (table: string) => asked.filter(({ text }) => text.includes(`INSERT INTO ${table}`) && text.includes('unnest'))
  return { db, asked, writes, setDown: (value: boolean) => (down = value) }
}

describe('the history in Postgres', () => {
  it('loads the rows and events the retention keeps, oldest event first, after folding unclosed hours', async () => {
    const { db, asked } = fakeDb({
      rollups: [
        { scale: 'minute', grp: 'auth', at: NOW - MINUTE, cells: 3, load: 0.4, rps: null, failing: 0, offline: 0, trembling: 1 },
        { scale: 'hour', grp: 'auth', at: NOW - HOUR, cells: 3, load: 0.5, rps: 120, failing: 0, offline: 0, trembling: 0 },
      ],
      events: [
        { id: 'b', kind: 'quarantine', at: NOW - 1000, grp: 'auth', cell_id: 'a', detail: null, cause: 'отказ' },
        { id: 'a', kind: 'plan-applied', at: NOW - 5000, grp: null, cell_id: null, detail: 'план', cause: null },
      ],
    })
    const history = await openHistory({ db, now: NOW })
    await history.close()
    expect(asked[0]!.text).toContain("SELECT 'hour'")
    expect(history.store.get('auth', 'minute', NOW - MINUTE)).toEqual({ at: NOW - MINUTE, cells: 3, load: 0.4, rps: null, failing: 0, offline: 0, trembling: 1 })
    expect(history.store.get('auth', 'hour', NOW - HOUR)).toMatchObject({ rps: 120 })
    expect(history.events.map((event) => event.id)).toEqual(['a', 'b'])
    expect(history.events[0]).toEqual({ id: 'a', kind: 'plan-applied', at: NOW - 5000, detail: 'план' })
  })

  it('writes what the recorder adds in one batch per turn, a rewritten row once', async () => {
    const { db, writes } = fakeDb()
    const history = await openHistory({ db, now: NOW, flushMs: 60_000 })
    history.store.add('auth', 'minute', row(NOW, { load: 0.1 }))
    history.store.add('auth', 'minute', row(NOW, { load: 0.2 }))
    history.store.add('pay', 'minute', row(NOW))
    history.eventLog.add({ id: 'e1', kind: 'quarantine', at: NOW, cellId: 'a' })
    expect(history.queued()).toBe(3)
    await history.flush()
    expect(history.queued()).toBe(0)
    const [rollups] = writes('rollups')
    expect(rollups!.values[1]).toEqual(['auth', 'pay'])
    expect(rollups!.values[4]).toEqual([0.2, 0.5])
    expect(writes('events')[0]!.values[0]).toEqual(['e1'])
    await history.flush()
    expect(writes('rollups')).toHaveLength(1)
    await history.close()
  })

  it('keeps the queue while Postgres is away and writes it once it is back', async () => {
    const { db, writes, setDown } = fakeDb()
    const lines: string[] = []
    const history = await openHistory({ db, now: NOW, flushMs: 60_000, log: (line) => lines.push(line) })
    history.store.add('auth', 'minute', row(NOW, { load: 0.1 }))
    setDown(true)
    await history.flush()
    history.store.add('auth', 'minute', row(NOW, { load: 0.3 }))
    history.store.add('auth', 'minute', row(NOW + MINUTE))
    await history.flush()
    expect(history.queued()).toBe(2)
    expect(lines).toHaveLength(1)
    setDown(false)
    await history.flush()
    // The newer version of a row wins over the one that failed.
    expect(writes('rollups')[0]!.values[2]).toEqual([NOW, NOW + MINUTE])
    expect(writes('rollups')[0]!.values[4]).toEqual([0.3, 0.5])
    expect(lines[1]).toContain('back')
    await history.close()
  })

  it('drops the oldest queued entries past its limit', async () => {
    const { db, setDown } = fakeDb()
    const history = await openHistory({ db, now: NOW, flushMs: 60_000, maxQueued: 2 })
    setDown(true)
    for (let k = 0; k < 4; k += 1) history.eventLog.add({ id: `e${k}`, kind: 'quarantine', at: NOW + k })
    await history.flush()
    expect(history.queued()).toBe(2)
    setDown(false)
    await history.close()
  })

  it('deletes what the retention drops', async () => {
    const { db, asked } = fakeDb()
    const history = await openHistory({ db, now: NOW, flushMs: 60_000 })
    history.store.prune('minute', NOW - HOUR)
    history.eventLog.prune(NOW - 2 * HOUR)
    await history.close()
    const deletes = asked.filter(({ text }) => text.startsWith('DELETE'))
    expect(deletes.map(({ values }) => values)).toEqual([['minute', NOW - HOUR], [NOW - 2 * HOUR]])
  })
})

describe('the recorder after a restart', () => {
  it('closes the hour it restarted in with the minutes recorded before', () => {
    const store = createMemoryStore()
    // Before the restart: half an hour of quiet minutes, then the stream stopped.
    for (let t = NOW; t < NOW + 30 * MINUTE; t += MINUTE) store.add('auth', 'minute', row(t, { failing: 0 }))
    const recorder = createRecorder({ store })
    recorder.observe({ type: 'snapshot', cells: [cell('a', { status: 'error' })] })
    for (let t = NOW + 30 * MINUTE; t <= NOW + HOUR + MINUTE; t += MINUTE) recorder.sample(t)
    // 30 minutes without failures and 30 with one failing cell: half of one on average.
    expect(recorder.store.get('auth', 'hour', NOW)).toMatchObject({ failing: 0.5 })
  })

  it('starts with the events loaded, counts a replayed signal once and hands new ones to the log', () => {
    const logged: string[] = []
    const recorder = createRecorder({
      events: [{ id: '00000000000000aa', kind: 'plan-proposed', at: NOW - 1000, detail: 'план' }],
      eventLog: { add: (event) => logged.push(event.id), prune: () => {} },
    })
    recorder.observe({ type: 'signal', signal: { id: '00000000000000aa', kind: 'plan-proposed', at: NOW, detail: 'план' } })
    recorder.observe({ type: 'signal', signal: { id: '00000000000000bb', kind: 'plan-applied', at: NOW, detail: 'план' } })
    expect(recorder.events().map((event) => event.id)).toEqual(['00000000000000aa', '00000000000000bb'])
    expect(logged).toEqual(['00000000000000bb'])
  })
})
