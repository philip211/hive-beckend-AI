import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDisplayClock } from './displayClock'

describe('display clock', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('shows a change only at the next tick, the same snapshot to everyone', () => {
    let data = { n: 1 }
    const clock = createDisplayClock(() => data, 333)
    const seen: number[] = []
    const stopA = clock.subscribe(() => seen.push(clock.current().n))
    const stopB = clock.subscribe(() => seen.push(clock.current().n))

    data = { n: 2 }
    data = { n: 3 }
    expect(clock.current().n).toBe(1)
    vi.advanceTimersByTime(333)
    expect(seen).toEqual([3, 3])
    stopA()
    stopB()
  })

  it('stays quiet while nothing changes and stops when nobody listens', () => {
    const data = { n: 1 }
    const clock = createDisplayClock(() => data, 333)
    const listener = vi.fn()
    const stop = clock.subscribe(listener)
    vi.advanceTimersByTime(3000)
    expect(listener).not.toHaveBeenCalled()
    stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reads through when nobody listens', () => {
    let data = { n: 1 }
    const clock = createDisplayClock(() => data, 333)
    data = { n: 5 }
    expect(clock.current().n).toBe(5)
  })
})
