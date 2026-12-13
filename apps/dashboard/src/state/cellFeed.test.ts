import { describe, expect, it } from 'vitest'
import type { CellEvent } from '@hive/contracts'
import { FEED_LENGTH, getFeed, receiveFeed, resetFeed } from './cellFeed'

const line = (id: string): CellEvent => ({ id, at: 1, kind: 'vitals', summary: id, origin: 'simulation', envelope: null })

describe('the open cell feed', () => {
  it('takes lines of the open cell only, once each', () => {
    resetFeed('cache-33')
    receiveFeed({ type: 'cell-feed', cellId: 'cache-33', events: [line('a'), line('b')] })
    receiveFeed({ type: 'cell-feed', cellId: 'cache-33', events: [line('b'), line('c')] })
    receiveFeed({ type: 'cell-feed', cellId: 'cache-34', events: [line('x')] })
    expect(getFeed().lines.map((each) => each.id)).toEqual(['a', 'b', 'c'])
  })

  it('prints what the stream sampled away as a line of its own', () => {
    resetFeed('cache-33')
    receiveFeed({ type: 'cell-feed', cellId: 'cache-33', events: [], skipped: 1840 })
    const [skipped] = getFeed().lines
    expect(skipped.kind).toBe('skipped')
    expect(skipped.summary).toMatch(/^пропущено 1\s840 запросов/)
  })

  it('keeps the newest lines and starts clean for another cell', () => {
    resetFeed('cache-33')
    receiveFeed({ type: 'cell-feed', cellId: 'cache-33', events: Array.from({ length: FEED_LENGTH + 10 }, (_, i) => line(`l${i}`)) })
    expect(getFeed().lines).toHaveLength(FEED_LENGTH)
    expect(getFeed().lines[0].id).toBe('l10')
    resetFeed('cache-34')
    expect(getFeed()).toMatchObject({ cellId: 'cache-34', lines: [] })
  })
})
