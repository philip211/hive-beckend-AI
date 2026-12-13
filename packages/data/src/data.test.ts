import { describe, expect, it } from 'vitest'
import { dataProblems, type AppData } from '@hive/contracts'
import { createLiveHub } from './live.ts'
import { collectionSql, indexName, schemaSql } from './schema.ts'
import { DataRefusal, deleteSql, insertSql, refusalOf, selectSql, updateSql, type Caller } from './sql.ts'

const data: AppData = {
  collections: {
    recipes: {
      fields: {
        title: { type: 'text', maxLength: 120 },
        authorId: { type: 'uuid' },
        createdAt: { type: 'timestamp', auto: 'now' },
        rating: { type: 'number', optional: true },
        difficulty: { type: 'enum', values: ['easy', 'hard'] },
        ingredients: { type: 'json', optional: true },
      },
      owner: 'authorId',
      read: 'public',
      write: 'owner',
      live: true,
      indexes: [['authorId', 'createdAt']],
    },
    favorites: { fields: { userId: { type: 'uuid' }, recipeId: { type: 'uuid' } }, owner: 'userId', read: 'owner', write: 'owner' },
    news: { fields: { text: { type: 'text' } }, read: 'signed-in', write: 'nobody' },
  },
}

const ANNA = '0190a1b2-0000-7000-8000-00000000000a'
const BORIS = '0190a1b2-0000-7000-8000-00000000000b'
const anon: Caller = { session: 's-1', user: null }
const anna: Caller = { session: 's-2', user: ANNA }

const refusal = (run: () => unknown) => {
  try {
    run()
  } catch (error) {
    if (error instanceof DataRefusal) return `${error.code}: ${error.message}`
    throw error
  }
  return 'no refusal'
}

describe('declaration rules', () => {
  it('accepts a sound declaration and names what is wrong with a broken one', () => {
    expect(dataProblems('recipes', data)).toEqual([])
    expect(
      dataProblems('x', {
        collections: {
          hive_users: { fields: { id: { type: 'text' } }, read: 'owner', write: 'owner' },
          bad: { fields: { kind: { type: 'enum' }, at: { type: 'text', auto: 'now' } }, owner: 'kind', read: 'public', write: 'signed-in', indexes: [['nope']] },
        },
      }),
    ).toEqual([
      'apps.x.data.collections.hive_users: names starting with hive_ belong to the hive',
      'apps.x.data.collections.hive_users.fields.id: every row has an id already, made by the hive',
      'apps.x.data.collections.hive_users: read or write "owner" needs an owner field',
      'apps.x.data.collections.bad.fields.kind: an enum needs values',
      'apps.x.data.collections.bad.fields.at: auto: now is only for a timestamp',
      'apps.x.data.collections.bad.owner: kind must be a uuid (the person\'s id)',
      'apps.x.data.collections.bad.indexes: no field nope',
    ])
  })
})

describe('schema', () => {
  it('grows tables additively, with indexes for unique fields, the owner and the declared ones', () => {
    const sql = collectionSql('recipes', data.collections.recipes!)
    expect(sql[0]).toBe('CREATE TABLE IF NOT EXISTS data."recipes" (id uuid PRIMARY KEY DEFAULT gen_random_uuid())')
    expect(sql).toContain('ALTER TABLE data."recipes" ADD COLUMN IF NOT EXISTS "ingredients" jsonb')
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "recipes__authorId_createdAt" ON data."recipes" ("authorId", "createdAt")')
    // the declared index starts with the owner, so no separate owner index
    expect(sql.filter((line) => line.includes('INDEX'))).toHaveLength(1)
    expect(sql.at(-1)).toContain('CREATE OR REPLACE TRIGGER hive_live')
    expect(collectionSql('favorites', data.collections.favorites!)).toContain('CREATE INDEX IF NOT EXISTS "favorites__userId" ON data."favorites" ("userId")')
    expect(collectionSql('news', data.collections.news!).at(-1)).toBe('DROP TRIGGER IF EXISTS hive_live ON data."news"')
    expect(schemaSql(data).some((line) => line.includes('DROP TABLE') || line.includes('DROP COLUMN'))).toBe(false)
  })

  it('keeps index names within 63 bytes', () => {
    const name = indexName('a_very_long_collection_name_for_tests', ['firstLongField', 'secondLongField', 'third'])
    expect(name.length).toBeLessThanOrEqual(63)
    expect(name).not.toBe(indexName('a_very_long_collection_name_for_tests', ['firstLongField', 'secondLongField', 'fourth']))
  })
})

describe('reading', () => {
  it('compiles where, order and limit into parameters, never into the text', () => {
    expect(
      selectSql(data, { collection: 'recipes', where: { authorId: ANNA, rating: { gte: 4 }, difficulty: { in: ['easy', 'hard'] } }, orderBy: [{ field: 'createdAt', desc: true }], limit: 50 }, anon),
    ).toEqual({
      text: 'SELECT "id", "title", "authorId", "createdAt", "rating", "difficulty", "ingredients" FROM data."recipes" WHERE "authorId" = $1 AND "rating" >= $2 AND "difficulty" = ANY($3) ORDER BY "createdAt" DESC LIMIT 50',
      values: [ANNA, 4, ['easy', 'hard']],
    })
    expect(selectSql(data, { collection: 'recipes', where: { rating: null } }, anon).text).toContain('WHERE "rating" IS NULL LIMIT 100')
  })

  it('owner rows are only the signed-in person\'s, whatever the query asks', () => {
    expect(selectSql(data, { collection: 'favorites', where: { userId: BORIS } }, anna)).toEqual({
      text: 'SELECT "id", "userId", "recipeId" FROM data."favorites" WHERE "userId" = $1 AND "userId" = $2 LIMIT 100',
      values: [BORIS, ANNA],
    })
    expect(refusal(() => selectSql(data, { collection: 'favorites' }, anon))).toBe('unauthorized: чтение своих строк: нужно войти')
    expect(refusal(() => selectSql(data, { collection: 'news' }, anon))).toBe('unauthorized: чтение: нужно войти')
  })

  it('refuses unknown collections, fields and ill-typed values', () => {
    expect(refusal(() => selectSql(data, { collection: 'users' }, anon))).toBe('not_found: коллекции «users» нет у приложения')
    expect(refusal(() => selectSql(data, { collection: 'recipes', where: { password: 'x' } }, anon))).toBe('bad_request: у коллекции нет поля «password»')
    expect(refusal(() => selectSql(data, { collection: 'recipes', where: { rating: 'five' } }, anon))).toBe('bad_request: rating: нужно число')
    expect(refusal(() => selectSql(data, { collection: 'recipes', where: { ingredients: 'x' } }, anon))).toMatch(/по JSON фильтровать нельзя/)
    expect(refusal(() => selectSql(data, { collection: 'recipes', where: { rating: { gt: null } } }, anon))).toMatch(/только на равенство/)
  })
})

describe('writing', () => {
  it('fills the owner and auto timestamps itself and checks every field', () => {
    expect(insertSql(data, { collection: 'recipes', rows: [{ title: 'Борщ', difficulty: 'hard', ingredients: [{ name: 'свёкла' }], createdAt: '1999-01-01T00:00:00Z' }] }, anna)).toEqual({
      text: 'INSERT INTO data."recipes" ("title", "authorId", "createdAt", "rating", "difficulty", "ingredients") VALUES ($1, $2, now(), NULL, $3, $4) RETURNING "id", "title", "authorId", "createdAt", "rating", "difficulty", "ingredients"',
      values: ['Борщ', ANNA, 'hard', '[{"name":"свёкла"}]'],
    })
    expect(refusal(() => insertSql(data, { collection: 'recipes', rows: [{ title: 'x', difficulty: 'easy', authorId: BORIS }] }, anna))).toMatch(/^forbidden: authorId/)
    expect(refusal(() => insertSql(data, { collection: 'recipes', rows: [{ title: 'x' }] }, anna))).toBe('bad_request: difficulty: обязательное поле')
    expect(refusal(() => insertSql(data, { collection: 'recipes', rows: [{ title: 'x', difficulty: 'medium' }] }, anna))).toBe('bad_request: difficulty: одно из easy, hard')
    expect(refusal(() => insertSql(data, { collection: 'recipes', rows: [{ title: 'x'.repeat(121), difficulty: 'easy' }] }, anna))).toBe('bad_request: title: длиннее 120 символов')
    expect(refusal(() => insertSql(data, { collection: 'recipes', rows: [{ id: ANNA, title: 'x', difficulty: 'easy' }] }, anna))).toBe('bad_request: id делает улей')
    expect(refusal(() => insertSql(data, { collection: 'recipes', rows: [{ title: 'x', difficulty: 'easy' }] }, anon))).toBe('unauthorized: запись: нужно войти')
    expect(refusal(() => insertSql(data, { collection: 'news', rows: [{ text: 'x' }] }, anna))).toBe('forbidden: эту коллекцию фронтенд не меняет')
  })

  it('updates and deletes reach only the owner\'s rows and always name which rows', () => {
    expect(updateSql(data, { collection: 'recipes', where: { id: BORIS }, set: { title: 'Щи', rating: null } }, anna)).toEqual({
      text: 'UPDATE data."recipes" SET "title" = $1, "rating" = NULL WHERE "id" = $2 AND "authorId" = $3 RETURNING "id", "title", "authorId", "createdAt", "rating", "difficulty", "ingredients"',
      values: ['Щи', BORIS, ANNA],
    })
    expect(refusal(() => updateSql(data, { collection: 'recipes', where: { id: BORIS }, set: { authorId: ANNA } }, anna))).toBe('forbidden: authorId меняет только улей')
    expect(refusal(() => updateSql(data, { collection: 'recipes', where: { id: BORIS }, set: { createdAt: '2026-01-01T00:00:00Z' } }, anna))).toBe('forbidden: createdAt меняет только улей')
    expect(refusal(() => updateSql(data, { collection: 'recipes', where: {}, set: { title: 'x' } }, anna))).toMatch(/нужно условие where/)
    expect(deleteSql(data, { collection: 'favorites', where: { recipeId: BORIS } }, anna)).toEqual({
      text: 'DELETE FROM data."favorites" WHERE "recipeId" = $1 AND "userId" = $2',
      values: [BORIS, ANNA],
    })
  })

  it('turns the store\'s errors into ones a frontend can act on', () => {
    expect(refusalOf({ code: '23505', detail: 'Key (email)=(a@b) already exists.' })?.code).toBe('conflict')
    expect(refusalOf({ code: '42P01' })?.code).toBe('unavailable')
    expect(refusalOf({ code: '57P01' })).toBeNull()
  })
})

describe('live queries', () => {
  const manual = () => {
    const timers: (() => void)[] = []
    return { setTimer: (run: () => void) => void timers.push(run), flush: () => timers.splice(0).forEach((run) => run()) }
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

  it('sends the first rows at once, re-runs once per burst, and only sends what changed', async () => {
    const clock = manual()
    const hub = createLiveHub({ setTimer: clock.setTimer })
    let rows = [{ id: 1 }]
    let runs = 0
    const sent: unknown[][] = []
    hub.subscribe({ app: 'a', collection: 'recipes', session: 's', run: async () => (runs++, rows), push: (next) => sent.push(next), fail: () => {} })
    await tick()
    expect(sent).toEqual([[{ id: 1 }]])

    hub.changed('a', 'recipes')
    hub.changed('a', 'recipes')
    hub.changed('a', 'other')
    hub.changed('b', 'recipes')
    clock.flush()
    await tick()
    expect(runs).toBe(2)
    expect(sent).toHaveLength(1)

    rows = [{ id: 1 }, { id: 2 }]
    hub.changed('a', 'recipes')
    clock.flush()
    await tick()
    expect(sent.at(-1)).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('limits subscriptions per session and stops cleanly', async () => {
    const hub = createLiveHub({ perSession: 1 })
    const first = hub.subscribe({ app: 'a', collection: 'c', session: 's', run: async () => [], push: () => {}, fail: () => {} })
    expect(hub.subscribe({ app: 'a', collection: 'c', session: 's', run: async () => [], push: () => {}, fail: () => {} })).toEqual({ refused: 'не больше 1 живых запросов на сессию' })
    if ('stop' in first) first.stop()
    expect(hub.size()).toBe(0)
  })
})

describe('codegen', () => {
  it('writes row types, the contract hash and a ready client from the declaration', async () => {
    const { renderClient } = await import('./codegen.ts')
    const source = renderClient(
      'recipe-book',
      { platforms: ['web'], origins: ['https://r.example.com'], publishableKeys: ['pk_test_recipes_0123456789'], capabilities: { data: '^1', auth: '^1' }, quotas: { rpsUser: 10, rpsApp: 100, storageGb: 1, aiTokensPerDay: 0 }, slo: { p95Ms: 100, errorRate: 0.01 }, data },
      'f'.repeat(64),
    )
    expect(source).toContain("export const contractHash = '" + 'f'.repeat(64) + "'")
    expect(source).toContain('export const createRecipeBook = ')
    expect(source).toContain("  difficulty: \"easy\" | \"hard\"")
    expect(source).toContain('  rating: number | null')
    expect(source).toContain('  authorId: string // владелец: ставит улей')
    expect(source).toContain('/** favorites: читают — только владелец, пишут — только владелец. */')
    expect(source).toContain("    wants: ['data@^1', 'auth@^1'],")
    expect(source).toContain('  news: NewsRow')
  })
})
