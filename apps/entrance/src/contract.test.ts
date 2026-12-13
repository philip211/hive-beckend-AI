import { describe, expect, it } from 'vitest'
import type { AppConfig } from '@hive/contracts'
import { contractHash } from './contract.ts'

const app: AppConfig = {
  platforms: ['web'],
  origins: ['https://a.example.com'],
  publishableKeys: ['pk_test_a_0123456789abcdef'],
  capabilities: { data: '^1' },
  quotas: { rpsUser: 1, rpsApp: 1, storageGb: 1, aiTokensPerDay: 0 },
  slo: { p95Ms: 100, errorRate: 0.01 },
  data: { collections: { notes: { fields: { text: { type: 'text' }, at: { type: 'timestamp', auto: 'now' } }, read: 'public', write: 'signed-in' } } },
}

describe('contract hash', () => {
  it('ignores how the declaration is laid out, and changes with what it says', () => {
    const reordered: AppConfig = { ...app, data: { collections: { notes: { write: 'signed-in', read: 'public', fields: { at: { auto: 'now', type: 'timestamp' }, text: { type: 'text' } } } } } }
    expect(contractHash('a', reordered)).toBe(contractHash('a', app))
    const grown: AppConfig = { ...app, data: { collections: { notes: { ...app.data!.collections.notes!, fields: { ...app.data!.collections.notes!.fields, mood: { type: 'text', optional: true } } } } } }
    expect(contractHash('a', grown)).not.toBe(contractHash('a', app))
    expect(contractHash('b', app)).not.toBe(contractHash('a', app))
    // quotas and origins are not the frontend's contract
    expect(contractHash('a', { ...app, quotas: { ...app.quotas, rpsApp: 50 }, origins: ['https://b.example.com'] })).toBe(contractHash('a', app))
  })
})
