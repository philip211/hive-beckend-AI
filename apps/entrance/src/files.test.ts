import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createLiveHub } from '@hive/data'
import { createApi, type ApiConfig } from './api.ts'
import type { Store } from './auth.ts'
import type { S3 } from './s3.ts'
import { loadSigningKey, signToken } from './tokens.ts'

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]), Buffer.alloc(100, 7)])
const ALICE = '11111111-1111-4111-8111-111111111111'
const BOB = '22222222-2222-4222-8222-222222222222'

const config = {
  hive: { name: 'test' },
  apps: {
    shop: {
      origins: ['https://shop.example.com'],
      quotas: { rpsUser: 1000, rpsApp: 1000 },
      files: {
        buckets: {
          photos: { maxMb: 1, types: ['image/png', 'image/jpeg'], read: 'public', write: 'owner' },
          receipts: { maxMb: 1, types: ['application/pdf', 'image/*'], read: 'owner', write: 'owner' },
        },
      },
    },
    other: { origins: [], quotas: { rpsUser: 1000, rpsApp: 1000 } },
  },
} as unknown as ApiConfig

type FileRow = { id: string; bucket: string; owner: string | null; name: string; type: string; size: number; created_at: Date }

/** data.hive_files in a Map: the three statements the file routes send. */
const fakeStore = () => {
  const rows = new Map<string, FileRow>()
  const store: Store = {
    query: async (text: string, values: unknown[] = []) => {
      if (text.startsWith('SELECT')) {
        const row = rows.get(values[0] as string)
        return { rows: row && row.bucket === values[1] ? [row] : [], rowCount: row ? 1 : 0 } as never
      }
      if (text.startsWith('INSERT')) {
        const [id, bucket, owner, name, type, size] = values as [string, string, string | null, string, string, number]
        const row = { id, bucket, owner, name, type, size, created_at: new Date('2026-12-09T10:00:00Z') }
        rows.set(id, row)
        return { rows: [row], rowCount: 1 } as never
      }
      if (text.startsWith('DELETE')) return { rows: [], rowCount: rows.delete(values[0] as string) ? 1 : 0 } as never
      throw new Error(`unexpected statement: ${text}`)
    },
  }
  return { store, rows }
}

const fakeS3 = () => {
  const objects = new Map<string, { body: Buffer; type: string }>()
  const s3: S3 = {
    put: async (key, body, _size, type) => {
      const chunks: Buffer[] = []
      for await (const chunk of body) chunks.push(chunk as Buffer)
      objects.set(key, { body: Buffer.concat(chunks), type })
    },
    get: async (key) => {
      const found = objects.get(key)
      return found ? (Readable.from([found.body]) as unknown as IncomingMessage) : null
    },
    remove: async (key) => void objects.delete(key),
  }
  return { s3, objects }
}

const key = loadSigningKey()
const tokenFor = (user: string | null, app = 'shop', scope = 'user files@1.0.0') =>
  signToken(key, { iss: 'hive:test', aud: app, sub: `session-${user ?? 'anon'}`, ...(user ? { uid: user } : {}), scope }, 300)

describe('file routes', () => {
  const { store, rows } = fakeStore()
  const { s3, objects } = fakeS3()
  let server: Server
  let url = ''

  beforeAll(async () => {
    const api = createApi({ config: () => config, key, store: () => store, live: createLiveHub(), auth: () => ({ accessTtlS: 900, refreshTtlS: 3600, rotateRefresh: true }), files: s3 })
    server = createServer((request, response) => {
      if (!api.handle(request, response, (request.url ?? '/').split('?')[0]!, () => true)) {
        response.writeHead(404)
        response.end()
      }
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())))

  const upload = (bucket: string, body: Buffer, type: string, token: string | null, name = 'фото кота.png') =>
    fetch(`${url}/v1/files/shop/${bucket}`, {
      method: 'POST',
      headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body,
    })

  it('stores an upload, records it, and serves a public file without a token', async () => {
    const response = await upload('photos', PNG, 'image/png', tokenFor(ALICE))
    expect(response.status).toBe(201)
    const record = (await response.json()) as { id: string; url: string; name: string; size: number; type: string }
    expect(record).toMatchObject({ bucket: 'photos', name: 'фото кота.png', type: 'image/png', size: PNG.length, createdAt: '2026-12-09T10:00:00.000Z' })
    expect(record.url).toBe(`/v1/files/shop/photos/${record.id}`)
    expect(rows.get(record.id)?.owner).toBe(ALICE)
    expect(objects.get(`shop/photos/${record.id}`)?.body.equals(PNG)).toBe(true)

    const read = await fetch(`${url}${record.url}`)
    expect(read.status).toBe(200)
    expect(Buffer.from(await read.arrayBuffer()).equals(PNG)).toBe(true)
    expect(read.headers.get('content-type')).toBe('image/png')
    expect(read.headers.get('x-content-type-options')).toBe('nosniff')
    expect(read.headers.get('content-disposition')).toBe(`inline; filename*=UTF-8''${encodeURIComponent('фото кота.png')}`)
    expect(read.headers.get('cache-control')).toContain('immutable')
  })

  it('refuses what the bucket does not take, before anything is stored', async () => {
    const before = objects.size
    const html = Buffer.from('<html><script>alert(1)</script></html>')
    const disguised = await upload('photos', html, 'image/png', tokenFor(ALICE))
    expect(disguised.status).toBe(400)
    expect(((await disguised.json()) as { message: string }).message).toContain('не похоже на image/png')
    expect((await upload('photos', PNG, 'image/gif', tokenFor(ALICE))).status).toBe(400)
    expect((await upload('photos', Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]), 'image/png', tokenFor(ALICE))).status).toBe(400)
    expect((await upload('photos', PNG, 'image/png', tokenFor(null, 'shop', 'anon files@1.0.0'))).status).toBe(401)
    expect((await upload('photos', PNG, 'image/png', null)).status).toBe(401)
    expect((await upload('photos', PNG, 'image/png', tokenFor(ALICE, 'shop', 'user data@1.0.0'))).status).toBe(403)
    expect((await upload('photos', PNG, 'image/png', tokenFor(ALICE, 'other'))).status).toBe(403)
    expect((await upload('missing', PNG, 'image/png', tokenFor(ALICE))).status).toBe(404)
    expect(objects.size).toBe(before)
  })

  it('keeps an owner bucket to its owner: others see nothing and remove nothing', async () => {
    const response = await upload('receipts', PNG, 'image/png', tokenFor(ALICE), 'чек.png')
    const record = (await response.json()) as { id: string; url: string }

    expect((await fetch(`${url}${record.url}`)).status).toBe(401)
    expect((await fetch(`${url}${record.url}`, { headers: { authorization: `Bearer ${tokenFor(BOB)}` } })).status).toBe(404)
    const own = await fetch(`${url}${record.url}?token=${tokenFor(ALICE)}`)
    expect(own.status).toBe(200)
    expect(own.headers.get('cache-control')).toBe('private, no-store')
    await own.arrayBuffer()

    const removeAs = (user: string) => fetch(`${url}${record.url}`, { method: 'DELETE', headers: { authorization: `Bearer ${tokenFor(user)}` } })
    expect((await removeAs(BOB)).status).toBe(403)
    expect((await removeAs(ALICE)).status).toBe(200)
    expect(objects.has(`shop/receipts/${record.id}`)).toBe(false)
    expect(rows.has(record.id)).toBe(false)
    expect((await fetch(`${url}${record.url}?token=${tokenFor(ALICE)}`)).status).toBe(404)
  })

  it('answers a preflight with the file methods and headers', async () => {
    const response = await fetch(`${url}/v1/files/shop/photos`, { method: 'OPTIONS', headers: { origin: 'https://shop.example.com' } })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-methods')).toBe('POST, GET, DELETE')
    expect(response.headers.get('access-control-allow-headers')).toContain('x-file-name')
  })
})

describe('storageGb', () => {
  it('refuses uploads once the app holds its quota, and measures again only after a while', async () => {
    const full = { ...config, apps: { shop: { ...config.apps.shop!, quotas: { rpsUser: 1000, rpsApp: 1000, storageGb: 1 } } } } as unknown as ApiConfig
    const { s3, objects } = fakeS3()
    let measured = 0
    let databaseBytes = 2 * 1024 ** 3
    const store: Store = {
      query: async (text: string, values: unknown[] = []) => {
        if (text.includes('pg_database_size')) {
          measured += 1
          return { rows: [{ bytes: String(databaseBytes) }], rowCount: 1 } as never
        }
        if (text.includes('sum(size)')) return { rows: [{ bytes: '0' }], rowCount: 1 } as never
        if (text.startsWith('INSERT')) return fakeStore().store.query(text, values)
        throw new Error(`unexpected statement: ${text}`)
      },
    }
    let clock = 1_000_000
    const lines: string[] = []
    const api = createApi({ config: () => full, key, store: () => store, live: createLiveHub(), auth: () => ({ accessTtlS: 900, refreshTtlS: 3600, rotateRefresh: true }), files: s3, now: () => clock, log: (line) => lines.push(line) })
    const server = createServer((request, response) => void api.handle(request, response, (request.url ?? '/').split('?')[0]!, () => true))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const token = signToken(key, { iss: 'hive:test', aud: 'shop', sub: 'session-a', uid: ALICE, scope: 'user files@1.0.0' }, 300, clock)
    const send = () => fetch(`${base}/v1/files/shop/photos`, { method: 'POST', headers: { 'content-type': 'image/png', 'x-file-name': 'a.png', authorization: `Bearer ${token}` }, body: PNG })
    try {
      const refused = await send()
      expect(refused.status).toBe(507)
      expect(((await refused.json()) as { error: string }).error).toBe('quota_exceeded')
      expect(objects.size).toBe(0)
      expect(lines.join('\n')).toMatch(/reached its quota/)

      databaseBytes = 1024 ** 2
      expect((await send()).status).toBe(507) // the measurement is still trusted
      expect(measured).toBe(1)
      clock += 61_000
      const after = await send()
      expect(after.status).toBe(201)
      expect(lines.join('\n')).toMatch(/under its quota again/)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
