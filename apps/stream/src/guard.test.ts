import { describe, expect, it } from 'vitest'
import { createGuard } from './guard.ts'

const setup = () => {
  let time = 0
  const changes: [number, string][] = []
  const guard = createGuard({ onChange: (level, cause) => changes.push([level, cause]), now: () => time })
  const advance = (ms: number) => {
    for (let step = 0; step < ms; step += 1000) {
      time += Math.min(1000, ms - step)
      guard.tick()
    }
  }
  return { guard, changes, advance, at: (ms: number) => (time = ms) }
}

describe('guard', () => {
  it('stays calm for a few stray events', () => {
    const { guard } = setup()
    for (let i = 0; i < 10; i += 1) guard.note('junk')
    expect(guard.level()).toBe(0)
  })

  it('rises at once and names what it saw', () => {
    const { guard, changes, advance } = setup()
    for (let i = 0; i < 300; i += 1) {
      guard.note('origin')
      if (i % 50 === 0) advance(100)
    }
    expect(guard.level()).toBe(2)
    expect(changes.at(-1)?.[1]).toMatch(/^за 10 с: \d+ подключени(е|я|й) с чужого origin$/)
  })

  it('weighs deliberate acts more: twenty oversized frames are a level 2 attack', () => {
    const { guard, advance } = setup()
    for (let i = 0; i < 20; i += 1) {
      guard.note('oversize')
      advance(200)
    }
    expect(guard.level()).toBe(2)
  })

  it('calms down one step at a time, only after a quiet spell', () => {
    const { guard, advance } = setup()
    for (let i = 0; i < 500; i += 1) {
      guard.note('capacity')
      if (i % 100 === 0) advance(150)
    }
    expect(guard.level()).toBe(3)
    advance(20_000) // the window empties after 10 s, then 15 s of calm are needed
    expect(guard.level()).toBe(3)
    advance(6_000)
    expect(guard.level()).toBe(2)
    advance(15_000)
    expect(guard.level()).toBe(1)
    advance(15_000)
    expect(guard.level()).toBe(0)
  })

  it('does not flap: a pause shorter than the calm spell keeps the level', () => {
    const { guard, advance } = setup()
    const burst = () => {
      for (let i = 0; i < 100; i += 1) guard.note('origin')
      advance(200)
    }
    burst()
    expect(guard.level()).toBe(2)
    advance(12_000)
    burst()
    advance(12_000)
    expect(guard.level()).toBe(2)
  })
})
