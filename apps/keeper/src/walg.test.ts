import { describe, expect, it } from 'vitest'
import { backupFor, backupKind, compareCounts, deltaHasNoBase, drillNote, lsnValue, nextBackupAt, onHistory, parseHistory, timelineOf, nextDrillAt, parseArchiver, parseBackupList, parseCounts, segmentNumber, walLagSeconds } from './walg.ts'

const LIST = JSON.stringify([
  { backup_name: 'base_000000010000000000000072', finish_time: '2026-12-09T15:55:34.17982Z', compressed_size: 137125405, uncompressed_size: 709771175 },
  { backup_name: 'base_000000010000000000000080_D_000000010000000000000072', finish_time: '2026-12-10T02:00:10Z', compressed_size: 4_000_000, uncompressed_size: 50_000_000 },
])

describe('keeper: reading WAL-G', () => {
  it('reads full and delta backups, oldest first', () => {
    const points = parseBackupList(LIST)
    expect(points.map((point) => point.kind)).toEqual(['full', 'delta'])
    expect(points[0].at).toBe(Date.parse('2026-12-09T15:55:34.17982Z'))
    expect(parseBackupList('')).toEqual([])
    expect(parseBackupList('null')).toEqual([])
  })

  it('restores a moment from the newest backup that finished before it', () => {
    const points = parseBackupList(LIST)
    expect(backupFor(points, Date.parse('2026-12-10T01:00:00Z'))?.kind).toBe('full')
    expect(backupFor(points, Date.parse('2026-12-10T03:00:00Z'))?.kind).toBe('delta')
    expect(backupFor(points, Date.parse('2026-12-09T10:00:00Z'))).toBeNull()
  })

  it('counts the log lag only for closed segments still waiting', () => {
    const now = Date.parse('2026-12-09T16:00:00Z')
    const row = (current: string) => parseArchiver(`5|000000010000000000000070|2026-12-09 15:54:43.725558+00|0|${current}`)
    expect(walLagSeconds(row('000000010000000000000071'), now)).toBe(0)
    expect(walLagSeconds(row('000000010000000000000073'), now)).toBe(316)
    expect(walLagSeconds(parseArchiver('0||||000000010000000000000001'), now)).toBeNull()
    expect(segmentNumber('0000000100000001000000FF') - segmentNumber('000000010000000100000000')).toBe(255)
  })

  it('schedules the next backup a day after the last and the first drill at once', () => {
    const now = Date.parse('2026-12-10T00:00:00Z')
    const points = parseBackupList(LIST)
    expect(nextBackupAt([], 86_400_000, now)).toBe(now)
    expect(nextBackupAt(points, 86_400_000, now)).toBe(points[1].at + 86_400_000)
    expect(nextDrillAt([], 7 * 86_400_000, now, true)).toBe(now)
    expect(nextDrillAt([], 7 * 86_400_000, now, false)).toBeNull()
  })

  it('accepts a copy a minute behind the live hive and catches a lost table', () => {
    const live = parseCounts('public.orders|10000\npublic.outbox|40\n')
    expect(compareCounts('letok', live, parseCounts('public.orders|9600\npublic.outbox|0')).ok).toBe(true)
    expect(compareCounts('letok', live, parseCounts('public.orders|9000\npublic.outbox|40')).ok).toBe(false)
    const lost = compareCounts('letok', live, parseCounts('public.orders|10000'))
    expect(lost.ok).toBe(false)
    expect(lost.detail).toContain('public.outbox')
  })

  it('sums up a drill in one line', () => {
    expect(drillNote([{ name: 'a', ok: true, detail: '' }, { name: 'b', ok: true, detail: '' }], 21.4)).toBe('восстановлено в копию за 21 с, 2 проверки сошлись')
    expect(drillNote([{ name: 'letok: строки', ok: false, detail: 'x' }], 3)).toContain('не сошлось: letok: строки')
  })
})

describe('deltaHasNoBase', () => {
  it('recognizes the refusal of a delta after a restore, and only that', () => {
    expect(deltaHasNoBase('backup: ERROR: 2026/12/09 18:48:20.813305 Finish LSN of backup base_000000010000000100000017_D_000000010000000100000013 greater than current LSN')).toBe(true)
    expect(deltaHasNoBase('ERROR: connection refused')).toBe(false)
  })
})

describe('timelines', () => {
  // The history of timeline 3 after today's two restores, as Postgres wrote it.
  const history = parseHistory('1\t1/100278D0\tbefore 2026-12-09 18:36:26.412584+00\n\n\n2\t1/13003D00\tbefore 2026-12-09 18:48:01.167181+00\n')

  it('reads an LSN and a history file', () => {
    expect(lsnValue('1/100278D0')).toBe(0x1_100278d0n)
    expect(history).toEqual([
      { timeline: 1, until: 0x1_100278d0n },
      { timeline: 2, until: 0x1_13003d00n },
    ])
    expect(timelineOf('base_000000020000000100000018')).toBe(2)
    expect(timelineOf('base_000000010000000100000017_D_000000010000000100000013')).toBe(1)
  })

  it('keeps the backups on the present history and drops those of an abandoned line', () => {
    const before = { backup_name: 'base_000000010000000000000097_D_000000010000000000000072', finish_lsn: 2533359960 }
    const afterFork = { backup_name: 'base_000000010000000100000017_D_000000010000000100000013', finish_lsn: 4680843552 }
    const leftLine = { backup_name: 'base_000000020000000100000018', finish_lsn: 4697620824 }
    const present = { backup_name: 'base_00000003000000010000001A', finish_lsn: 4731175000 }
    expect(onHistory(before, 3, history)).toBe(true)
    expect(onHistory(afterFork, 3, history)).toBe(false)
    expect(onHistory(leftLine, 3, history)).toBe(false)
    expect(onHistory(present, 3, history)).toBe(true)
    expect(onHistory({ backup_name: before.backup_name }, 3, history)).toBe(false)
  })
})

describe('backupKind', () => {
  const history = parseHistory('1\t1/100278D0\tbefore x\n2\t1/13003D00\tbefore y\n')
  it('builds a delta only on a latest backup of the present history', () => {
    const old = { backup_name: 'base_000000010000000000000097', finish_lsn: 2533359960, finish_time: '2026-12-09T16:34:55Z' }
    const left = { backup_name: 'base_000000020000000100000018', finish_lsn: 4697620824, finish_time: '2026-12-09T18:51:23Z' }
    const present = { backup_name: 'base_00000003000000010000001A', finish_lsn: 4731175000, finish_time: '2026-12-09T19:00:00Z' }
    expect(backupKind([], 3, history)).toBe('full')
    expect(backupKind([old], 3, history)).toBe('delta')
    expect(backupKind([old, left], 3, history)).toBe('full')
    expect(backupKind([old, left, present], 3, history)).toBe('delta')
  })
})
