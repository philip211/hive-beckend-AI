import { randomBytes } from 'node:crypto'
import { connectHive, HiveError, SDK_VERSION } from '@hive/client'
import { ENTRANCE_STATUS, EntranceError, Welcome, type HiveConfig } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { afterEach, describe, expect, it } from 'vitest'
import type { Release } from './catalog.ts'
import { createMemoryCensus } from './census.ts'
import { createEntrance, HELLO_PATH, type Entrance, type EntranceOptions } from './entrance.ts'
import { signInitData } from './telegram.ts'
import { verifyToken, type Jwk } from './tokens.ts'

const LETOK_ORIGIN = 'https://letok.example.com'
const LETOK_KEY = 'pk_test_letok_0123456789'
const BOT_KEY = 'pk_test_bot_0123456789ab'
const BOT_TOKEN = '123456:test-bot-token'

const app = (fields: Partial<HiveConfig['apps'][string]>): HiveConfig['apps'][string] => ({
  platforms: ['web'],
  origins: [],
  publishableKeys: [],
  capabilities: { data: '^1' },
  quotas: { rpsUser: 10, rpsApp: 2000, storageGb: 5, aiTokensPerDay: 0 },
  slo: { p95Ms: 150, errorRate: 0.001 },
  ...fields,
})

const config = {
  hive: { name: 'test' },
  apps: {
    letok: app({
      platforms: ['web', 'telegram'],
      origins: [LETOK_ORIGIN],
      publishableKeys: [LETOK_KEY],
      telegramBotTokenEnv: 'HIVE_LETOK_BOT_TOKEN',
      capabilities: { data: '^1', stream: '^1', auth: '^1' },
    }),
    bot: app({ platforms: ['server'], publishableKeys: [BOT_KEY], capabilities: { data: '^1', ai: '^1' } }),
  },
} as unknown as EntranceOptions['config']

const checkWelcome = compileCheck(Welcome, 'welcome')
const checkError = compileCheck(EntranceError, 'error')

let running: Entrance[] = []
afterEach(async () => {
  await Promise.all(running.map((entrance) => entrance.close()))
  running = []
})

const start = async (options: Partial<EntranceOptions> = {}) => {
  const entrance = await createEntrance({ port: 0, config, env: { HIVE_LETOK_BOT_TOKEN: BOT_TOKEN }, ...options })
  running.push(entrance)
  return { entrance, url: `http://127.0.0.1:${entrance.port}` }
}

type HelloBody = Record<string, unknown> & { client?: Record<string, unknown> }

const helloBody = (overrides: HelloBody = {}): HelloBody => {
  const { client, ...rest } = overrides
  return {
    appId: 'letok',
    publishableKey: LETOK_KEY,
    client: { platform: 'web', sdkVersion: SDK_VERSION, appVersion: '1.3.0', ...client },
    wants: [{ capability: 'data', range: '^1' }],
    nonce: randomBytes(16).toString('hex'),
    ...rest,
  }
}

const post = async (url: string, body: unknown, origin: string | null = LETOK_ORIGIN) => {
  const response = await fetch(`${url}${HELLO_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  return { status: response.status, headers: response.headers, body: (await response.json()) as Record<string, unknown> }
}

/** A refusal: the status the spec gives its code, and a body that fits the error schema. */
const expectRefusal = (answer: Awaited<ReturnType<typeof post>>, error: keyof typeof ENTRANCE_STATUS) => {
  expect(answer.body.error).toBe(error)
  expect(answer.status).toBe(ENTRANCE_STATUS[error])
  expect(checkError(answer.body)).toBeNull()
}

describe('the entrance', () => {
  it('welcomes a web client with a token a cell can check against the published keys', async () => {
    const { url } = await start()
    const answer = await post(url, helloBody({ wants: [{ capability: 'data', range: '^1' }, { capability: 'ai', range: '^1' }] }))
    expect(answer.status).toBe(200)
    expect(checkWelcome(answer.body)).toBeNull()
    expect(answer.headers.get('access-control-allow-origin')).toBe(LETOK_ORIGIN)
    const welcome = answer.body as unknown as Welcome
    expect(welcome.granted).toEqual([{ capability: 'data', version: '1.0.0', limits: { rps: 10, payloadKb: 64 } }])
    expect(welcome.denied).toEqual([{ capability: 'ai', reason: 'not_enabled' }])
    expect(welcome.threatLevel).toBe(0)

    const keys = (await (await fetch(`${url}/.well-known/jwks.json`)).json()) as { keys: Jwk[] }
    const claims = verifyToken(welcome.anonToken, keys, 'letok')
    expect(claims).toMatchObject({ iss: 'hive:test', aud: 'letok', sub: welcome.sessionId, scope: 'anon data@1.0.0' })
    expect(claims!.exp - claims!.iat).toBe(300)
  })

  it('behind our proxy, refuses a blocked caller by the address it forwarded, and believes no one else’s header', async () => {
    const blockedAddress = '198.51.100.2'
    const handled: string[] = []
    const { url } = await start({
      cells: {
        blocked: (address) => address === blockedAddress,
        health: () => ({}) as never,
        handle: (request, response, path) => {
          if (!path.startsWith('/v1/cells/')) return false
          handled.push(String(request.headers['x-forwarded-for'] ?? ''))
          response.end('ok')
          return true
        },
      },
    })
    const get = (forwarded?: string) => fetch(`${url}/v1/cells/letok/orders/orders`, { headers: forwarded ? { 'x-forwarded-for': forwarded } : {} })
    // the test connects from 127.0.0.1, a trusted proxy by default: the forwarded address is the caller
    const refused = await get(`6.6.6.6, ${blockedAddress}`)
    expect(refused.status).toBe(403)
    expect(await refused.json()).toMatchObject({ error: 'blocked' })
    // the blocked address written by the caller itself, left of the one our proxy saw, is not believed
    expect((await get(`${blockedAddress}, 203.0.113.5`)).status).toBe(200)
    expect((await get()).status).toBe(200)
    expect(handled).toEqual([`${blockedAddress}, 203.0.113.5`, ''])
  })

  it('tells a client whether it was built against the current contract', async () => {
    const { url } = await start()
    const first = (await post(url, helloBody())).body as unknown as Welcome
    expect(first.contract).toMatchObject({ compatible: true, minSdk: '0.1.0' })
    const same = (await post(url, helloBody({ client: { contractHash: first.contract.hash } }))).body as unknown as Welcome
    expect(same.contract).toEqual(first.contract)
    const stale = (await post(url, helloBody({ client: { contractHash: 'a'.repeat(64) } }))).body as unknown as Welcome
    expect(stale.contract.compatible).toBe(false)
  })

  it('gives one answer for a wrong app and a wrong key', async () => {
    const { url } = await start()
    const wrongApp = await post(url, helloBody({ appId: 'nobody' }))
    const wrongKey = await post(url, helloBody({ publishableKey: BOT_KEY }))
    expectRefusal(wrongApp, 'unknown_app')
    expect(wrongKey.body).toEqual(wrongApp.body)
  })

  it('refuses foreign origins, web clients without one, and platforms the app does not have', async () => {
    const { url } = await start()
    const foreign = await post(url, helloBody(), 'https://evil.example.com')
    expectRefusal(foreign, 'origin_denied')
    expect(foreign.headers.get('access-control-allow-origin')).toBeNull()
    expectRefusal(await post(url, helloBody(), null), 'origin_denied')
    expectRefusal(await post(url, helloBody({ client: { platform: 'unity' } })), 'origin_denied')
  })

  it('lets a development origin in only when it is configured', async () => {
    const plain = await start()
    expectRefusal(await post(plain.url, helloBody(), 'http://localhost:5173'), 'origin_denied')
    const dev = await start({ devOrigins: ['http://localhost:5173'] })
    expect((await post(dev.url, helloBody(), 'http://localhost:5173')).status).toBe(200)
  })

  it('checks Telegram initData with the bot token, and refuses Telegram when it has none', async () => {
    const { url } = await start()
    const initData = signInitData({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: 7 }) }, BOT_TOKEN)
    const telegram = { client: { platform: 'telegram' } }
    expect((await post(url, helloBody({ ...telegram, attestation: initData }), null)).status).toBe(200)
    expectRefusal(await post(url, helloBody(telegram), null), 'origin_denied')
    const forged = signInitData({ auth_date: String(Math.floor(Date.now() / 1000)) }, '999:other-bot')
    const refused = await post(url, helloBody({ ...telegram, attestation: forged }), null)
    expectRefusal(refused, 'origin_denied')
    expect(refused.body.message).toMatch(/initData/)

    const unconfigured = await start({ env: {} })
    const noToken = await post(unconfigured.url, helloBody({ ...telegram, attestation: initData }), null)
    expectRefusal(noToken, 'origin_denied')
    expect(noToken.body.message).toMatch(/не настроен/)
  })

  it('refuses a nonce it has seen', async () => {
    const { url } = await start()
    const body = helloBody()
    expect((await post(url, body)).status).toBe(200)
    expectRefusal(await post(url, body), 'replay')
  })

  it('sends an old SDK and a retired capability version to update with 426', async () => {
    const strict = await start({ minSdk: '9.0.0' })
    const old = await post(strict.url, helloBody())
    expectRefusal(old, 'upgrade_required')
    expect(old.body.minSdk).toBe('9.0.0')

    const catalog = {
      data: [
        { version: '1.0.0', releasedAt: '2026-01-01', retiresAt: '2026-09-01' },
        { version: '1.1.0', releasedAt: '2026-02-01' },
      ],
      stream: [{ version: '1.0.0', releasedAt: '2026-01-01' }],
      ai: [{ version: '1.0.0', releasedAt: '2026-01-01' }],
      files: [{ version: '1.0.0', releasedAt: '2026-01-01' }],
      auth: [{ version: '1.0.0', releasedAt: '2026-01-01' }],
    } satisfies Record<string, Release[]>
    const moved = await start({ catalog })
    const retired = await post(moved.url, helloBody({ wants: [{ capability: 'data', range: '~1.0' }] }))
    expectRefusal(retired, 'upgrade_required')
    expect(retired.body.capability).toBe('data')
    const current = (await post(moved.url, helloBody())).body as unknown as Welcome
    expect(current.granted[0].version).toBe('1.1.0')
  })

  it('denies a version from the future without asking for an update', async () => {
    const { url } = await start()
    const welcome = (await post(url, helloBody({ wants: [{ capability: 'data', range: '^1' }, { capability: 'stream', range: '^2' }] }))).body as unknown as Welcome
    expect(welcome.denied).toEqual([{ capability: 'stream', reason: 'version' }])
  })

  it('asks for a challenge from threat level 1, only when it can check one', async () => {
    const blind = await start({ threat: () => 1 })
    expect((await post(blind.url, helloBody())).body.threatLevel).toBe(1)

    const guarded = await start({ threat: () => 1, verifyChallenge: (answer) => answer === 'solved' })
    expectRefusal(await post(guarded.url, helloBody()), 'challenge')
    expectRefusal(await post(guarded.url, helloBody({ challenge: 'guess' })), 'challenge')
    expect((await post(guarded.url, helloBody({ challenge: 'solved' }))).status).toBe(200)
  })

  it('limits hellos per address and says when to come back', async () => {
    let clock = Date.parse('2026-12-08T12:00:00Z')
    const { url } = await start({ hellosPerMinute: 2, now: () => clock })
    expect((await post(url, helloBody())).status).toBe(200)
    expect((await post(url, helloBody())).status).toBe(200)
    const limited = await post(url, helloBody())
    expectRefusal(limited, 'rate_limited')
    expect(limited.body.retryAfter).toBe(30)
    expect(limited.headers.get('retry-after')).toBe('30')
    clock += 30_000
    expect((await post(url, helloBody())).status).toBe(200)
  })

  it('refuses bodies that are not a hello', async () => {
    const { url } = await start()
    expectRefusal(await post(url, 'not json'), 'bad_request')
    expectRefusal(await post(url, helloBody({ wants: [] })), 'bad_request')
    expectRefusal(await post(url, helloBody({ secret: 'extra field' })), 'bad_request')
    expectRefusal(await post(url, helloBody({ attestation: 'x'.repeat(9000) })), 'bad_request')
  })

  it('answers preflights for known origins only', async () => {
    const { url } = await start()
    const known = await fetch(`${url}${HELLO_PATH}`, { method: 'OPTIONS', headers: { origin: LETOK_ORIGIN } })
    expect(known.status).toBe(204)
    expect(known.headers.get('access-control-allow-origin')).toBe(LETOK_ORIGIN)
    expect(known.headers.get('access-control-allow-methods')).toBe('POST')
    const unknown = await fetch(`${url}${HELLO_PATH}`, { method: 'OPTIONS', headers: { origin: 'https://evil.example.com' } })
    expect(unknown.status).toBe(403)
  })

  it('counts who connected, by app, platform and version', async () => {
    const { url, entrance } = await start()
    await post(url, helloBody())
    await post(url, helloBody())
    await post(url, helloBody({ client: { appVersion: '1.2.0' } }))
    const census = (await (await fetch(`${url}/v1/census`)).json()) as { clients: { appVersion: string; hellos: number }[] }
    expect(census.clients.map(({ appVersion, hellos }) => [appVersion, hellos])).toEqual([
      ['1.3.0', 2],
      ['1.2.0', 1],
    ])
    expect(entrance.census()).toHaveLength(2)
    expect((await fetch(`${url}/health`)).status).toBe(200)
  })

  it('counts into the census it is given, and says in /health where the census lives', async () => {
    const recorded: string[] = []
    const census = { ...createMemoryCensus(), health: () => ({ store: 'postgres' as const, queued: 3 }) }
    const { url } = await start({ census: { ...census, record: (client, at) => (recorded.push(client.appVersion), census.record(client, at)) } })
    await post(url, helloBody())
    expect(recorded).toEqual(['1.3.0'])
    expect(await (await fetch(`${url}/health`)).json()).toEqual({ ok: true, census: { store: 'postgres', queued: 3 }, sessions: { store: 'memory', queued: 0 } })
  })

  it('lets a local console read the census and the apps it knows, and no other origin', async () => {
    const { url } = await start({ consoleOrigins: ['http://localhost:5173'] })
    const fromConsole = await fetch(`${url}/v1/census`, { headers: { origin: 'http://localhost:5173' } })
    expect(fromConsole.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
    expect(((await fromConsole.json()) as { apps: string[] }).apps).toEqual(['letok', 'bot'])
    const fromElsewhere = await fetch(`${url}/v1/census`, { headers: { origin: 'https://evil.example.com' } })
    expect(fromElsewhere.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('takes a new app from a reloaded config without a restart', async () => {
    let current = config as Pick<HiveConfig, 'hive' | 'apps'>
    const { url } = await start({ config: () => current })
    const NEW_KEY = 'pk_dev_recipes_0123456789'
    const hello = helloBody({ appId: 'recipes', publishableKey: NEW_KEY })
    expectRefusal(await post(url, hello, 'https://recipes.example.com'), 'unknown_app')
    current = { ...current, apps: { ...current.apps, recipes: app({ origins: ['https://recipes.example.com'], publishableKeys: [NEW_KEY] }) } }
    const answer = await post(url, { ...hello, nonce: randomBytes(16).toString('hex') }, 'https://recipes.example.com')
    expect(answer.status).toBe(200)
    expect(checkWelcome(answer.body)).toBeNull()
  })
})

describe('the client SDK against the entrance', () => {
  const withOrigin: typeof fetch = (input, init) => fetch(input, { ...init, headers: { ...(init?.headers as Record<string, string>), origin: LETOK_ORIGIN } })

  it('connects, reports versions and keeps the token', async () => {
    const { url } = await start()
    const session = await connectHive({ url, appId: 'bot', publishableKey: BOT_KEY, platform: 'server', appVersion: '2.0.0', wants: ['data@^1', 'ai@^1', 'auth@^1'] })
    expect(session.version('data')).toBe('1.0.0')
    expect(session.version('auth')).toBeUndefined()
    expect(session.welcome.denied).toEqual([{ capability: 'auth', reason: 'not_enabled' }])
    expect(await session.token()).toBe(session.welcome.anonToken)
  })

  it('shakes hands again when the token is about to run out, continuing its session', async () => {
    const { url } = await start({ now: () => Date.now() - 290_000 })
    const session = await connectHive({ url, appId: 'letok', publishableKey: LETOK_KEY, platform: 'web', appVersion: '1.3.0', wants: ['data@^1'], fetch: withOrigin, sessionStore: null })
    const { sessionId, anonToken } = session.welcome
    await session.token()
    expect(session.welcome.anonToken).not.toBe(anonToken)
    expect(session.welcome).toMatchObject({ sessionId, resumed: true })
  })

  it('throws developer errors at once and flags an update', async () => {
    const { url } = await start({ minSdk: '9.0.0' })
    const unknown = connectHive({ url, appId: 'bot', publishableKey: LETOK_KEY, platform: 'server', appVersion: '1', wants: ['data@^1'] })
    await expect(unknown).rejects.toMatchObject({ code: 'unknown_app' })
    const old = await connectHive({ url, appId: 'bot', publishableKey: BOT_KEY, platform: 'server', appVersion: '1', wants: ['data@^1'] }).catch((error: unknown) => error)
    expect(old).toBeInstanceOf(HiveError)
    expect((old as HiveError).upgradeRequired).toBe(true)
    expect((old as HiveError).details.minSdk).toBe('9.0.0')
  })

  it('passes a solved challenge on the next connect', async () => {
    const { url } = await start({ threat: () => 2, verifyChallenge: (answer) => answer === 'solved' })
    const options = { url, appId: 'bot', publishableKey: BOT_KEY, platform: 'server' as const, appVersion: '1', wants: ['data@^1'] }
    await expect(connectHive(options)).rejects.toMatchObject({ code: 'challenge' })
    const session = await connectHive({ ...options, challenge: () => 'solved' })
    expect(session.welcome.threatLevel).toBe(2)
  })

  it('waits out a rate limit as long as the entrance asks', async () => {
    let clock = Date.parse('2026-12-08T12:00:00Z')
    const { url } = await start({ hellosPerMinute: 1, now: () => clock })
    const options = { url, appId: 'bot', publishableKey: BOT_KEY, platform: 'server' as const, appVersion: '1', wants: ['data@^1'] }
    await connectHive(options)
    const waits: number[] = []
    const sleep = async (ms: number) => {
      waits.push(ms)
      clock += ms
    }
    await connectHive({ ...options, sleep })
    expect(waits).toEqual([60_000])
  })
})
