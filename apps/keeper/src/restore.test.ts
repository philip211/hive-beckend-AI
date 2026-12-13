import { describe, expect, it } from 'vitest'
import type { BackupPoint } from '@hive/contracts'
import { planRestore, postgresMoment } from './restore.ts'

const at = (iso: string) => Date.parse(iso)
const points: BackupPoint[] = [
  { name: 'base_A', at: at('2026-12-08T10:00:00Z'), kind: 'full', sizeBytes: 1, dataBytes: 2 },
  { name: 'base_B_D_A', at: at('2026-12-09T10:00:00Z'), kind: 'delta', sizeBytes: 1, dataBytes: 2 },
]
const now = at('2026-12-09T12:00:00Z')

describe('planRestore', () => {
  it('restores a moment from the newest backup finished before it', () => {
    expect(planRestore(points, { to: at('2026-12-09T09:00:00Z') }, now)).toEqual({ backup: 'base_A', moment: '2026-12-09 09:00:00.000+00', label: '2026-12-09T09:00:00.000Z' })
    expect(planRestore(points, { to: at('2026-12-09T11:00:00Z') }, now).backup).toBe('base_B_D_A')
  })

  it('without an aim, restores everything there is from the latest backup', () => {
    expect(planRestore(points, {}, now)).toMatchObject({ backup: 'base_B_D_A', moment: null })
  })

  it('a named backup is restored to its own end', () => {
    expect(planRestore(points, { backup: 'base_A' }, now)).toMatchObject({ backup: 'base_A', moment: 'immediate' })
  })

  it('refuses what it cannot do, saying why', () => {
    expect(() => planRestore([], {}, now)).toThrow(/ни одного бэкапа/)
    expect(() => planRestore(points, { to: at('2026-12-07T00:00:00Z') }, now)).toThrow(/самый ранний момент для восстановления — 2026-12-08T10:00:00.000Z/)
    expect(() => planRestore(points, { to: at('2026-12-10T00:00:00Z') }, now)).toThrow(/ещё не наступил/)
    expect(() => planRestore(points, { to: Number.NaN }, now)).toThrow(/ISO 8601/)
    expect(() => planRestore(points, { backup: 'base_Z' }, now)).toThrow(/base_Z нет/)
    expect(() => planRestore(points, { backup: 'base_A', to: now }, now)).toThrow(/что-то одно/)
  })
})

describe('postgresMoment', () => {
  it('writes the offset out: recovery_target_time refuses the Z of ISO 8601', () => {
    expect(postgresMoment(Date.parse('2026-12-09T18:36:21Z'))).toBe('2026-12-09 18:36:21.000+00')
  })
})

describe('planRestore after an earlier restore', () => {
  const now = Date.parse('2026-12-09T19:00:00Z')
  const list: BackupPoint[] = [
    { name: 'base_old', at: Date.parse('2026-12-09T16:34:55Z'), kind: 'delta', sizeBytes: 1, dataBytes: 1 },
    { name: 'base_left', at: Date.parse('2026-12-09T18:42:38Z'), kind: 'delta', sizeBytes: 1, dataBytes: 1 },
  ]
  const usable = (name: string) => name !== 'base_left'

  it('starts a moment from the newest backup on the present history, not the newest of all', () => {
    expect(planRestore(list, { to: Date.parse('2026-12-09T18:47:56Z') }, now, usable).backup).toBe('base_old')
    expect(planRestore(list, {}, now, usable).backup).toBe('base_old')
  })

  it('restores a named backup on its own line, even one the hive left, and says when nothing is usable', () => {
    expect(planRestore([...list, { name: 'base_000000020000000100000018', at: list[1]!.at, kind: 'full', sizeBytes: 1, dataBytes: 1 }], { backup: 'base_000000020000000100000018' }, now, () => false)).toMatchObject({ moment: 'immediate', timeline: 2 })
    expect(() => planRestore(list, {}, now, () => false)).toThrow(/backup now/)
  })
})
