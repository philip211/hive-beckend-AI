import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyMarker } from '@hive/cell-kit'
import { createDoor } from './door.ts'
import { createRuleTable } from './rules.ts'

const servers: Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})

const listen = async (server: Server) => {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}

/** An instance that answers 404 for ids starting with `0` and tells what headers reached it. */
const instance = async (seen: IncomingHttpHeaders[]) =>
  listen(
    createServer((incoming, response) => {
      seen.push(incoming.headers)
      response.writeHead(incoming.url?.includes('/orders/0') ? 404 : 200, { 'content-type': 'application/json' })
      response.end('{}')
    }),
  )

const get = (port: number, path: string, headers: Record<string, string> = {}) =>
  new Promise<number>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers }, (answer) => {
      answer.resume()
      answer.on('end', () => resolve(answer.statusCode ?? 0))
    })
      .on('error', reject)
      .end()
  })

describe('the door', () => {
  it('wipes a client’s marker and stamps its own, signed, with a traceparent', async () => {
    const seen: IncomingHttpHeaders[] = []
    const door = createDoor({ app: 'letok', cell: 'orders', name: 'orders', from: 'front', sloMs: 150, secret: 's' })
    door.route([await instance(seen)])
    const port = await listen(createServer((incoming, response) => door.pass(incoming, response)))
    await get(port, '/orders/1f2e3d4c', { 'x-hive-key': 'cust-7', 'x-hive-pollen': 'forged.marker' })
    const marker = verifyMarker('s', seen[0]!['x-hive-pollen'])
    expect(marker).toMatchObject({ app: 'letok', cell: 'orders', route: 'GET /orders/:id', key: 'cust-7' })
    expect(seen[0]!.traceparent).toMatch(new RegExp(`^00-${marker!.trace}-[0-9a-f]{16}-01$`))
  })

  it('never passes on the supervisor’s paths, however the caller spells them', async () => {
    const seen: IncomingHttpHeaders[] = []
    const door = createDoor({ app: 'letok', cell: 'orders', name: 'orders', from: 'entrance', sloMs: 150 })
    door.route([await instance(seen)])
    const port = await listen(createServer((incoming, response) => door.pass(incoming, response)))
    expect(await get(port, '/_hive/shutdown')).toBe(404)
    expect(await get(port, '/./_hive/supervise')).toBe(404)
    expect(await get(port, '/orders/_hive')).toBe(200)
    expect(seen).toHaveLength(1)
  })

  it('turns away the key a rule names, counts it as refused, and lets everyone else through', async () => {
    const seen: IncomingHttpHeaders[] = []
    const rules = createRuleTable()
    rules.set({
      app: 'letok',
      rules: [{ id: 'block-letok-1', app: 'letok', key: 'thief', action: 'block', until: new Date(Date.now() + 60_000).toISOString(), reason: 'перебор номеров', by: 'guard' }],
      ts: new Date().toISOString(),
    })
    const door = createDoor({ app: 'letok', cell: 'orders', name: 'orders', from: 'front', sloMs: 150, secret: 's', rules })
    door.route([await instance(seen)])
    const port = await listen(createServer((incoming, response) => door.pass(incoming, response)))
    expect(await get(port, '/orders/0aaa1111', { 'x-hive-key': 'thief' })).toBe(403)
    expect(await get(port, '/orders/0aaa1111', { 'x-hive-key': 'cust-1' })).toBe(404)
    expect(await get(port, '/orders/1aaa1111', { 'x-hive-key': 'cust-1' })).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const summary = door.takePollen()!
    expect(summary).toMatchObject({ app: 'letok', cell: 'orders', source: 'door', from: 'front' })
    expect(summary.lines.find((line) => line.key === 'thief')).toMatchObject({ requests: 1, refused: 1 })
    expect(summary.lines.find((line) => line.key === 'cust-1')).toMatchObject({ requests: 2, notFound: 1 })
    expect(seen).toHaveLength(2)
  })

  it('counts a caller with no key by its address, and counts nothing without the secret', async () => {
    const door = createDoor({ app: 'letok', cell: 'orders', name: 'orders', from: 'front', sloMs: 150, secret: 's' })
    door.route([await instance([])])
    const port = await listen(createServer((incoming, response) => door.pass(incoming, response)))
    await get(port, '/orders/1aaa1111')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(door.takePollen()!.lines[0]!.key).toBe('ip:127.0.0.1')

    const quiet = createDoor({ app: 'letok', cell: 'orders', name: 'orders', from: 'front', sloMs: 150 })
    quiet.route([await instance([])])
    const quietPort = await listen(createServer((incoming, response) => quiet.pass(incoming, response)))
    await get(quietPort, '/orders/1aaa1111')
    expect(quiet.takePollen()).toBeNull()
  })
})
