import { describe, expect, it } from 'vitest'
import { createHive, HiveError, type SessionStorage } from './index.ts'

const token = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300, ...claims })).toString('base64url')}.sig`
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const memory = (): SessionStorage => {
  const values = new Map<string, string>()
  return { get: (key) => values.get(key) ?? null, set: (key, value) => void values.set(key, value), remove: (key) => void values.delete(key) }
}

type Seen = { method: string; path: string; search: string; headers: Headers; body: unknown }

/** A hive that answers the handshake and hands every other request to `answer`. */
const fakeHive = (answer: (seen: Seen) => Response | Promise<Response>) => {
  const seen: Seen[] = []
  const fetch = (async (url: string, init?: RequestInit) => {
    const { pathname, search } = new URL(url)
    if (pathname === '/v1/hello') {
      return json(200, {
        sessionId: 's-1',
        anonToken: token({ sub: 's-1' }),
        granted: [{ capability: 'files', version: '1.0.0', limits: { rps: 10, payloadKb: 64 } }],
        denied: [],
        contract: { hash: 'a'.repeat(64), compatible: true, minSdk: '0.1.0' },
        threatLevel: 0,
      })
    }
    const entry = { method: init?.method ?? 'GET', path: pathname, search, headers: new Headers(init?.headers), body: init?.body }
    seen.push(entry)
    return answer(entry)
  }) as typeof globalThis.fetch
  return { fetch, seen }
}

const base = { url: 'https://hive.example.com', appId: 'shop', publishableKey: 'pk_test_shop_0123456789', random: () => 0.5, sleep: async () => {} }
const record = { id: '0b1c', bucket: 'photos', name: 'кот.png', type: 'image/png', size: 4, createdAt: '2026-12-09T10:00:00.000Z', url: '/v1/files/shop/photos/0b1c' }

describe('hive.files', () => {
  it('uploads the blob as it is, with its type and name, and gives an absolute url', async () => {
    const hive = fakeHive(() => json(201, record))
    const client = createHive<Record<string, never>, 'photos'>({ ...base, fetch: hive.fetch, storage: memory() })
    const file = new File([Uint8Array.from([1, 2, 3, 4])], 'кот.png', { type: 'image/png' })
    const stored = await client.files.upload('photos', file)
    expect(stored.url).toBe('https://hive.example.com/v1/files/shop/photos/0b1c')
    const sent = hive.seen[0]!
    expect(sent).toMatchObject({ method: 'POST', path: '/v1/files/shop/photos' })
    expect(sent.headers.get('content-type')).toBe('image/png')
    expect(decodeURIComponent(sent.headers.get('x-file-name')!)).toBe('кот.png')
    expect(sent.headers.get('authorization')).toMatch(/^Bearer e30\./)
    expect(sent.body).toBe(file)
  })

  it('asks for a type when the blob has none, and passes the hive refusal on', async () => {
    const hive = fakeHive(() => json(400, { error: 'bad_request', message: 'тип image/gif не принимается: image/png' }))
    const client = createHive({ ...base, fetch: hive.fetch, storage: memory() })
    await expect(client.files.upload('photos', new Blob([Uint8Array.from([1])]))).rejects.toMatchObject({ code: 'bad_request' })
    expect(hive.seen).toHaveLength(0)
    const refused = await client.files.upload('photos', new Blob([Uint8Array.from([1])]), { type: 'image/gif', name: 'a.gif' }).catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(HiveError)
    expect((refused as HiveError).message).toContain('image/gif')
  })

  it('downloads the bytes, signs a url with the token, and removes', async () => {
    const hive = fakeHive((seen) => (seen.method === 'GET' ? new Response(Uint8Array.from([9, 8, 7]), { status: 200, headers: { 'content-type': 'image/png' } }) : json(200, { ok: true })))
    const client = createHive({ ...base, fetch: hive.fetch, storage: memory() })
    const blob = await client.files.download(record)
    expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([9, 8, 7])
    expect(hive.seen[0]).toMatchObject({ method: 'GET', path: '/v1/files/shop/photos/0b1c' })

    const signed = new URL(await client.files.signedUrl(record))
    expect(signed.pathname).toBe('/v1/files/shop/photos/0b1c')
    expect(signed.searchParams.get('token')).toMatch(/^e30\./)

    await client.files.remove(record)
    expect(hive.seen[1]).toMatchObject({ method: 'DELETE', path: '/v1/files/shop/photos/0b1c' })
  })
})
