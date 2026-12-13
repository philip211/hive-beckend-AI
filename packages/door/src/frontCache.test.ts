import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { serveDoor as createFront, type ServedDoor as Front } from './serve.ts'
import { cacheableAnswer, cacheableRequest, createFrontCache, MAX_BODY, MAX_ENTRIES, matchesRoute } from './index.ts'

describe('the cache of a front', () => {
  it('matches a route by method and path, a :parameter standing for one segment', () => {
    const segments = ['orders', ':id']
    expect(matchesRoute(segments, 'GET', '/orders/0b6e')).toBe(true)
    expect(matchesRoute(segments, 'GET', '/orders')).toBe(false)
    expect(matchesRoute(segments, 'GET', '/orders/0b6e/items')).toBe(false)
    expect(matchesRoute(segments, 'GET', '/orders/')).toBe(false)
    expect(matchesRoute(segments, 'POST', '/orders/0b6e')).toBe(false)
  })

  it('keeps only the plain public answer', () => {
    expect(cacheableRequest({ method: 'GET', headers: {} })).toBe(true)
    expect(cacheableRequest({ method: 'GET', headers: { authorization: 'Bearer x' } })).toBe(false)
    expect(cacheableRequest({ method: 'GET', headers: { cookie: 's=1' } })).toBe(false)
    expect(cacheableAnswer(200, {})).toBe(true)
    expect(cacheableAnswer(404, {})).toBe(false)
    expect(cacheableAnswer(200, { 'set-cookie': ['s=1'] })).toBe(false)
    expect(cacheableAnswer(200, { 'cache-control': 'private, max-age=60' })).toBe(false)
    expect(cacheableAnswer(200, { 'cache-control': 'no-store' })).toBe(false)
  })

  it('answers a repeated request until its time is up, apart for each path and query, and forgets on off', () => {
    let clock = 0
    const cache = createFrontCache(() => clock)
    const request = (url: string) => ({ method: 'GET', headers: {}, url })
    expect(cache.lookup(request('/orders/1'))).toBeNull()
    cache.set('GET /orders/:id', 30)
    const miss = cache.lookup(request('/orders/1'))!
    expect(miss.hit).toBeUndefined()
    miss.keep!(200, { 'content-type': 'application/json', connection: 'keep-alive' }, Buffer.from('{"id":1}'))
    clock = 29_000
    const hit = cache.lookup(request('/orders/1'))!
    expect(hit.hit!.body.toString()).toBe('{"id":1}')
    expect(hit.hit!.headers).toEqual({ 'content-type': 'application/json', 'content-length': '8' })
    expect(hit.ageSeconds).toBe(29)
    expect(cache.lookup(request('/orders/1?x=1'))!.hit).toBeUndefined()
    clock = 30_001
    expect(cache.lookup(request('/orders/1'))!.hit).toBeUndefined()
    expect(cache.list()).toEqual([{ route: 'GET /orders/:id', ttlSeconds: 30, entries: 0, hits: 1, misses: 3 }])
    cache.set('GET /orders/:id', 0)
    expect(cache.lookup(request('/orders/1'))).toBeNull()
  })

  it('does not keep an answer too big, nor one fetched before the route was turned off and on', () => {
    const cache = createFrontCache(() => 0)
    cache.set('GET /a', 60)
    cache.lookup({ method: 'GET', headers: {}, url: '/a' })!.keep!(200, {}, Buffer.alloc(MAX_BODY + 1))
    expect(cache.list()[0]!.entries).toBe(0)
    const late = cache.lookup({ method: 'GET', headers: {}, url: '/a' })!
    cache.set('GET /a', 60)
    late.keep!(200, {}, Buffer.from('old'))
    expect(cache.list()[0]!.entries).toBe(0)
    for (let i = 0; i <= MAX_ENTRIES; i++) cache.lookup({ method: 'GET', headers: {}, url: `/a?i=${i}` })!.keep!(200, {}, Buffer.from('x'))
    expect(cache.list()[0]!.entries).toBe(MAX_ENTRIES)
  })
})

describe('a front with a cached route', () => {
  let front: Front | undefined
  let server: Server | undefined
  afterEach(async () => {
    await front?.close()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  })

  it('answers from the cache without reaching the instance, and marks hit and miss', async () => {
    let reached = 0
    server = createServer((request, response) => {
      reached += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ path: request.url, n: reached }))
    })
    const port = await new Promise<number>((resolve) => server!.listen(0, '127.0.0.1', () => resolve((server!.address() as { port: number }).port)))
    front = await createFront({ port: 0, name: 'orders' })
    front.route([port])
    front.cache('GET /orders/:id', 60)
    const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${front!.port}${path}`, { headers })
    const first = await get('/orders/7')
    expect(first.headers.get('x-hive-cache')).toBe('miss')
    expect(await first.json()).toEqual({ path: '/orders/7', n: 1 })
    const second = await get('/orders/7')
    expect(second.headers.get('x-hive-cache')).toBe('hit')
    expect(await second.json()).toEqual({ path: '/orders/7', n: 1 })
    // with a token the answer may be that caller's own: it always goes to the cell
    expect(await (await get('/orders/7', { authorization: 'Bearer t' })).json()).toEqual({ path: '/orders/7', n: 2 })
    // another route is not cached at all
    const other = await get('/orders?customerId=1')
    expect(other.headers.get('x-hive-cache')).toBeNull()
    expect(reached).toBe(3)
    front.cache('GET /orders/:id', 0)
    expect((await get('/orders/7')).headers.get('x-hive-cache')).toBeNull()
    expect(reached).toBe(4)
  })
})
