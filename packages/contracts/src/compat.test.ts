import { describe, expect, it } from 'vitest'
import { compatibilityReport, contractChanges, describeBreak, type ContractDeclaration } from './compat.ts'

const declaration = (overrides: Partial<ContractDeclaration> = {}): ContractDeclaration => ({
  app: 'letok',
  versions: [['data', '1.0.0'], ['files', '1.0.0']],
  data: {
    collections: {
      recipes: {
        fields: { title: { type: 'text' }, rating: { type: 'integer', optional: true }, level: { type: 'enum', values: ['easy', 'hard'] }, authorId: { type: 'uuid' } },
        owner: 'authorId',
        read: 'public',
        write: 'owner',
        live: true,
      },
    },
  },
  files: { buckets: { photos: { maxMb: 5, types: ['image/png', 'image/jpeg'], read: 'public', write: 'signed-in' } } },
  ...overrides,
})

const withRecipes = (change: (recipes: any) => void) => {
  const next = structuredClone(declaration())
  change(next.data!.collections.recipes)
  return next
}

const severities = (before: ContractDeclaration, after: ContractDeclaration) => contractChanges(before, after).map((change) => `${change.severity} ${change.path}`)

describe('the compatibility guard', () => {
  it('lets through what only adds: a collection, an optional field, an index, a bucket, a minor version', () => {
    const after = withRecipes((recipes) => {
      recipes.fields.notes = { type: 'text', optional: true }
      recipes.fields.createdAt = { type: 'timestamp', auto: 'now' }
      recipes.indexes = [['authorId']]
    })
    after.data!.collections.comments = { fields: { text: { type: 'text' } }, read: 'public', write: 'signed-in' }
    after.files!.buckets.avatars = { maxMb: 1, types: ['image/png'], read: 'public', write: 'owner' }
    after.versions = [['data', '1.2.0'], ['files', '1.0.0']]
    expect(contractChanges(declaration(), after)).toEqual([])
  })

  it('breaks on what an old client uses: a field or collection gone, a type, an enum value, a required field it does not send', () => {
    expect(severities(declaration(), withRecipes((recipes) => delete recipes.fields.rating))).toEqual(['breaks data.collections.recipes.fields.rating'])
    expect(severities(declaration(), withRecipes((recipes) => (recipes.fields.rating.type = 'number')))).toEqual(['breaks data.collections.recipes.fields.rating'])
    expect(severities(declaration(), withRecipes((recipes) => (recipes.fields.level.values = ['easy'])))).toEqual(['breaks data.collections.recipes.fields.level'])
    expect(severities(declaration(), withRecipes((recipes) => delete recipes.fields.rating.optional))).toEqual(['breaks data.collections.recipes.fields.rating'])
    expect(severities(declaration(), withRecipes((recipes) => (recipes.fields.cookMinutes = { type: 'integer' })))).toEqual(['breaks data.collections.recipes.fields.cookMinutes'])
    expect(severities(declaration(), withRecipes((recipes) => (recipes.live = false)))).toEqual(['breaks data.collections.recipes'])
    expect(severities(declaration(), declaration({ data: null }))).toEqual(['breaks data.collections.recipes'])
    expect(severities(declaration(), declaration({ versions: [['data', '2.0.0']] }))).toEqual(['breaks capabilities.data', 'breaks capabilities.files'])
    expect(severities(declaration(), declaration({ files: undefined }))).toEqual(['breaks files.buckets.photos'])
  })

  it('a required field nobody sends from a frontend breaks nobody', () => {
    const before = withRecipes((recipes) => (recipes.write = 'nobody'))
    const after = withRecipes((recipes) => {
      recipes.write = 'nobody'
      recipes.fields.score = { type: 'integer' }
    })
    expect(contractChanges(before, after)).toEqual([])
  })

  it('warns where an old client may now be refused: stricter rules, shorter text, a new unique, narrower buckets', () => {
    const after = withRecipes((recipes) => {
      recipes.read = 'signed-in'
      recipes.fields.title.maxLength = 80
      recipes.fields.title.unique = true
    })
    after.files!.buckets.photos = { maxMb: 2, types: ['image/png'], read: 'public', write: 'owner' }
    expect(contractChanges(declaration(), after).every((change) => change.severity === 'warns')).toBe(true)
    expect(contractChanges(declaration(), after)).toHaveLength(6)
  })

  it('ranks the versions: broken first, then the ones it cannot judge, by sessions', () => {
    const current = { hash: 'c'.repeat(64), declaration: withRecipes((recipes) => delete recipes.fields.rating) }
    const old = declaration()
    const version = (appVersion: string, contractHash: string, sessions: number) => ({ platform: 'telegram' as const, sdkVersion: '0.2.0', appVersion, contractHash, sessions, active: 0, lastSeen: 0 })
    const report = compatibilityReport([version('1.4', current.hash, 50), version('1.2', '', 5), version('1.3', 'o'.repeat(64), 412)], current, (hash) => (hash === 'o'.repeat(64) ? old : undefined))
    expect(report.map((client) => `${client.appVersion} ${client.status}`)).toEqual(['1.3 breaks', '1.2 unknown', '1.4 current'])
    expect(describeBreak(report[0])).toBe('telegram 1.3 (412 сесс.): поле rating убрано: старые клиенты читают и пишут его')
  })
})
