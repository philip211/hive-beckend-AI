import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { PROTOCOL_VERSION } from '@hive/contracts'
import type { HiveMessage } from '@hive/contracts'
import { changesHours, createHiveServer, parseCommand, STREAM_PATH, type HiveServer } from './hiveServer.ts'

let server: HiveServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

/** Collects frames until `count` have arrived. */
const receive = (url: string, count: number, headers: Record<string, string> = {}) =>
  new Promise<HiveMessage[]>((resolve, reject) => {
    const socket = new WebSocket(url, { headers })
    const frames: HiveMessage[] = []
    socket.on('message', (data) => {
      frames.push(JSON.parse(String(data)) as HiveMessage)
      if (frames.length >= count) {
        socket.close()
        resolve(frames)
      }
    })
    socket.on('error', reject)
    socket.on('unexpected-response', (_, response) => reject(new Error(`HTTP ${response.statusCode}`)))
  })

type Scenario = Extract<HiveMessage, { type: 'scenario' }>['scenario']

/** Opens a dashboard connection and waits for scenario reports that match. */
const dashboard = (url: string) =>
  new Promise<{ send: (value: unknown) => void; scenario: (match: (scenario: Scenario) => boolean) => Promise<Scenario>; close: () => void }>(
    (resolve, reject) => {
      const socket = new WebSocket(url)
      const waiting: { match: (scenario: Scenario) => boolean; done: (scenario: Scenario) => void }[] = []
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data)) as HiveMessage
        if (frame.type !== 'scenario') return
        for (const waiter of [...waiting]) {
          if (!waiter.match(frame.scenario)) continue
          waiting.splice(waiting.indexOf(waiter), 1)
          waiter.done(frame.scenario)
        }
      })
      socket.on('error', reject)
      socket.on('open', () =>
        resolve({
          send: (value) => socket.send(JSON.stringify(value)),
          scenario: (match) => new Promise((done) => waiting.push({ match, done })),
          close: () => socket.close(),
        }),
      )
    },
  )

describe('hive.stream server', () => {
  it('says its protocol version and sends nothing that breaks the schema registry', async () => {
    server = await createHiveServer({ port: 0, cells: 120 })
    const frames = await receive(`ws://127.0.0.1:${server.port}${STREAM_PATH}`, 6)
    const [first] = frames
    expect(first.type === 'snapshot' && first.protocol).toBe(PROTOCOL_VERSION)
    expect(server.rejected()).toBe(0)
  })

  it('greets every dashboard with a snapshot, then streams changes', async () => {
    server = await createHiveServer({ port: 0, cells: 120 })
    const frames = await receive(`ws://127.0.0.1:${server.port}${STREAM_PATH}`, 3)
    expect(frames[0].type).toBe('snapshot')
    if (frames[0].type === 'snapshot') expect(frames[0].cells).toHaveLength(120)
    expect(frames.slice(1).every((frame) => frame.type !== 'snapshot')).toBe(true)
  })

  it('shares one hive between dashboards', async () => {
    server = await createHiveServer({ port: 0, cells: 60 })
    const url = `ws://127.0.0.1:${server.port}${STREAM_PATH}`
    const [a, b] = await Promise.all([receive(url, 1), receive(url, 1)])
    if (a[0].type !== 'snapshot' || b[0].type !== 'snapshot') throw new Error('expected snapshots')
    expect(a[0].cells.map((cell) => cell.app)).toEqual(b[0].cells.map((cell) => cell.app))
  })

  it('reports health over plain HTTP', async () => {
    server = await createHiveServer({ port: 0, cells: 30 })
    const health = await fetch(`http://127.0.0.1:${server.port}/health`).then((response) => response.json())
    expect(health).toMatchObject({ ok: true, cells: 30 })
  })

  it('turns away origins that are not allowed', async () => {
    server = await createHiveServer({ port: 0, cells: 30, allowedOrigins: ['http://localhost:5188'] })
    const url = `ws://127.0.0.1:${server.port}${STREAM_PATH}`
    await expect(receive(url, 1, { origin: 'http://evil.example' })).rejects.toThrow('HTTP 401')
    const frames = await receive(url, 1, { origin: 'http://localhost:5188' })
    expect(frames[0].type).toBe('snapshot')
  })

  it('lets a dashboard on loopback jump the shared scenario', async () => {
    server = await createHiveServer({ port: 0, cells: 60 })
    const url = `ws://127.0.0.1:${server.port}${STREAM_PATH}`
    const [pilot, watcher] = await Promise.all([dashboard(url), dashboard(url)])
    const first = await pilot.scenario(() => true)
    expect(first.controllable).toBe(true)

    const seen = watcher.scenario((scenario) => scenario.second > 80)
    pilot.send({ type: 'jump', at: 86 })
    expect((await seen).second).toBeGreaterThan(85)
    pilot.close()
    watcher.close()
  })

  it('ignores jumps when control is off', async () => {
    server = await createHiveServer({ port: 0, cells: 60, control: false })
    const client = await dashboard(`ws://127.0.0.1:${server.port}${STREAM_PATH}`)
    expect((await client.scenario(() => true)).controllable).toBe(false)
    client.send({ type: 'jump', at: 86 })
    const next = await client.scenario((scenario) => scenario.second > 0.5)
    expect(next.second).toBeLessThan(10)
    client.close()
  })
})

describe('the feed of a watched cell', () => {
  it('sends the backlog and then new lines of the one cell a dashboard watches, as demo lines', async () => {
    server = await createHiveServer({ port: 0, cells: 60, control: false })
    const url = `ws://127.0.0.1:${server.port}${STREAM_PATH}`
    const feeds = await new Promise<Extract<HiveMessage, { type: 'cell-feed' }>[]>((resolve, reject) => {
      const socket = new WebSocket(url)
      const got: Extract<HiveMessage, { type: 'cell-feed' }>[] = []
      socket.on('message', (data) => {
        const frame = JSON.parse(String(data)) as HiveMessage
        if (frame.type === 'snapshot') socket.send(JSON.stringify({ type: 'watch', cellId: frame.cells[0].id }))
        if (frame.type !== 'cell-feed') return
        got.push(frame)
        socket.close()
        resolve(got)
      })
      socket.on('error', reject)
    })
    const [feed] = feeds
    expect(feed.events.length).toBeGreaterThan(0)
    expect(feed.events[0]).toMatchObject({ kind: 'vitals', origin: 'simulation' })
    expect(feed.events[0].summary).toMatch(/^нагрузка \d+%/)
    expect(server.rejected()).toBe(0)
  })
})

describe('«Что изменилось»', () => {
  it('serves the report for the period asked, to an allowed origin only', async () => {
    server = await createHiveServer({ port: 0, cells: 60, allowedOrigins: ['http://localhost:5188'] })
    const base = `http://127.0.0.1:${server.port}`
    const allowed = await fetch(`${base}/changes?hours=1`, { headers: { origin: 'http://localhost:5188' } })
    expect(allowed.status).toBe(200)
    expect(allowed.headers.get('access-control-allow-origin')).toBe('http://localhost:5188')
    const report = (await allowed.json()) as { windowMs: number; items: unknown[]; baseline: unknown }
    expect(report).toMatchObject({ windowMs: 3_600_000, baseline: null })
    const other = await fetch(`${base}/changes`, { headers: { origin: 'https://evil.example' } })
    expect(other.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('reads the period within 1 to 24 hours', () => {
    expect(changesHours('/changes')).toBe(6)
    expect(changesHours('/changes?hours=1')).toBe(1)
    expect(changesHours('/changes?hours=999')).toBe(24)
    expect(changesHours('/changes?hours=0')).toBe(1)
    expect(changesHours('/changes?hours=abc')).toBe(6)
  })
})

describe('parseCommand', () => {
  it('reads a watch of one cell or of none', () => {
    expect(parseCommand(JSON.stringify({ type: 'watch', cellId: 'cell-1' }))).toEqual({ type: 'watch', cellId: 'cell-1' })
    expect(parseCommand(JSON.stringify({ type: 'watch', cellId: null }))).toEqual({ type: 'watch', cellId: null })
    expect(parseCommand(JSON.stringify({ type: 'watch', cellId: '' }))).toBeNull()
    expect(parseCommand(JSON.stringify({ type: 'watch', cellId: 'x'.repeat(201) }))).toBeNull()
    expect(parseCommand(JSON.stringify({ type: 'watch' }))).toBeNull()
  })

  it('accepts only a well-formed jump', () => {
    expect(parseCommand(JSON.stringify({ type: 'jump', at: 42 }))).toEqual({ type: 'jump', at: 42 })
    expect(parseCommand(JSON.stringify({ type: 'jump', at: '42' }))).toBeNull()
    expect(parseCommand(JSON.stringify({ type: 'reset' }))).toBeNull()
    expect(parseCommand('{"type":"jump","at":1e999}')).toBeNull()
    expect(parseCommand('nope')).toBeNull()
  })

  it('accepts only a well-formed backup request', () => {
    expect(parseCommand(JSON.stringify({ type: 'backup', action: 'drill' }))).toEqual({ type: 'backup', action: 'drill' })
    expect(parseCommand(JSON.stringify({ type: 'backup', action: 'copy', target: 1_765_000_000_000 }))).toEqual({ type: 'backup', action: 'copy', target: 1_765_000_000_000 })
    expect(parseCommand(JSON.stringify({ type: 'backup', action: 'replace' }))).toBeNull()
    expect(parseCommand(JSON.stringify({ type: 'backup', action: 'copy', target: 'yesterday' }))).toBeNull()
    expect(parseCommand(JSON.stringify({ type: 'backup', action: 'copy', target: -1 }))).toBeNull()
  })

  it('accepts only a well-formed decision', () => {
    const decide = { type: 'decide', subject: 'storage', id: 'change-1', decision: 'approve' }
    expect(parseCommand(JSON.stringify(decide))).toEqual(decide)
    expect(parseCommand(JSON.stringify({ ...decide, subject: 'plan', decision: 'reject' }))).toEqual({ ...decide, subject: 'plan', decision: 'reject' })
    expect(parseCommand(JSON.stringify({ ...decide, subject: 'cells' }))).toBeNull()
    expect(parseCommand(JSON.stringify({ ...decide, decision: 'maybe' }))).toBeNull()
    expect(parseCommand(JSON.stringify({ ...decide, id: '' }))).toBeNull()
    // A fresh command is built from the known fields: anything else never reaches the source.
    expect(parseCommand(JSON.stringify({ ...decide, extra: true }))).toEqual(decide)
  })

  it('survives a frame over the limit: only that connection closes', async () => {
    server = await createHiveServer({ port: 0, cells: 30 })
    const url = `ws://127.0.0.1:${server.port}${STREAM_PATH}`
    const code = await new Promise<number>((resolve) => {
      const socket = new WebSocket(url)
      socket.on('open', () => socket.send('x'.repeat(64 * 1024)))
      socket.on('close', (closeCode) => resolve(closeCode))
    })
    expect(code).toBe(1009)
    const frames = await receive(url, 1)
    expect(frames[0].type).toBe('snapshot')
  })

  it('turns away connections past the hive capacity and past the share of one address', async () => {
    server = await createHiveServer({ port: 0, cells: 30, maxClients: 2, maxPerIp: 10 })
    const url = `ws://127.0.0.1:${server.port}${STREAM_PATH}`
    const first = await dashboard(url)
    const second = await dashboard(url)
    await expect(receive(url, 1)).rejects.toThrow('HTTP 503')
    first.close()
    second.close()
    await server.close()

    server = await createHiveServer({ port: 0, cells: 30, maxClients: 10, maxPerIp: 1 })
    const only = await dashboard(`ws://127.0.0.1:${server.port}${STREAM_PATH}`)
    await expect(receive(`ws://127.0.0.1:${server.port}${STREAM_PATH}`, 1)).rejects.toThrow('HTTP 429')
    only.close()
  })

  it('closes a connection that floods it with messages', async () => {
    server = await createHiveServer({ port: 0, cells: 30, messagesPerSecond: 5 })
    const code = await new Promise<number>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${server?.port}${STREAM_PATH}`)
      socket.on('open', () => {
        for (let i = 0; i < 50; i += 1) socket.send('{}')
      })
      socket.on('close', (closeCode) => resolve(closeCode))
    })
    expect(code).toBe(1008)
  })
})
