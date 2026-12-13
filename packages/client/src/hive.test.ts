import { describe, expect, it } from 'vitest'
import { createHive, HiveError, type SessionStorage } from './index.ts'

const token = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300, ...claims })).toString('base64url')}.sig`
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

type Sent = { path: string; body: Record<string, unknown>; authorization: string }

/** A hive in a function: answers by path, remembers what was sent. */
const fakeHive = (routes: Record<string, (body: Record<string, unknown>, sent: Sent) => Response | Promise<Response>>) => {
  const sent: Sent[] = []
  let hellos = 0
  const fetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const authorization = new Headers(init?.headers).get('authorization') ?? ''
    if (path === '/v1/hello') {
      hellos += 1
      return json(200, {
        sessionId: `s-${hellos}`,
        anonToken: token({ sub: `s-${hellos}` }),
        granted: [{ capability: 'data', version: '1.0.0', limits: { rps: 10, payloadKb: 64 } }],
        denied: [],
        contract: { hash: 'a'.repeat(64), compatible: true, minSdk: '0.1.0' },
        threatLevel: 0,
      })
    }
    const entry = { path, body, authorization }
    sent.push(entry)
    const route = routes[path]
    if (!route) return json(404, { error: 'not_found', message: `нет ${path}` })
    return route(body, entry)
  }) as typeof globalThis.fetch
  return { fetch, sent, hellos: () => hellos }
}

const memory = (): SessionStorage & { values: Map<string, string> } => {
  const values = new Map<string, string>()
  return { values, get: (key) => values.get(key) ?? null, set: (key, value) => void values.set(key, value), remove: (key) => void values.delete(key) }
}

const base = { url: 'https://hive.example.com', appId: 'recipes', publishableKey: 'pk_test_recipes_0123456789', random: () => 0.5, sleep: async () => {} }

type Recipe = { title: string; authorId: string; createdAt: string; rating: number }

describe('createHive', () => {
  it('shakes hands lazily, once, and sends the query as the hive expects it', async () => {
    const hive = fakeHive({ '/v1/data/query': () => json(200, { rows: [{ id: 'r1', title: 'Борщ' }] }) })
    const client = createHive<{ recipes: Recipe }>({ ...base, fetch: hive.fetch, storage: memory() })
    expect(hive.hellos()).toBe(0)
    const rows = await client.data('recipes').where({ authorId: 'u1' }).where({ rating: { gte: 4 } }).orderBy('createdAt', 'desc').limit(50).get()
    await client.data('recipes').get()
    expect(rows).toEqual([{ id: 'r1', title: 'Борщ' }])
    expect(hive.hellos()).toBe(1)
    expect(hive.sent[0]!.body).toEqual({ collection: 'recipes', where: { authorId: 'u1', rating: { gte: 4 } }, orderBy: [{ field: 'createdAt', desc: true }], limit: 50 })
    expect(hive.sent[1]!.body).toEqual({ collection: 'recipes' })
    expect(hive.sent[0]!.authorization).toMatch(/^Bearer e30\./)
  })

  it('inserts one row or many, updates and deletes by where', async () => {
    const hive = fakeHive({
      '/v1/data/insert': (body) => json(200, { rows: (body.rows as object[]).map((row, index) => ({ id: `r${index}`, ...row })) }),
      '/v1/data/update': () => json(200, { rows: [{ id: 'r0', title: 'Щи' }] }),
      '/v1/data/delete': () => json(200, { count: 2 }),
    })
    const client = createHive({ ...base, fetch: hive.fetch, storage: memory() })
    expect(await client.data('recipes').insert({ title: 'Борщ' })).toEqual({ id: 'r0', title: 'Борщ' })
    expect(await client.data('recipes').insert([{ title: 'a' }, { title: 'b' }])).toHaveLength(2)
    expect(await client.data('recipes').where({ id: 'r0' }).update({ title: 'Щи' })).toEqual([{ id: 'r0', title: 'Щи' }])
    expect(await client.data('favorites').where({ recipeId: 'r0' }).delete()).toBe(2)
    expect(hive.sent.map((entry) => entry.body)).toEqual([
      { collection: 'recipes', rows: [{ title: 'Борщ' }] },
      { collection: 'recipes', rows: [{ title: 'a' }, { title: 'b' }] },
      { collection: 'recipes', where: { id: 'r0' }, set: { title: 'Щи' } },
      { collection: 'favorites', where: { recipeId: 'r0' } },
    ])
  })

  it('throws what a retry cannot fix, in the hive\'s words, and retries what it can', async () => {
    let calls = 0
    const hive = fakeHive({
      '/v1/data/query': () => (++calls < 3 ? json(503, { error: 'unavailable', message: 'хранилище не ответило' }) : json(200, { rows: [] })),
      '/v1/data/insert': () => json(403, { error: 'forbidden', message: 'эту коллекцию фронтенд не меняет' }),
    })
    const client = createHive({ ...base, fetch: hive.fetch, storage: memory() })
    expect(await client.data('news').get()).toEqual([])
    expect(calls).toBe(3)
    const refusal = await client.data('news').insert({ text: 'x' }).catch((error: unknown) => error)
    expect(refusal).toBeInstanceOf(HiveError)
    expect(refusal).toMatchObject({ code: 'forbidden', message: 'эту коллекцию фронтенд не меняет' })
  })

  it('signs in, sends the person\'s token, keeps the session, renews it and signs out', async () => {
    const storage = memory()
    let refreshes = 0
    const session = (expiresIn: number, refresh: string) => ({ user: { id: 'u1', email: 'anna@example.com' }, accessToken: token({ uid: 'u1', n: refresh }), refreshToken: refresh, expiresAt: Date.now() + expiresIn })
    const hive = fakeHive({
      '/v1/auth/sign-in': (body) => (body.password === 'верный-пароль' ? json(200, session(1_000, 'refresh-1')) : json(401, { error: 'unauthorized', message: 'неверный email или пароль' })),
      '/v1/auth/refresh': (body) => (refreshes++, json(200, session(900_000, `${String(body.refreshToken)}+`))),
      '/v1/auth/sign-out': () => json(200, { ok: true }),
      '/v1/data/query': () => json(200, { rows: [] }),
    })
    const client = createHive({ ...base, fetch: hive.fetch, storage })
    const seen: (string | null)[] = []
    client.auth.onChange((user) => seen.push(user?.id ?? null))

    await expect(client.auth.signIn({ email: 'anna@example.com', password: 'не тот' })).rejects.toMatchObject({ code: 'unauthorized' })
    expect(await client.auth.signIn({ email: 'anna@example.com', password: 'верный-пароль' })).toEqual({ id: 'u1', email: 'anna@example.com' })
    expect(client.auth.user?.email).toBe('anna@example.com')
    expect(storage.values.get('hive.recipes.session')).toContain('refresh-1')

    // the access token has 1 s left: the next request renews it first, with the refresh token
    await client.data('favorites').get()
    expect(refreshes).toBe(1)
    expect(hive.sent.find((entry) => entry.path === '/v1/auth/refresh')!.body).toEqual({ refreshToken: 'refresh-1' })
    expect(JSON.parse(Buffer.from(hive.sent.at(-1)!.authorization.split('.')[1]!, 'base64url').toString())).toMatchObject({ uid: 'u1', n: 'refresh-1+' })

    // a new page with the same storage is still signed in
    expect(createHive({ ...base, fetch: hive.fetch, storage }).auth.user?.id).toBe('u1')

    await client.auth.signOut()
    expect(client.auth.user).toBeNull()
    expect(storage.values.has('hive.recipes.session')).toBe(false)
    expect(seen).toEqual(['u1', null])
  })

  it('a refresh token the hive no longer knows signs the person out, and the request goes on anonymously', async () => {
    const storage = memory()
    storage.set('hive.recipes.session', JSON.stringify({ user: { id: 'u1', email: 'a@b.c' }, accessToken: 'old', refreshToken: 'gone', expiresAt: 0 }))
    const hive = fakeHive({
      '/v1/auth/refresh': () => json(401, { error: 'unauthorized', message: 'сессия истекла' }),
      '/v1/data/query': () => json(200, { rows: [{ id: 'public' }] }),
    })
    const client = createHive({ ...base, fetch: hive.fetch, storage })
    expect(await client.data('recipes').get()).toEqual([{ id: 'public' }])
    expect(client.auth.user).toBeNull()
  })

  it('calls a server function and returns its result', async () => {
    const hive = fakeHive({ '/v1/call/recipes.suggest': (body) => json(200, { result: { ideas: (body.args as { ingredients: string[] }).ingredients } }) })
    const client = createHive({ ...base, fetch: hive.fetch, storage: memory() })
    expect(await client.call('recipes.suggest', { ingredients: ['свёкла'] })).toEqual({ ideas: ['свёкла'] })
  })

  it('live: delivers every rows event, reconnects when the stream ends, stops when asked', async () => {
    const encoder = new TextEncoder()
    let connections = 0
    const hive = fakeHive({
      '/v1/data/live': () => {
        connections += 1
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode(`event: rows\ndata: {"rows":[{"id":"c${connections}"}]}\n\n: ♥\n\n`))
            controller.enqueue(encoder.encode(`event: rows\ndata: {"rows":[{"id":"c${connections}"},`))
            controller.enqueue(encoder.encode(`{"id":"d${connections}"}]}\n\n`))
            controller.close()
          },
        })
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const client = createHive({ ...base, fetch: hive.fetch, storage: memory() })
    const received: string[][] = []
    let stop = () => {}
    await new Promise<void>((resolve) => {
      stop = client.data('comments').where({ recipeId: 'r1' }).live((rows) => {
        received.push(rows.map((row) => row.id))
        if (received.length === 4) resolve()
      })
    })
    stop()
    expect(received).toEqual([['c1'], ['c1', 'd1'], ['c2'], ['c2', 'd2']])
    expect(hive.sent[0]!.body).toEqual({ collection: 'comments', where: { recipeId: 'r1' } })
  })

  it('live: an error a retry cannot fix stops the subscription and is reported', async () => {
    const hive = fakeHive({ '/v1/data/live': () => json(400, { error: 'bad_request', message: '«news» не живая коллекция' }) })
    const client = createHive({ ...base, fetch: hive.fetch, storage: memory() })
    const error = await new Promise<HiveError>((resolve) => client.data('news').live(() => {}, resolve))
    expect(error).toMatchObject({ code: 'bad_request', message: '«news» не живая коллекция' })
  })
})
