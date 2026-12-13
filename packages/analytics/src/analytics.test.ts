import { describe, expect, it } from 'vitest'
import type { HiveCell } from '@hive/contracts'
import { checkChangesReport } from '@hive/contracts/validate'
import { normOf } from './baseline.ts'
import { buildReport, findAnomalies, foldEvents } from './changes.ts'
import { createMemoryStore, createRecorder, DAY, HOUR, MINUTE, WEEK, type Row } from './rollup.ts'

/** Tuesday 8 December 2026, 14:00 UTC. */
const NOW = Date.parse('2026-12-08T14:00:00.000Z')

const row = (at: number, fields: Partial<Row> = {}): Row => ({ at, cells: 10, load: 0.5, rps: 1000, failing: 0, offline: 0, trembling: 0, ...fields })

/** A group that was calm for the last `minutes`, then whatever `at` decides. */
const history = (minutes: number, at: (t: number) => Partial<Row> = () => ({})) => {
  const store = createMemoryStore()
  for (let t = NOW - minutes * MINUTE; t < NOW; t += MINUTE) store.add('auth', 'minute', row(t, { load: 0.5 + ((t / MINUTE) % 3) * 0.01, ...at(t) }))
  return store
}

const cell = (id: string, fields: Partial<HiveCell> = {}): HiveCell => ({ id, name: id, group: 'auth', status: 'active', load: 0.5, tier: 'core', brood: true, updatedAt: 0, ...fields })

describe('the recorder', () => {
  it('folds samples into a row per group and minute, and minutes into hours', () => {
    const recorder = createRecorder()
    recorder.observe({ type: 'snapshot', cells: [cell('a', { load: 0.4 }), cell('b', { load: 0.8 }), cell('c', { status: 'error', load: 0.9 })] })
    recorder.sample(NOW)
    recorder.sample(NOW + 30_000)
    recorder.observe({ type: 'update', cells: [{ id: 'c', status: 'active', load: 0.6 }] })
    recorder.sample(NOW + MINUTE)
    recorder.sample(NOW + HOUR)
    // The hour closes with the first minute of the next one.
    recorder.sample(NOW + HOUR + MINUTE)
    expect(recorder.store.get('auth', 'minute', NOW)).toEqual({ at: NOW, cells: 3, load: 0.6000000000000001, rps: null, failing: 1, offline: 0, trembling: 0 })
    expect(recorder.store.get('auth', 'hour', NOW)).toMatchObject({ at: NOW, failing: 0.5 })
  })

  it('keeps the signals of the hive with the group of their cell, but not heartbeats', () => {
    const recorder = createRecorder()
    recorder.observe({ type: 'snapshot', cells: [cell('a')] })
    recorder.observe({ type: 'signal', signal: { kind: 'queen-heartbeat', at: NOW } })
    recorder.observe({ type: 'signal', signal: { kind: 'quarantine', cellId: 'a', at: NOW, cause: 'отказано в действиях: 3' } })
    expect(recorder.events()).toEqual([expect.objectContaining({ kind: 'quarantine', group: 'auth', cause: 'отказано в действиях: 3' })])
  })
})

describe('the norm of a group', () => {
  it('takes the hour before while that is all the history there is', () => {
    expect(normOf(history(25), 'auth', 'load', NOW)).toBeNull()
    expect(normOf(history(70), 'auth', 'load', NOW)).toMatchObject({ kind: 'hour', median: 0.51, lo: expect.closeTo(0.41, 5), hi: expect.closeTo(0.61, 5) })
  })

  it('moves to the same hour of past days, then of past weeks, as the history grows', () => {
    const store = createMemoryStore()
    for (let k = 1; k <= 3; k += 1) store.add('auth', 'hour', row(NOW - k * DAY, { load: 0.3 }))
    expect(normOf(store, 'auth', 'load', NOW)).toMatchObject({ kind: 'day', median: 0.3 })
    for (let k = 1; k <= 2; k += 1) store.add('auth', 'hour', row(NOW - k * WEEK, { load: 0.7 }))
    expect(normOf(store, 'auth', 'load', NOW)).toMatchObject({ kind: 'week', median: 0.7 })
  })
})

describe('anomalies', () => {
  it('reports a measure out of its norm for three minutes or more, and says it still goes on', () => {
    const store = history(120, (t) => (t >= NOW - 6 * MINUTE ? { failing: 3 } : {}))
    const [item] = findAnomalies(store, NOW - HOUR, NOW)
    expect(item).toMatchObject({ title: 'auth: ошибки у 3 сот, обычно ни одной', metric: 'failing', direction: 'up', endedAt: null, baseline: 'hour', tone: 'ember' })
    expect(item.startedAt).toBe(NOW - 6 * MINUTE)
    expect(item.detail).toBe('Норма по последнему часу: 0–1 сот, на пике 3; 6 мин вне нормы.')
  })

  it('ignores a blip and keeps a fever that dips for a minute as one', () => {
    const blip = history(120, (t) => (t >= NOW - 10 * MINUTE && t < NOW - 8 * MINUTE ? { failing: 4 } : {}))
    expect(findAnomalies(blip, NOW - HOUR, NOW)).toEqual([])
    const dip = history(120, (t) => (t >= NOW - 20 * MINUTE && t < NOW - 10 * MINUTE && t !== NOW - 15 * MINUTE ? { load: 0.9 } : {}))
    const items = findAnomalies(dip, NOW - HOUR, NOW)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ title: 'auth: нагрузка на 76% выше обычного', startedAt: NOW - 20 * MINUTE, endedAt: NOW - 10 * MINUTE })
  })

  it('says nothing about a group whose norm is not known yet', () => {
    expect(findAnomalies(history(20, () => ({ failing: 5 })), NOW - HOUR, NOW)).toEqual([])
  })
})

describe('events of the period', () => {
  it('folds a repeating story into one line with its count', () => {
    const quarantine = (at: number, group = 'payments') => ({ id: String(at), kind: 'quarantine' as const, at, group, cause: `причина ${at}` })
    const items = foldEvents([quarantine(NOW - 3 * HOUR), quarantine(NOW - 2 * HOUR), quarantine(NOW - HOUR), quarantine(NOW - HOUR, 'auth')], NOW - 6 * HOUR, NOW)
    expect(items.map((item) => [item.title, item.count])).toEqual([
      ['payments: соты снимались на карантин, 3 раза', 3],
      ['auth: соты снимались на карантин', 1],
    ])
    expect(items[0]).toMatchObject({ startedAt: NOW - 3 * HOUR, endedAt: NOW - HOUR, detail: `Последний раз: причина ${NOW - HOUR}` })
  })

  it('counts signals moments apart as one episode', () => {
    const tremble = (at: number) => ({ id: String(at), kind: 'tremble' as const, at, group: 'orders' })
    const [item] = foldEvents([tremble(NOW - 60_000), tremble(NOW - 59_000), tremble(NOW - 30_000)], NOW - HOUR, NOW)
    expect(item).toMatchObject({ title: 'orders: тремор на передаче, 2 раза', count: 2 })
  })
})

describe('the report', () => {
  it('is empty on a calm day, says how old its history is, and keeps to the contract', () => {
    const recorder = createRecorder()
    recorder.observe({ type: 'snapshot', cells: [cell('a')] })
    for (let t = NOW - 10 * MINUTE; t <= NOW; t += 5_000) recorder.sample(t)
    const report = buildReport(recorder, 6 * HOUR, NOW)
    expect(report).toMatchObject({ items: [], baseline: null, historySince: NOW - 10 * MINUTE, baselineReadyAt: NOW + 30 * MINUTE, demo: false })
    expect(checkChangesReport(JSON.parse(JSON.stringify(report)))).toBeNull()
  })

  it('puts an ongoing failure above an old event', () => {
    const recorder = { store: history(120, (t) => (t >= NOW - 6 * MINUTE ? { failing: 3 } : {})), demo: () => true, events: () => [{ id: 'w', kind: 'winter' as const, at: NOW - 5 * HOUR }] }
    const report = buildReport(recorder, 6 * HOUR, NOW)
    expect(report.items.map((item) => item.kind)).toEqual(['anomaly', 'event'])
    expect(report.baseline).toBe('hour')
    expect(checkChangesReport(JSON.parse(JSON.stringify(report)))).toBeNull()
  })
})
