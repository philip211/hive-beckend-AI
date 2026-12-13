import type { HiveMessage, StorageSnapshot } from '@hive/contracts'
import { describe, expect, it } from 'vitest'
import { createLiveHive } from './liveHive.ts'
import { ADVICE_NOTE, createStorageAdvice } from './storageAdvice.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T10:00:00.000Z')

/** The orders table after `inserts` rows, read at `at`. */
const snapshot = (at: number, inserts: number): StorageSnapshot => ({
  app: 'letok',
  at,
  statements: [],
  tables: [
    { schema: 'orders', table: 'orders', rows: 150_000 + inserts, bytes: 5e7, inserts, updates: 0, deletes: 0, partitioned: false, timeColumn: 'created_at', indexes: [] },
  ],
})

describe('storage advice on the live hive', () => {
  it('waits for two snapshots far enough apart, then advises, and says it is only advice', () => {
    const advice = createStorageAdvice()
    expect(advice.snapshot(snapshot(T0, 0))).toBeNull()
    // a minute later: too short a window to speak of a week
    expect(advice.snapshot(snapshot(T0 + MIN, 6_000))).toBeNull()
    const [change] = advice.snapshot(snapshot(T0 + 6 * MIN, 36_000))!
    expect(change).toMatchObject({ rule: 'partition', status: 'advised', app: 'letok', cell: 'orders', risk: 'C', proposedAt: T0 + 6 * MIN })
    expect(change!.explanation.endsWith(ADVICE_NOTE)).toBe(true)
    expect(change!.checks.every((check) => check.state === 'pending')).toBe(true)
  })

  it('keeps the first time it advised, updates the numbers, and is silent when nothing changed', () => {
    const advice = createStorageAdvice()
    advice.snapshot(snapshot(T0, 0))
    advice.snapshot(snapshot(T0 + 6 * MIN, 36_000))
    const [later] = advice.snapshot(snapshot(T0 + 7 * MIN, 48_000))!
    expect(later!.proposedAt).toBe(T0 + 6 * MIN)
    // another app with nothing to say leaves the advice as it was: no message
    expect(advice.snapshot({ app: 'mafia', at: T0 + 8 * MIN, statements: [], tables: [] })).toBeNull()
  })

  it('compares with snapshots of the last hour only', () => {
    const advice = createStorageAdvice()
    advice.snapshot(snapshot(T0, 0))
    // two hours of silence, then a quiet table: the old snapshot is out of the window, so no advice
    expect(advice.snapshot(snapshot(T0 + 120 * MIN, 36_000))).toBeNull()
    expect(advice.list()).toEqual([])
  })

  it('reaches the console as the hive’s storage', () => {
    const messages: HiveMessage[] = []
    const hive = createLiveHive((message) => messages.push(message), T0)
    hive.storageSnapshot(snapshot(T0, 0))
    hive.storageSnapshot(snapshot(T0 + 6 * MIN, 36_000))
    const last = messages.filter((message) => message.type === 'hive').at(-1)
    expect(last).toMatchObject({ type: 'hive', state: { storage: [{ rule: 'partition', status: 'advised' }] } })
    expect(hive.snapshot().hive!.storage).toHaveLength(1)
  })
})
