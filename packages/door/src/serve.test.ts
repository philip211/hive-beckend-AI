import { createServer, type Server } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { createAdmission } from './admission.ts'
import { serveDoor as createFront, type ServedDoor as Front } from './serve.ts'

describe('the front of a cell', () => {
  const servers: Server[] = []
  let front: Front | null = null
  afterEach(async () => {
    await front?.close()
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
  })

  const upstream = (name: string) =>
    new Promise<number>((resolve) => {
      const server = createServer((request, response) => {
        let body = ''
        request.on('data', (chunk) => (body += chunk))
        request.on('end', () => {
          response.writeHead(201, { 'content-type': 'application/json', 'x-instance': name })
          response.end(JSON.stringify({ name, method: request.method, path: request.url, body }))
        })
      })
      servers.push(server)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
    })

  it('hands requests to the ready instances in turn, body and status intact', async () => {
    const [a, b] = [await upstream('a'), await upstream('b')]
    front = await createFront({ port: 0, name: 'orders' })
    front.route([a, b])
    const call = () => fetch(`http://127.0.0.1:${front!.port}/orders?x=1`, { method: 'POST', body: '{"n":1}' })
    const answers = await Promise.all([call(), call(), call(), call()])
    expect(answers.map((answer) => answer.status)).toEqual([201, 201, 201, 201])
    const bodies = await Promise.all(answers.map((answer) => answer.json() as Promise<{ name: string; path: string; body: string }>))
    expect(bodies.map((body) => body.name).sort()).toEqual(['a', 'a', 'b', 'b'])
    expect(bodies[0]).toMatchObject({ path: '/orders?x=1', body: '{"n":1}' })
  })

  it('gives a canary its share of the requests', async () => {
    const [a, c] = [await upstream('a'), await upstream('canary')]
    front = await createFront({ port: 0, name: 'orders' })
    front.route([a], { port: c, share: 0.2 })
    const names: string[] = []
    for (let k = 0; k < 10; k += 1) names.push(((await (await fetch(`http://127.0.0.1:${front.port}/x`)).json()) as { name: string }).name)
    expect(names.filter((name) => name === 'canary')).toHaveLength(2)
  })

  it('refuses at once with 503 past the cell’s admission, and lets health checks through', async () => {
    const held: (() => void)[] = []
    const slow = await new Promise<number>((resolve) => {
      const server = createServer((request, response) => {
        const answer = () => response.writeHead(200, { 'content-type': 'text/plain' }).end(request.url)
        if (request.url?.startsWith('/health/')) answer()
        else held.push(answer)
      })
      servers.push(server)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
    })
    front = await createFront({ port: 0, name: 'orders', admission: createAdmission({ sloMs: 150, initial: 2 }) })
    front.route([slow])
    const first = [fetch(`http://127.0.0.1:${front.port}/orders/1`), fetch(`http://127.0.0.1:${front.port}/orders/2`)]
    while (held.length < 2) await new Promise((resolve) => setTimeout(resolve, 5))
    const third = await fetch(`http://127.0.0.1:${front.port}/orders/3`)
    expect(third.status).toBe(503)
    expect(third.headers.get('retry-after')).toBe('1')
    expect(third.headers.get('x-hive-shed')).toBe('overload')
    expect((await fetch(`http://127.0.0.1:${front.port}/health/ready`)).status).toBe(200)
    held.splice(0).forEach((answer) => answer())
    expect((await Promise.all(first)).map((answer) => answer.status)).toEqual([200, 200])
    // the places are free again
    const fourth = fetch(`http://127.0.0.1:${front.port}/orders/4`)
    while (held.length < 1) await new Promise((resolve) => setTimeout(resolve, 5))
    held.splice(0).forEach((answer) => answer())
    expect((await fourth).status).toBe(200)
  })

  it('caches pressed routes, and lets a plan’s cache of the same route win over the pressure', async () => {
    let calls = 0
    const counting = await new Promise<number>((resolve) => {
      const server = createServer((request, response) => {
        calls += 1
        response.writeHead(200, { 'content-type': 'text/plain' }).end(`${request.url} #${calls}`)
      })
      servers.push(server)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
    })
    front = await createFront({ port: 0, name: 'orders' })
    front.route([counting])
    const get = async () => (await fetch(`http://127.0.0.1:${front!.port}/orders/7`)).text()
    front.pressure([{ route: 'GET /orders/:id', ttlSeconds: 30 }])
    expect([await get(), await get()]).toEqual(['/orders/7 #1', '/orders/7 #1'])
    front.pressure([])
    expect(await get()).toBe('/orders/7 #2')
    // a plan's cache stays when the pressure ends, and the plan's own off still turns it off
    front.cache('GET /orders/:id', 600)
    front.pressure([{ route: 'GET /orders/:id', ttlSeconds: 30 }])
    front.pressure([])
    expect([await get(), await get()]).toEqual(['/orders/7 #3', '/orders/7 #3'])
    expect(front.cached()).toMatchObject([{ route: 'GET /orders/:id', ttlSeconds: 600 }])
    front.cache('GET /orders/:id', 0)
    expect(front.cached()).toEqual([])
  })

  it('answers 503 with no instance, and 502 when the instance is gone', async () => {
    front = await createFront({ port: 0, name: 'orders' })
    const none = await fetch(`http://127.0.0.1:${front.port}/orders`)
    expect(none.status).toBe(503)
    expect(await none.json()).toEqual({ error: 'orders: no instance is ready' })
    front.route([1])
    expect((await fetch(`http://127.0.0.1:${front.port}/orders`)).status).toBe(502)
  })
})

describe('the quota at a door', () => {
  it('answers 429 with Retry-After over the quota, and still serves health', async () => {
    const instance = createServer((_, response) => response.end('ok'))
    await new Promise<void>((resolve) => instance.listen(0, '127.0.0.1', resolve))
    const address = instance.address()
    const instancePort = typeof address === 'object' && address ? address.port : 0
    let refused = 0
    const front = await createFront({ port: 0, name: 'orders', admit: () => false, onRefused: () => (refused += 1) })
    front.route([instancePort])
    try {
      const over = await fetch(`http://127.0.0.1:${front.port}/orders`, { method: 'POST', body: '{}' })
      expect(over.status).toBe(429)
      expect(over.headers.get('retry-after')).toBe('1')
      expect(refused).toBe(1)
      const health = await fetch(`http://127.0.0.1:${front.port}/health/ready`)
      expect(health.status).toBe(200)
    } finally {
      await front.close()
      instance.close()
    }
  })
})
