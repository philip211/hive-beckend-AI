import { describe, expect, it } from 'vitest'
import { backoff, connectHive, HiveError, parseWant, SDK_VERSION, tokenExpiry, type HiveClientOptions } from './index.ts'

const token = (exp: number) => `e30.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.sig`

const welcome = (anonToken = token(Math.floor(Date.now() / 1000) + 300)) => ({
  sessionId: 's-1',
  anonToken,
  granted: [{ capability: 'data', version: '1.0.0', limits: { rps: 10, payloadKb: 64 } }],
  denied: [],
  contract: { hash: 'a'.repeat(64), compatible: true, minSdk: '0.1.0' },
  threatLevel: 0,
})

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** A fetch that answers from a script, one entry per call, and remembers what was sent. */
const scripted = (answers: Array<Response | Error>) => {
  const bodies: Array<Record<string, unknown>> = []
  const fetch = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    const answer = answers.shift()
    if (!answer) throw new Error('no more answers')
    if (answer instanceof Error) throw answer
    return answer
  }) as typeof globalThis.fetch
  return { fetch, bodies }
}

const options = (extra: Partial<HiveClientOptions>): HiveClientOptions => ({
  url: 'https://hive.example.com',
  appId: 'letok',
  publishableKey: 'pk_test_letok_0123456789',
  platform: 'web',
  appVersion: '1.3.0',
  wants: ['data@^1'],
  random: () => 0.5,
  ...extra,
})

describe('client helpers', () => {
  it('reads wants and refuses what it cannot', () => {
    expect(parseWant('data@^1')).toEqual({ capability: 'data', range: '^1' })
    expect(parseWant('stream@~1.2.0')).toEqual({ capability: 'stream', range: '~1.2.0' })
    expect(() => parseWant('payments@^1')).toThrow(HiveError)
    expect(() => parseWant('data')).toThrow(/data@\^1/)
  })

  it('backs off 1, 2, 4… up to 30 s, between half and all of each step', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((attempt) => backoff(attempt, () => 1))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000])
    expect(backoff(0, () => 0)).toBe(500)
    expect(backoff(9, () => 0)).toBe(15000)
  })

  it('reads the expiry of a token and treats garbage as expired', () => {
    expect(tokenExpiry(token(1_900_000_000))).toBe(1_900_000_000_000)
    expect(tokenExpiry('garbage')).toBe(0)
  })
})

describe('connectHive', () => {
  it('sends a hello the entrance can read', async () => {
    const { fetch, bodies } = scripted([json(200, welcome())])
    await connectHive(options({ fetch, contractHash: 'b'.repeat(64), attestation: () => 'init-data' }))
    expect(bodies[0]).toMatchObject({
      appId: 'letok',
      client: { platform: 'web', sdkVersion: SDK_VERSION, appVersion: '1.3.0', contractHash: 'b'.repeat(64) },
      wants: [{ capability: 'data', range: '^1' }],
      attestation: 'init-data',
    })
    expect(bodies[0].nonce).toMatch(/^[0-9a-f]{32}$/)
  })

  it('continues its session: a renewal names it in resumeFrom, and a store keeps it for the next page load', async () => {
    const saved: string[] = []
    const expired = token(Math.floor(Date.now() / 1000) + 10)
    const { fetch, bodies } = scripted([json(200, welcome(expired)), json(200, { ...welcome(), resumed: true })])
    const session = await connectHive(options({ fetch, sessionStore: { load: () => 'f'.repeat(8) + '-0000-4000-8000-000000000000', save: (id) => void saved.push(id) } }))
    expect(bodies[0].resumeFrom).toBe('ffffffff-0000-4000-8000-000000000000')
    expect(saved).toEqual(['s-1'])
    await session.token()
    expect(bodies[1].resumeFrom).toBe('s-1')
    expect(saved).toEqual(['s-1'])
  })

  it('without a store the first hello starts a session', async () => {
    const { fetch, bodies } = scripted([json(200, welcome())])
    await connectHive(options({ fetch, sessionStore: null }))
    expect(bodies[0].resumeFrom).toBeUndefined()
  })

  it('retries network failures and proxy error pages with backoff', async () => {
    const waits: number[] = []
    const { fetch } = scripted([new Error('ECONNREFUSED'), new Response('<html>502</html>', { status: 502 }), json(200, welcome())])
    const session = await connectHive(options({ fetch, sleep: async (ms) => void waits.push(ms) }))
    expect(session.version('data')).toBe('1.0.0')
    expect(waits).toEqual([750, 1500])
  })

  it('gives up after maxAttempts', async () => {
    const { fetch, bodies } = scripted([new Error('down'), new Error('down'), new Error('down')])
    const failure = connectHive(options({ fetch, maxAttempts: 3, sleep: async () => {} }))
    await expect(failure).rejects.toMatchObject({ code: 'network' })
    expect(bodies).toHaveLength(3)
  })

  it('retries a replay at once with a new nonce', async () => {
    const waits: number[] = []
    const { fetch, bodies } = scripted([json(409, { error: 'replay', message: 'этот nonce уже был' }), json(200, welcome())])
    await connectHive(options({ fetch, sleep: async (ms) => void waits.push(ms) }))
    expect(waits).toEqual([0])
    expect(bodies[0].nonce).not.toBe(bodies[1].nonce)
  })

  it('does not retry what a retry cannot fix', async () => {
    for (const error of ['unknown_app', 'origin_denied', 'upgrade_required', 'challenge', 'bad_request']) {
      const { fetch, bodies } = scripted([json(400, { error, message: 'нет' }), json(200, welcome())])
      await expect(connectHive(options({ fetch }))).rejects.toMatchObject({ code: error })
      expect(bodies).toHaveLength(1)
    }
  })

  it('asks for the attestation again at every handshake', async () => {
    let asked = 0
    const { fetch } = scripted([json(200, welcome(token(Math.floor(Date.now() / 1000) + 10))), json(200, { ...welcome(), sessionId: 's-2' })])
    const session = await connectHive(options({ fetch, attestation: () => `init-${++asked}` }))
    await session.token()
    expect(asked).toBe(2)
    expect(session.welcome.sessionId).toBe('s-2')
  })

  it('renews once for many callers at the same moment', async () => {
    const { fetch, bodies } = scripted([json(200, welcome(token(0))), json(200, { ...welcome(), sessionId: 's-2' })])
    const session = await connectHive(options({ fetch }))
    const tokens = await Promise.all([session.token(), session.token(), session.token()])
    expect(new Set(tokens).size).toBe(1)
    expect(bodies).toHaveLength(2)
  })
})
