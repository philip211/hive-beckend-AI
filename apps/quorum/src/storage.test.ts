import { describe, expect, it } from 'vitest'
import type { IndexTrial, StorageSnapshot } from '@hive/contracts'
import { adviseStorage, liveIndexPlan } from '@hive/storage'
import { createQuorum } from './quorum.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T10:00:00Z')

const orders = (at: number, calls: number, meanMs = 150, extra: { indexes?: { name: string; columns: string[] }[]; seqScan?: boolean } = {}): StorageSnapshot => ({
  app: 'letok',
  at,
  statements: [
    {
      queryId: '42',
      query: 'SELECT id FROM orders WHERE customer_id = $1',
      schema: 'orders',
      table: 'orders',
      kind: 'read',
      calls,
      totalMs: calls * meanMs,
      filters: [{ column: 'customer_id' }],
      seqScan: extra.seqScan ?? true,
    },
  ],
  tables: [{ schema: 'orders', table: 'orders', rows: 200_000, bytes: 1, inserts: 0, updates: 0, deletes: 0, partitioned: false, indexes: extra.indexes ?? [{ name: 'orders_pkey', columns: ['id'] }] }],
})

/** The queen's plan, written at T0 + 10 min from two snapshots of a slow read. */
const plan = liveIndexPlan(adviseStorage(orders(T0, 0), orders(T0 + 10 * MIN, 6_000)).find((entry) => entry.rule === 'index')!, T0 + 10 * MIN)
const NOW = T0 + 10 * MIN

const trial = (extra: Partial<IndexTrial> = {}): IndexTrial => ({
  copiedRows: 200_000,
  samples: 15,
  beforeMs: 139,
  afterMs: 0.5,
  insertRows: 5_000,
  insertBeforeMs: 190,
  insertAfterMs: 220,
  buildMs: 1_400,
  indexBytes: 1_600_000,
  maskedColumns: ['total_minor', 'items'],
  ...extra,
})

describe('the quorum on an index plan', () => {
  it('passes policy on the catalogue alone, at the class trust gives it', () => {
    const quorum = createQuorum({ startAt: 'A', minAccuracy: 0 })
    const vote = quorum.vote('policy', plan, NOW)!
    expect(vote.passed).toBe(true)
    expect(vote.reason).toMatch(/^класс B: add-index из каталога, orders \(customer_id\) в letok\.orders/)
    const broken = { ...plan, ops: [{ ...plan.ops[0]!, params: { ...plan.ops[0]!.params, concurrently: false } }] }
    expect(quorum.vote('policy', broken, NOW)!.passed).toBe(false)
  })

  it('dry-runs against the newest snapshot: waits for one, refuses an index that is there already', () => {
    const quorum = createQuorum()
    expect(quorum.vote('dry-run', plan, NOW)).toBeNull()
    quorum.snapshot(orders(NOW, 6_000))
    expect(quorum.vote('dry-run', plan, NOW)!.passed).toBe(true)
    quorum.snapshot(orders(NOW + MIN, 6_100, 150, { indexes: [{ name: 'orders_by_customer', columns: ['customer_id', 'created_at'] }] }))
    expect(quorum.vote('dry-run', plan, NOW + MIN)).toMatchObject({ passed: false, reason: expect.stringContaining('индекс уже есть: orders_by_customer') })
  })

  it('reviews with a snapshot taken after the plan: the slow read must still run and still scan', () => {
    const fresh = (calls: number, meanMs: number, seqScan = true) => {
      const quorum = createQuorum()
      quorum.snapshot(orders(NOW, 6_000))
      expect(quorum.vote('reviewer', plan, NOW)).toBeNull()
      const base = orders(NOW + MIN, 0, 150, { seqScan })
      quorum.snapshot({ ...base, statements: [{ ...base.statements[0]!, calls: 6_000 + calls, totalMs: 6_000 * 150 + calls * meanMs }] })
      return quorum.vote('reviewer', plan, NOW + MIN)!
    }
    expect(fresh(600, 160)).toMatchObject({ passed: true })
    expect(fresh(0, 0).reason).toContain('чтений orders по customer_id не было')
    expect(fresh(600, 20).reason).toContain('при пороге 100 мс')
    expect(fresh(600, 160, false).reason).toContain('уже не читает всю таблицу')
  })

  it('judges the trial on the copy: much faster reads, writes at most twice as slow', () => {
    const quorum = createQuorum()
    expect(quorum.judgeTrial(plan, { ran: true, reason: 'ok', measured: trial() })).toMatchObject({ check: 'canary', passed: true })
    expect(quorum.judgeTrial(plan, { ran: true, reason: 'ok', measured: trial({ afterMs: 80 }) }).reason).toContain('индекс почти не помог')
    expect(quorum.judgeTrial(plan, { ran: true, reason: 'ok', measured: trial({ insertAfterMs: 500 }) }).reason).toContain('запись с индексом медленнее')
    expect(quorum.judgeTrial(plan, { ran: false, reason: 'нет колонки' }).reason).toBe('проверка на копии не прошла: нет колонки')
  })

  it('asks the planner first: an index it would not take fails without a copy, its costs go into a passing vote', () => {
    const quorum = createQuorum()
    const refused = quorum.judgeTrial(plan, { ran: false, reason: 'планировщик не взял бы', planner: { costBefore: 120, costAfter: 120, used: false } })
    expect(refused).toMatchObject({ check: 'canary', passed: false })
    expect(refused.reason).toBe('планировщик не взял бы индекс по customer_id (стоимость 120 → 120): копию не делали, строить незачем')
    const taken = quorum.judgeTrial(plan, { ran: true, reason: 'ok', measured: trial(), planner: { costBefore: 8703.44, costAfter: 909.53, used: true } })
    expect(taken.passed).toBe(true)
    expect(taken.reason).toContain('планировщик с гипотетическим индексом: стоимость 8')
  })

  it('verifies the forecast from the snapshots after the build', () => {
    const quorum = createQuorum()
    const built = NOW + 5 * MIN
    quorum.snapshot(orders(built + 10_000, 8_000))
    expect(quorum.verify(plan, built + 10_000, built)).toBeNull()
    quorum.snapshot({ ...orders(built + 10 * MIN, 0), statements: [{ ...orders(built, 0).statements[0]!, calls: 11_000, totalMs: 8_000 * 150 + 3_000 * 0.8 }] })
    const result = quorum.verify(plan, built + 10 * MIN, built)
    expect(result).toMatchObject({ metric: 'statement_mean_ms', cameTrue: true })
    expect(result && 'actual' in result ? result.actual : null).toBeCloseTo(0.8)
  })

  it('judges neither the forecast nor a rollback from a handful of reads, nor from a query run by hand', () => {
    const built = NOW + 5 * MIN
    // what really happened live: the route takes the index; one query by hand, `customer_id <> 'load'`, scans
    const snapshot = (at: number, routeCalls: number, handCalls: number): StorageSnapshot => {
      const base = orders(at, routeCalls, 150, { seqScan: false })
      const route = { ...base.statements[0]!, totalMs: 8_000 * 150 + (routeCalls - 8_000) * 0.8 }
      const hand = { ...route, queryId: '99', query: 'select id from orders where customer_id <> $1', calls: handCalls, totalMs: handCalls * 42, seqScan: true }
      return { ...base, statements: handCalls ? [route, hand] : [route] }
    }
    const verdictOf = (routeCalls: number) => {
      const quorum = createQuorum()
      quorum.snapshot(snapshot(built + 10_000, 8_000, 0))
      quorum.snapshot(snapshot(built + 10 * MIN, routeCalls, 1))
      return quorum.verify(plan, built + 10 * MIN, built)
    }
    expect(verdictOf(8_000)).toEqual({ unverifiable: 'после индекса чтений orders по customer_id 1, меньше 20: проверять прогноз не на чем' })
    const many = verdictOf(11_000)
    expect(many && 'cameTrue' in many ? many.revert : 'no verdict').toBeUndefined()
  })

  it('asks for the rollback of an index that did not keep its promise and is not worth its writes', () => {
    const after = (meanMs: number, seqScan: boolean) => {
      const quorum = createQuorum()
      const built = NOW + 5 * MIN
      quorum.snapshot(orders(built + 10_000, 8_000))
      const base = orders(built + 10 * MIN, 0, 150, { seqScan })
      quorum.snapshot({ ...base, statements: [{ ...base.statements[0]!, calls: 11_000, totalMs: 8_000 * 150 + 3_000 * meanMs }] })
      const result = quorum.verify(plan, built + 10 * MIN, built)
      if (!result || !('cameTrue' in result)) throw new Error('no verdict')
      return result
    }
    // the reads still scan the whole table: nobody takes the index
    const ignored = after(140, true)
    expect(ignored.cameTrue).toBe(false)
    expect(ignored.revert).toContain('100% чтений orders по customer_id и после индекса читают всю таблицу: индекс orders_customer_id_idx не берут')
    // taken, but not even twice as fast as the 150 ms it was built against
    const weak = after(100, false)
    expect(weak.revert).toContain('не быстрее и вдвое')
    // the promise kept: the index stays
    expect(after(0.8, false).revert).toBeUndefined()
  })
})

describe('the quorum on an index on a JSONB key', () => {
  /** The orders snapshot with the read filtering on details->>'promo' instead of customer_id. */
  const promo = (at: number, calls: number, meanMs = 150, extra: Parameters<typeof orders>[3] = {}): StorageSnapshot => {
    const base = orders(at, calls, meanMs, extra)
    return { ...base, statements: [{ ...base.statements[0]!, query: "SELECT id FROM orders WHERE details->>'promo' = $1", filters: [{ column: 'details', path: ['promo'], asText: true }] }] }
  }
  const promoPlan = liveIndexPlan(adviseStorage(promo(T0, 0), promo(T0 + 10 * MIN, 6_000)).find((entry) => entry.rule === 'index')!, T0 + 10 * MIN)

  it('names the key in its votes and recognises the expression index the catalog already has', () => {
    const quorum = createQuorum({ startAt: 'A', minAccuracy: 0 })
    expect(quorum.vote('policy', promoPlan, NOW)!.reason).toMatch(/^класс B: add-index из каталога, orders \(details->>'promo'\) в letok\.orders/)
    quorum.snapshot(promo(NOW, 6_000))
    expect(quorum.vote('dry-run', promoPlan, NOW)).toMatchObject({ passed: true, reason: expect.stringContaining("индекса по details->>'promo' нет") })
    quorum.snapshot(promo(NOW + MIN, 6_100, 150, { indexes: [{ name: 'by_promo', columns: ["(details ->> 'promo'::text)"] }] }))
    expect(quorum.vote('dry-run', promoPlan, NOW + MIN)).toMatchObject({ passed: false, reason: expect.stringContaining('индекс уже есть: by_promo') })
  })

  it('reviews and verifies by the reads of that key only', () => {
    const quorum = createQuorum()
    quorum.snapshot(promo(NOW, 6_000))
    quorum.snapshot({ ...promo(NOW + MIN, 0), statements: [{ ...promo(NOW, 0).statements[0]!, calls: 6_600, totalMs: 6_000 * 150 + 600 * 160 }] })
    expect(quorum.vote('reviewer', promoPlan, NOW + MIN)).toMatchObject({ passed: true, reason: expect.stringContaining("чтений по details->>'promo'") })
    // the plain-column plan finds no reads of its own in the same snapshots
    expect(quorum.vote('reviewer', plan, NOW + MIN)!.reason).toContain('чтений orders по customer_id не было')

    const built = NOW + 5 * MIN
    const later = createQuorum()
    later.snapshot(promo(built + 10_000, 8_000))
    later.snapshot({ ...promo(built + 10 * MIN, 0, 150, { seqScan: false }), statements: [{ ...promo(built, 0, 150, { seqScan: false }).statements[0]!, calls: 11_000, totalMs: 8_000 * 150 + 3_000 * 0.8 }] })
    expect(later.verify(promoPlan, built + 10 * MIN, built)).toMatchObject({ metric: 'statement_mean_ms', cameTrue: true })
  })
})
