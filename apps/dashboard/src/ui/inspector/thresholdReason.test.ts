import { describe, expect, it } from 'vitest'
import { makeCell } from '../../test/fixtures'
import type { CellMoment } from '../../state/history'
import { groupReaction, secondsInState, thresholdReason } from './thresholdReason'
import { medianLoad, neighbourSentence } from './groupStats'

const states = (...runs: [CellMoment, number][]) => runs.flatMap(([moment, length]) => Array<CellMoment>(length).fill(moment))

describe('threshold reason', () => {
  it('says a cell above its threshold joined the work, and since when', () => {
    const cell = makeCell('c', { status: 'active', queueDepth: 0.73, threshold: 0.6 })
    expect(thresholdReason(cell, states(['idle', 59], ['active', 31]))).toBe(
      'Очередь группы 73%, личный порог соты 60%: очередь выше порога, поэтому сота взялась за работу 31 с назад.',
    )
  })

  it('says a waiting cell will join when the queue reaches its threshold', () => {
    const cell = makeCell('c', { status: 'idle', queueDepth: 0.43, threshold: 0.71 })
    expect(thresholdReason(cell, states(['idle', 10]))).toMatch(/ниже порога, сота ждёт/)
  })

  it('does not hide a state that disagrees with the last queue sample', () => {
    const cell = makeCell('c', { status: 'idle', queueDepth: 0.8, threshold: 0.5 })
    expect(thresholdReason(cell, [])).toMatch(/цифры сойдутся со следующим сигнальным вектором/)
  })

  it('knows when a state started before the history window', () => {
    expect(secondsInState(states(['active', 90]))).toEqual({ seconds: 90, sinceBeforeHistory: true })
    expect(secondsInState(states(['idle', 5], ['active', 20]))).toEqual({ seconds: 20, sinceBeforeHistory: false })
    const watchedSinceLoad = makeCell('c', { status: 'active', queueDepth: 0.5, threshold: 0.4 })
    expect(thresholdReason(watchedSinceLoad, states(['active', 79]))).toMatch(/взялась за работу не меньше 79 с назад/)
    expect(secondsInState([])).toBeNull()
  })

  it('tells how many cells of the group the queue pulled into work', () => {
    const group = [makeCell('a', { status: 'active', threshold: 0.3 }), makeCell('b', { status: 'idle', threshold: 0.9 })]
    expect(groupReaction(group)).toBe('В группе работают 1 из 2. Растёт очередь, и в работу втягиваются соты с порогом выше.')
  })
})

describe('among neighbours', () => {
  it('compares with the median, so a skewed group does not contradict the caption', () => {
    const group = [0.1, 0.12, 0.6, 0.62, 0.64, 0.95, 0.97].map((load, i) => makeCell(`c${i}`, { load }))
    expect(medianLoad(group)).toBe(0.62)
    expect(medianLoad(group.slice(0, 2))).toBeCloseTo(0.11)
    expect(neighbourSentence(0.5)).toBe('Примерно посередине группы.')
    expect(neighbourSentence(0.9)).toBe('Одна из самых загруженных сот группы.')
    expect(neighbourSentence(0.05)).toBe('Одна из самых свободных сот группы.')
  })
})
