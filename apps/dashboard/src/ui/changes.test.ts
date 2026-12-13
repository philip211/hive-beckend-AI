import { describe, expect, it } from 'vitest'
import type { ChangeItem, ChangesReport } from '@hive/contracts'
import { changesUrl } from '../stream/changes'
import { baselineText, emptyText, whenText } from './changesText'

const at = (time: string) => new Date(`2026-12-08T${time}:00`).getTime()
const NOW = at('15:00')

const item = (fields: Partial<ChangeItem>): ChangeItem => ({
  id: 'x',
  kind: 'anomaly',
  title: 'auth: ошибки ×3 к норме',
  startedAt: at('13:10'),
  endedAt: null,
  count: 1,
  importance: 1,
  tone: 'ember',
  ...fields,
})

const report = (fields: Partial<ChangesReport>): ChangesReport => ({
  generatedAt: NOW,
  windowMs: 6 * 3_600_000,
  historySince: NOW - 12 * 60_000,
  baseline: null,
  baselineReadyAt: NOW + 28 * 60_000,
  demo: false,
  items: [],
  ...fields,
})

describe('«Что изменилось» in words', () => {
  it('says when, in the viewer’s clock', () => {
    expect(whenText(item({}), NOW)).toBe('с 13:10, продолжается')
    expect(whenText(item({ endedAt: at('13:25') }), NOW)).toBe('13:10–13:25')
    expect(whenText(item({ kind: 'event', endedAt: at('14:40'), count: 3 }), NOW)).toBe('последний раз в 14:40')
    expect(whenText(item({ kind: 'event', startedAt: NOW - 20 * 3_600_000, endedAt: NOW - 20 * 3_600_000 }), NOW)).toBe('вчера в 19:00')
  })

  it('says what the norm is and what it still lacks', () => {
    expect(baselineText(report({}))).toBe('Норма набирается: история за 12 мин, отклонения улей начнёт замечать в 15:28.')
    expect(baselineText(report({ baseline: 'hour', historySince: NOW - 3 * 3_600_000, demo: true }))).toBe(
      'Норма пока по последнему часу: история за 3 ч, по дням — когда она дорастёт до трёх суток. История демо-сценария.',
    )
    expect(baselineText(report({ baseline: 'week' }))).toBe('Норма — этот час недели по прошлым неделям.')
  })

  it('does not call a hive calm before it knows its norm', () => {
    expect(emptyText(report({ baseline: 'day' }), 6)).toBe('Ничего необычного за 6 часов.')
    expect(emptyText(report({}), 1)).toBe('Событий за 1 час не было. Отклонений пока не видно: нормы ещё нет.')
  })

  it('asks the stream server for the report next to the stream', () => {
    expect(changesUrl('ws://127.0.0.1:8787/hive.stream', 6)).toBe('http://127.0.0.1:8787/changes?hours=6')
    expect(changesUrl('wss://hive.example/hive.stream', 24)).toBe('https://hive.example/changes?hours=24')
  })
})
