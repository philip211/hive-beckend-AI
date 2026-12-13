import { describe, expect, it } from 'vitest'
import type { GuardRule } from '@hive/contracts'
import { createRuleTable } from './rules.ts'

const rule = (fields: Partial<GuardRule>): GuardRule => ({
  id: 'limit-letok-1',
  app: 'letok',
  key: 'cust-9',
  action: 'limit',
  perSecond: 2,
  until: new Date(60_000).toISOString(),
  reason: 'перебор',
  by: 'guard',
  ...fields,
})

describe('targeted rules at the door', () => {
  it('limit the key they name and nobody else', () => {
    let clock = 0
    const table = createRuleTable(() => clock)
    table.set({ app: 'letok', rules: [rule({})], ts: new Date(0).toISOString() })
    const verdicts = Array.from({ length: 4 }, () => table.check('letok', 'orders', 'GET /orders/:id', 'cust-9').pass)
    expect(verdicts).toEqual([true, true, false, false])
    expect(table.check('letok', 'orders', 'GET /orders/:id', 'cust-1').pass).toBe(true)
    clock += 1_000
    expect(table.check('letok', 'orders', 'GET /orders/:id', 'cust-9').pass).toBe(true)
  })

  it('block with 403, only on the cell and route they name', () => {
    const table = createRuleTable(() => 0)
    table.set({ app: 'letok', rules: [rule({ action: 'block', cell: 'orders', route: 'GET /orders/:id' })], ts: new Date(0).toISOString() })
    expect(table.check('letok', 'orders', 'GET /orders/:id', 'cust-9')).toMatchObject({ pass: false, status: 403 })
    expect(table.check('letok', 'orders', 'POST /orders', 'cust-9').pass).toBe(true)
    expect(table.check('letok', 'receipts', 'GET /orders/:id', 'cust-9').pass).toBe(true)
    expect(table.check('mafia', 'orders', 'GET /orders/:id', 'cust-9').pass).toBe(true)
  })

  it('stop holding once their time is out, even with no new table', () => {
    let clock = 0
    const table = createRuleTable(() => clock)
    table.set({ app: 'letok', rules: [rule({ action: 'block' })], ts: new Date(0).toISOString() })
    clock = 60_000
    expect(table.check('letok', 'orders', 'GET /orders/:id', 'cust-9').pass).toBe(true)
    expect(table.list('letok')).toEqual([])
  })

  it('are replaced by the next table', () => {
    const table = createRuleTable(() => 0)
    table.set({ app: 'letok', rules: [rule({ action: 'block' })], ts: new Date(0).toISOString() })
    table.set({ app: 'letok', rules: [], ts: new Date(0).toISOString() })
    expect(table.check('letok', 'orders', 'GET /orders/:id', 'cust-9').pass).toBe(true)
  })
})
