import { describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { followLog, sweepLogs } from './logs.ts'

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
}

describe('an instance’s log file', () => {
  it('is followed line by line with the prefix; an adopted one from where it ends', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hive-logs-'))
    try {
      const file = join(dir, 'orders-a1.log')
      writeFileSync(file, 'before\n')
      const fresh: string[] = []
      const adopted: string[] = []
      const fromStart = followLog(file, '[orders#a1]', (text) => void fresh.push(text))
      const fromEnd = followLog(file, '[orders#a1]', (text) => void adopted.push(text), 'end')
      appendFileSync(file, 'ready on 9001\r\nhalf')
      await until(() => fresh.length === 2)
      expect(fresh).toEqual(['[orders#a1] before\n', '[orders#a1] ready on 9001\n'])
      fromStart.stop()
      fromEnd.stop()
      expect(adopted).toEqual(['[orders#a1] ready on 9001\n', '[orders#a1] half\n'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is removed after three days, unless an instance still writes to it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hive-logs-'))
    try {
      const [old, busy, recent] = ['orders-a1.log', 'orders-b2.log', 'orders-c3.log'].map((name) => join(dir, name))
      for (const file of [old!, busy!, recent!]) writeFileSync(file, 'x\n')
      const longAgo = new Date(Date.now() - 4 * 24 * 3_600_000)
      utimesSync(old!, longAgo, longAgo)
      utimesSync(busy!, longAgo, longAgo)
      expect(sweepLogs(dir, new Set([busy!]))).toBe(1)
      expect([old, busy, recent].map((file) => existsSync(file!))).toEqual([false, true, true])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
