import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildPlan, formatPlan } from './plan.ts'
import { scanProject } from './scan.ts'

const fixture = (name: string) => join(import.meta.dirname, '..', 'fixtures', name)
const recipes = scanProject(fixture('recipes-app'))
const shop = scanProject(fixture('supabase-shop'))

const texts = (plan: ReturnType<typeof buildPlan>, kind: string) => plan.lines.filter((line) => line.kind === kind).map((line) => line.text)

describe('scanProject on the hive SDK', () => {
  it('finds every collection and types fields from the TypeScript types', () => {
    expect(recipes.collections.map((table) => table.name).sort()).toEqual(['comments', 'favorites', 'recipes'])
    const recipe = recipes.collections.find((table) => table.name === 'recipes')!
    const typed = (name: string) => recipe.fields.find((field) => field.name === name && field.use === 'type')?.type
    expect(typed('difficulty')).toMatchObject({ kind: 'enum', values: ['easy', 'medium', 'hard'] })
    expect(typed('cookMinutes')?.kind).toBe('number')
    expect(typed('ingredients')?.kind).toBe('json')
    expect(typed('photoUrl')?.optional).toBe(true)
  })

  it('reads filters, sorts and live queries with their source lines', () => {
    const recipe = recipes.collections.find((table) => table.name === 'recipes')!
    const byAuthor = recipe.reads.find((read) => read.filters.length)!
    expect(byAuthor.filters).toEqual([{ field: 'authorId', owner: false }])
    expect(byAuthor.order).toEqual({ field: 'createdAt', descending: true })
    expect(byAuthor.source.file).toMatch(/RecipeFeed\.tsx$/)
    expect(byAuthor.source.line).toBeGreaterThan(1)
    const favorites = recipes.collections.find((table) => table.name === 'favorites')!
    expect(favorites.reads[0].filters).toEqual([{ field: 'userId', owner: true }])
    expect(favorites.writes.map((write) => write.kind).sort()).toEqual(['delete', 'insert'])
    expect(recipes.collections.flatMap((table) => table.reads).filter((read) => read.live)).toHaveLength(3)
  })

  it('finds files, sign-in, server calls and requests that bypass the SDK', () => {
    expect(recipes.buckets).toMatchObject([{ name: 'recipe-photos', imagesOnly: true }])
    expect(recipes.auth.map((use) => use.method).sort()).toEqual(['signIn', 'signUp'])
    expect(recipes.calls).toMatchObject([{ name: 'recipes.suggest', args: ['ingredients', 'limit'] }])
    expect(recipes.endpoints.map((endpoint) => `${endpoint.method} ${endpoint.url.split('?')[0]}`).sort()).toEqual(['GET /api/search', 'POST /api/reports'])
  })
})

describe('scanProject on supabase-js', () => {
  it('reads tables, eq filters, descending order and channels, and ignores Array.from', () => {
    expect(shop.collections.map((table) => table.name)).toEqual(['orders'])
    const orders = shop.collections[0]
    expect(orders.reads[0].filters).toEqual([{ field: 'status', owner: false }])
    expect(orders.reads[0].order).toEqual({ field: 'created_at', descending: true })
    expect(orders.reads.some((read) => read.filters.some((filter) => filter.field === 'user_id' && filter.owner))).toBe(true)
    expect(orders.channels).toHaveLength(1)
    expect(shop.buckets.map((bucket) => bucket.name)).toEqual(['menu-photos'])
    expect(shop.auth.map((use) => use.method)).toEqual(['signInWithPassword'])
  })
})

describe('buildPlan', () => {
  const plan = buildPlan(recipes)

  it('proposes tables with typed columns, references and personal data', () => {
    const tables = texts(plan, 'table')
    expect(tables).toHaveLength(4)
    expect(tables.find((text) => text.startsWith('table recipes'))).toContain('authorId → users')
    expect(tables.find((text) => text.startsWith('table recipes'))).toContain("difficulty check ('easy', 'medium', 'hard')")
    expect(tables.find((text) => text.startsWith('table comments'))).toContain('recipeId → recipes')
    expect(tables.find((text) => text.startsWith('table users'))).toContain('email [перс. данные, уникальное]')
    expect(plan.tables.find((table) => table.name === 'recipes')!.columns.find((column) => column.name === 'cookMinutes')!.sql).toBe('integer')
  })

  it('derives one index per read pattern, each tied to its line', () => {
    expect(texts(plan, 'index').sort()).toEqual(['index comments(recipeId, createdAt)', 'index favorites(userId)', 'index recipes(authorId, createdAt)', 'index recipes(createdAt)'])
    expect(plan.lines.find((line) => line.text === 'index recipes(authorId, createdAt)')!.why).toBe('where + orderBy в RecipeFeed.tsx:9')
  })

  it('keeps rights closed unless the code shows the owner, and asks about open reads', () => {
    expect(texts(plan, 'policy')).toContain('policy favorites: читать — только владельцу, менять — только владельцу (userId)')
    expect(texts(plan, 'policy').find((text) => text.startsWith('policy recipes'))).toContain('читать — закрыто, пока не подтвердишь')
    const checks = texts(plan, 'check')
    expect(checks.some((text) => text.includes('recipes читают без фильтра'))).toBe(true)
    expect(checks.some((text) => text.includes('favorites читают'))).toBe(false)
  })

  it('flags values the browser must not decide and requests that bypass the SDK', () => {
    const checks = texts(plan, 'check')
    expect(checks).toContain('проверь: поле «rating» в recipes пишется с фронтенда — его нужно считать на сервере')
    expect(checks.some((text) => text.includes('GET /api/search'))).toBe(true)
    expect(buildPlan(shop).lines.some((line) => line.text.includes('«total» в orders'))).toBe(true)
  })

  it('lists realtime, files, sign-in and function stubs, and summarises', () => {
    expect(texts(plan, 'realtime').sort()).toEqual(['realtime: comments', 'realtime: favorites', 'realtime: recipes'])
    expect(texts(plan, 'bucket')).toEqual(['bucket recipe-photos (до 5 МБ, только изображения)'])
    expect(texts(plan, 'auth')[0]).toContain('вход по email и паролю')
    expect(texts(plan, 'function')[0]).toContain('recipes.suggest(ingredients, limit)')
    expect(plan.summary).toBe('Найдено: 4 таблицы · 3 живых запроса · 1 бакет · вход по email · 1 функция')
    expect(buildPlan(shop).lines.map((line) => line.text)).toContain('index orders(status, created_at)')
  })

  it('formats the diff with + and ? lines and their sources', () => {
    const text = formatPlan(plan)
    expect(text.split('\n')[0]).toBe(plan.summary)
    expect(text).toMatch(/^\+ index recipes\(authorId, createdAt\)\s+← where \+ orderBy в RecipeFeed\.tsx:9$/m)
    expect(text).toMatch(/^\? проверь: поле «rating»/m)
  })
})

describe('the bundled sample scan', () => {
  it('matches a fresh scan of the recipes fixture, so the dashboard demo shows what the scanner really finds', async () => {
    const { readFileSync } = await import('node:fs')
    const bundled = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'recipes-app.scan.json'), 'utf8'))
    expect(bundled).toEqual(JSON.parse(JSON.stringify(recipes)))
  })
})
