import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { RoutingPublished, RulesPublished, type CellRouting, type HiveConfig } from '@hive/contracts'
import { verifyMarker } from '@hive/cell-kit'
import type { NatsConnection } from '@nats-io/transport-node'
import { createCellPath, type CellPath } from './cells.ts'

/** A bus that delivers what the test publishes to whoever subscribed. */
const fakeBus = () => {
  const listeners: { subject: string; callback: (error: Error | null, message: { json: () => unknown }) => void }[] = []
  const nc = {
    isClosed: () => false,
    publish: () => undefined,
    subscribe: (subject: string, { callback }: { callback: (typeof listeners)[number]['callback'] }) => {
      listeners.push({ subject, callback })
      return { unsubscribe: () => undefined }
    },
  } as unknown as NatsConnection
  const send = (subject: string, event: unknown) => {
    for (const listener of listeners) if (subject.startsWith(listener.subject.replace('>', ''))) listener.callback(null, { json: () => event })
  }
  return { nc, send }
}

const servers: Server[] = []
const paths: CellPath[] = []
afterEach(async () => {
  paths.splice(0).forEach((path) => path.close())
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))))
})
const listen = async (server: Server) => {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}
const get = (port: number, path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; body: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers }, (answer) => {
      const chunks: Buffer[] = []
      answer.on('data', (chunk: Buffer) => chunks.push(chunk))
      answer.on('end', () => resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks).toString() }))
    })
      .on('error', reject)
      .end()
  })

const config = { apps: { letok: { quotas: { rpsApp: 1_000 } } } } as unknown as Pick<HiveConfig, 'apps'>
const routing = (instances: number[]): CellRouting => ({ app: 'letok', cell: 'orders', cellId: 'letok.orders.v1', sloMs: 150, host: '127.0.0.1', instances, cache: [], ts: new Date().toISOString() })

const setup = async () => {
  const seen: { url: string; headers: IncomingHttpHeaders }[] = []
  const instance = await listen(
    createServer((incoming, response) => {
      seen.push({ url: incoming.url ?? '', headers: incoming.headers })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ url: incoming.url }))
    }),
  )
  const bus = fakeBus()
  const cells = createCellPath({ connection: () => bus.nc, config: () => config, secret: 's', log: () => undefined })
  paths.push(cells)
  const entrance = await listen(
    createServer((incoming, response) => {
      if (!cells.handle(incoming, response, (incoming.url ?? '/').split('?')[0]!)) {
        response.writeHead(404)
        response.end()
      }
    }),
  )
  return { seen, instance, bus, cells, entrance }
}

describe('the direct path to a cell', () => {
  it('waits for the orchestrator’s routing, then serves the cell’s own path, marked with the door’s pollen', async () => {
    const { seen, instance, bus, entrance } = await setup()
    expect((await get(entrance, '/v1/cells/letok/orders/orders/1f2e3d4c')).status).toBe(503)
    expect((await get(entrance, '/v1/cells/nobody/orders/x')).status).toBe(404)
    bus.send('hive.sys.routing.letok.orders', RoutingPublished.create(routing([instance]), { source: 'cell://_system/orchestrator/main' }))
    const answer = await get(entrance, '/v1/cells/letok/orders/orders/1f2e3d4c?x=1', { 'x-hive-key': 'cust-3' })
    expect(answer.status).toBe(200)
    expect(seen[0]!.url).toBe('/orders/1f2e3d4c?x=1')
    expect(verifyMarker('s', seen[0]!.headers['x-hive-pollen'])).toMatchObject({ app: 'letok', cell: 'orders', route: 'GET /orders/:id', key: 'cust-3' })
    expect((await get(entrance, '/v1/data/x')).status).toBe(404)
  })

  it('applies the guard’s rules to the key they name', async () => {
    const { instance, bus, entrance } = await setup()
    bus.send('hive.sys.routing.letok.orders', RoutingPublished.create(routing([instance]), { source: 'cell://_system/orchestrator/main' }))
    const rule = { id: 'block-letok-1', app: 'letok', key: 'thief', action: 'block' as const, until: new Date(Date.now() + 60_000).toISOString(), reason: 'перебор номеров', by: 'guard' as const }
    bus.send('hive.sys.rules.letok', RulesPublished.create({ app: 'letok', rules: [rule], ts: new Date().toISOString() }, { source: 'cell://_system/guard/main' }))
    expect((await get(entrance, '/v1/cells/letok/orders/orders/1f2e3d4c', { 'x-hive-key': 'thief' })).status).toBe(403)
    expect((await get(entrance, '/v1/cells/letok/orders/orders/1f2e3d4c', { 'x-hive-key': 'cust-1' })).status).toBe(200)
  })

  it('knows the addresses the guard blocked, for the entrance to drop at the connection, but never loopback', async () => {
    const { bus, cells } = await setup()
    const until = new Date(Date.now() + 60_000).toISOString()
    const block = (key: string) => ({ id: `block-${key.replace(/[^a-z0-9]/g, '-')}`, app: 'letok', key, action: 'block' as const, until, reason: 'перебор номеров', by: 'guard' as const })
    expect(cells.blocked('203.0.113.7')).toBe(false)
    bus.send('hive.sys.rules.letok', RulesPublished.create({ app: 'letok', rules: [block('ip:203.0.113.7'), block('ip:127.0.0.1'), block('thief')], ts: new Date().toISOString() }, { source: 'cell://_system/guard/main' }))
    expect(cells.blocked('203.0.113.7')).toBe(true)
    expect(cells.blocked('127.0.0.1')).toBe(false)
    expect(cells.blocked(undefined)).toBe(false)
    bus.send('hive.sys.rules.letok', RulesPublished.create({ app: 'letok', rules: [], ts: new Date().toISOString() }, { source: 'cell://_system/guard/main' }))
    expect(cells.blocked('203.0.113.7')).toBe(false)
  })

  it('keeps serving the instances it knows when the orchestrator goes quiet', async () => {
    const { instance, bus, cells, entrance } = await setup()
    bus.send('hive.sys.routing.letok.orders', RoutingPublished.create(routing([instance]), { source: 'cell://_system/orchestrator/main' }))
    expect(cells.health()['letok.orders']).toMatchObject({ instances: 1 })
    expect((await get(entrance, '/v1/cells/letok/orders/orders')).status).toBe(200)
  })
})
