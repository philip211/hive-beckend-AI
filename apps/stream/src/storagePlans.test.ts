import { describe, expect, it } from 'vitest'
import type { HiveMessage, StorageSnapshot } from '@hive/contracts'
import { adviseStorage, liveCachePlan, liveIndexPlan } from '@hive/storage'
import { createLiveHive } from './liveHive.ts'
import { createStoragePlans, STORAGE_PLAN_KEPT_MS } from './storagePlans.ts'

const MIN = 60_000
const T0 = Date.parse('2026-12-09T10:00:00Z')

const orders = (at: number, calls: number): StorageSnapshot => ({
  app: 'letok',
  at,
  statements: [
    { queryId: '42', query: 'SELECT id FROM orders WHERE customer_id = $1', schema: 'orders', table: 'orders', kind: 'read', calls, totalMs: calls * 150, filters: [{ column: 'customer_id' }], seqScan: true },
  ],
  tables: [{ schema: 'orders', table: 'orders', rows: 200_000, bytes: 1, inserts: 0, updates: 0, deletes: 0, partitioned: false, indexes: [{ name: 'orders_pkey', columns: ['id'] }] }],
})
const plan = liveIndexPlan(adviseStorage(orders(T0, 0), orders(T0 + 10 * MIN, 6_000)).find((entry) => entry.rule === 'index')!, T0 + 10 * MIN)
const NOW = T0 + 10 * MIN
const trial = { copiedRows: 200_000, samples: 15, beforeMs: 113.94, afterMs: 0.41, insertRows: 5_000, insertBeforeMs: 124, insertAfterMs: 212, buildMs: 830, indexBytes: 1_600_000, maskedColumns: ['items'] }

describe('index plans in «Эволюция»', () => {
  it('follow the plan from the proposal to the forecast check, the copy replacing the rule’s guess', () => {
    const plans = createStoragePlans()
    expect(plans.proposed({ ...plan, kind: 'capacity' }, NOW)).toBe(false)
    expect(plans.proposed(plan, NOW)).toBe(true)
    expect(plans.list()[0]).toMatchObject({ title: 'Индекс orders (customer_id)', status: 'checking', checks: [{ key: 'hypothetical-index', state: 'pending' }, { key: 'masked-copy', state: 'pending' }, { key: 'auto-rollback', state: 'pending' }] })
    expect(plans.rules()).toEqual(new Set(['storage-index-letok.orders.orders.customer_id']))

    plans.voted({ planId: plan.id, check: 'reviewer', passed: true })
    expect(plans.list()[0]!.checks[0]!).toEqual({ key: 'hypothetical-index', state: 'running' })
    plans.trialed({ planId: plan.id, measured: trial, planner: { costBefore: 8703, costAfter: 909, used: true } })
    expect(plans.list()[0]).toMatchObject({ checks: [{ key: 'hypothetical-index', state: 'passed' }, { key: 'masked-copy', state: 'running' }, { key: 'auto-rollback', state: 'pending' }] })
    expect(plans.list()[0]!.forecast).toEqual([
      { metric: 'statement_mean_ms', from: 113.9, to: 0.4, source: 'copy' },
      { metric: 'write_overhead_percent', from: 0, to: 71, source: 'copy' },
    ])
    plans.voted({ planId: plan.id, check: 'canary', passed: true })
    plans.decided(plan.id, true, NOW + MIN)
    expect(plans.list()[0]!.status).toBe('checking')
    plans.applied({ planId: plan.id, rolledBack: false, reason: 'индекс orders_customer_id_idx построен без блокировки за 1.2 с' }, NOW + 2 * MIN)
    plans.verified({ planId: plan.id, metric: 'statement_mean_ms', actual: 0.83 })
    const change = plans.list()[0]!
    expect(change).toMatchObject({ status: 'applied', decidedAt: NOW + 2 * MIN, checks: [{ key: 'hypothetical-index', state: 'passed' }, { key: 'masked-copy', state: 'passed' }, { key: 'auto-rollback', state: 'passed' }], measured: [{ metric: 'statement_mean_ms', value: 0.8 }] })
    expect(change.explanation.endsWith('Индекс orders_customer_id_idx построен без блокировки за 1.2 с.')).toBe(true)
  })

  it('drop the hypothetical check where there is no HypoPG, and leave the copy alone when the planner said no', () => {
    const without = createStoragePlans()
    without.proposed(plan, NOW)
    without.trialed({ planId: plan.id, measured: trial })
    expect(without.list()[0]!.checks.map((check) => check.key)).toEqual(['masked-copy', 'auto-rollback'])
    const refused = createStoragePlans()
    refused.proposed(plan, NOW)
    refused.voted({ planId: plan.id, check: 'reviewer', passed: true })
    refused.trialed({ planId: plan.id, planner: { costBefore: 120, costAfter: 120, used: false } })
    refused.voted({ planId: plan.id, check: 'canary', passed: false })
    expect(refused.list()[0]).toMatchObject({ checks: [{ key: 'hypothetical-index', state: 'failed' }, { key: 'masked-copy', state: 'pending' }, { key: 'auto-rollback', state: 'pending' }] })
  })

  it('wait for a person when the quorum raised the class to C, and go on once approved', () => {
    const plans = createStoragePlans()
    plans.proposed(plan, NOW)
    plans.voted({ planId: plan.id, check: 'policy', passed: true, checks: ['policy', 'dry-run', 'reviewer', 'canary', 'human'] })
    expect(plans.list()[0]).toMatchObject({ risk: 'C', status: 'checking' })
    plans.voted({ planId: plan.id, check: 'canary', passed: true })
    expect(plans.list()[0]!.status).toBe('waiting')
    plans.decided(plan.id, true, NOW + MIN)
    expect(plans.list()[0]!.status).toBe('checking')
  })

  it('show a cache plan with its one check, the forecast check and the off it may end in', () => {
    const byId = (at: number, calls: number): StorageSnapshot => ({
      app: 'letok',
      at,
      statements: [
        { queryId: '43', query: 'SELECT id FROM orders WHERE id = $1', schema: 'orders', table: 'orders', kind: 'read', route: 'GET /orders/:id', calls, totalMs: calls * 0.2, filters: [{ column: 'id' }], seqScan: false },
      ],
      tables: [{ schema: 'orders', table: 'orders', rows: 200_000, bytes: 1, inserts: 0, updates: 0, deletes: 0, partitioned: false, indexes: [{ name: 'orders_pkey', columns: ['id'] }] }],
    })
    const cache = liveCachePlan(adviseStorage(byId(T0, 0), byId(T0 + 10 * MIN, 180_000)).find((entry) => entry.rule === 'cache')!, NOW)
    const plans = createStoragePlans()
    plans.proposed(cache, NOW)
    expect(plans.list()[0]).toMatchObject({ rule: 'cache', title: 'Кэш GET /orders/:id на 60 мин', checks: [{ key: 'auto-rollback', state: 'pending' }], forecast: [{ metric: 'route_db_reads_per_s', from: 300, to: 6, source: 'rule' }] })
    plans.voted({ planId: cache.id, check: 'canary', passed: true })
    plans.applied({ planId: cache.id, rolledBack: false, reason: 'кэш включён' }, NOW + MIN)
    plans.verified({ planId: cache.id, metric: 'route_db_reads_per_s', actual: 290 })
    plans.revert({ planId: cache.id, reason: 'запросы почти не повторяются' })
    plans.reverted({ planId: cache.id, reverted: true, reason: 'кэш выключен' }, NOW + 7 * MIN)
    expect(plans.list()[0]).toMatchObject({ status: 'rolled-back', checks: [{ key: 'auto-rollback', state: 'failed' }], measured: [{ metric: 'route_db_reads_per_s', value: 290 }] })
  })

  it('show an index the hive built and undid as rolled back, and say why', () => {
    const plans = createStoragePlans()
    plans.proposed(plan, NOW)
    plans.applied({ planId: plan.id, rolledBack: false, reason: 'индекс построен' }, NOW + 2 * MIN)
    expect(plans.list()[0]!.checks.at(-1)).toEqual({ key: 'auto-rollback', state: 'running' })
    plans.verified({ planId: plan.id, metric: 'statement_mean_ms', actual: 140 })
    plans.revert({ planId: plan.id, reason: 'индекс не берут' })
    expect(plans.list()[0]!.checks.at(-1)).toEqual({ key: 'auto-rollback', state: 'running' })
    plans.reverted({ planId: plan.id, reverted: true, reason: 'индекс orders_customer_id_idx удалён без блокировки таблицы' }, NOW + 13 * MIN)
    const change = plans.list()[0]!
    expect(change).toMatchObject({ status: 'rolled-back', decidedAt: NOW + 13 * MIN, measured: [{ metric: 'statement_mean_ms', value: 140 }] })
    expect(change.checks.at(-1)).toEqual({ key: 'auto-rollback', state: 'failed' })
    expect(change.explanation).toMatch(/Индекс построен. Кворум просит откатить: индекс не берут. Индекс orders_customer_id_idx удалён без блокировки таблицы.$/)
  })

  it('say why a plan was rejected, and leave after a day', () => {
    const plans = createStoragePlans()
    plans.proposed(plan, NOW)
    plans.decided(plan.id, false, NOW + MIN, 'на маскированной копии индекс почти не помог')
    expect(plans.list()[0]).toMatchObject({ status: 'rejected', explanation: expect.stringMatching(/На маскированной копии индекс почти не помог\.$/) })
    expect(plans.sweep(NOW + STORAGE_PLAN_KEPT_MS)).toBe(false)
    expect(plans.sweep(NOW + STORAGE_PLAN_KEPT_MS + 1)).toBe(true)
    expect(plans.list()).toEqual([])
  })

  it('reach the console as the hive’s storage, and the same finding is not advised next to its plan', () => {
    const messages: HiveMessage[] = []
    const hive = createLiveHive((message) => messages.push(message), NOW)
    hive.storageSnapshot(orders(T0, 0))
    hive.storageSnapshot(orders(T0 + 10 * MIN, 6_000))
    // an index is never advice: the queen proposes it
    expect(hive.snapshot().hive?.storage ?? []).toEqual([])
    hive.planProposed(plan, NOW)
    hive.planTrialed({ planId: plan.id, ran: true, reason: 'копия orders: 200000 строк', measured: trial })
    const storage = hive.snapshot().hive?.storage!
    expect(storage.map((change) => change.id)).toEqual([plan.id])
    expect(storage[0]!.forecast[0]!.source).toBe('copy')
  })
})
