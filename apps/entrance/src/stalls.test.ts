import { describe, expect, it } from 'vitest'
import { performance } from 'node:perf_hooks'
import { measure, ranBetween, SLOW_TASK_MS, timed, watchEventLoop } from './stalls.ts'

const busy = (ms: number) => {
  const until = performance.now() + ms
  while (performance.now() < until);
}

describe('where the event loop goes', () => {
  it('says the work over 10 ms by name, and names a stall with the work that ran in it', async () => {
    const lines: string[] = []
    const loop = watchEventLoop((line) => void lines.push(line), 60_000)
    try {
      measure('quick', () => busy(1))
      const from = performance.now()
      timed('clients report', () => busy(SLOW_TASK_MS + 70))()
      // on a busy machine other lines may come too (the quick work descheduled, a stall of the test runner's own):
      // what is checked is that the long work is said by name, and named in the stall it made
      expect(lines.filter((line) => line.startsWith('slow: clients report'))).toEqual([expect.stringMatching(/^slow: clients report held the event loop \d+\.\d ms$/)])
      expect(ranBetween(from, performance.now()).map((ran) => ran.name)).toContain('clients report')
      for (let i = 0; i < 50 && !lines.some((line) => line.startsWith('stall:') && line.includes('clients report')); i++) await new Promise((resolve) => setTimeout(resolve, 20))
      expect(lines.find((line) => line.startsWith('stall:') && line.includes('clients report'))).toMatch(/held \d+ ms; the process ran \d+ ms of \d+.*; measured inside: .*clients report/)
    } finally {
      loop.stop()
    }
  })
})
