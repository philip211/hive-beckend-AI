import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { CellPath } from './cells.ts'
import type { AddressInfo } from 'node:net'
import {
  clientStatus,
  compareVersions,
  compatibilityReport,
  type EntranceClients,
  ENTRANCE_STATUS,
  Hello,
  type Capability,
  type EntranceError,
  type EntranceErrorCode,
  type HiveConfig,
  type ThreatLevel,
  type Welcome,
} from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { clientAddress, FORWARDED_HEADER, plainAddress, proxyTrust } from '@hive/door'
import { createApi, type ApiOptions } from './api.ts'
import { contractDeclaration, hashDeclaration } from './contract.ts'
import { CATALOG, negotiate, type Release } from './catalog.ts'
import { createMemoryCensus, type Census, type CensusEntry } from './census.ts'
import { createMemorySessions, type Sessions } from './sessions.ts'
import { checkInitData } from './telegram.ts'
import { jwks, loadSigningKey, signToken, type SigningKey } from './tokens.ts'
import { measure, timed } from './stalls.ts'

export const HELLO_PATH = '/v1/hello'
/** The oldest SDK the entrance still talks to. */
export const MIN_SDK = '0.1.0'
/** Life of the anonymous token: public operations and sign-in only. */
export const ANON_TOKEN_TTL_S = 5 * 60
/** Largest request a payload limit grants by default. */
export const DEFAULT_PAYLOAD_KB = 64
/** A nonce is remembered this long; a hello carrying a seen one is a replay. */
const NONCE_TTL_MS = 10 * 60_000
const MAX_BODY_BYTES = 8 * 1024
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export type EntranceOptions = {
  port: number
  /** 127.0.0.1 by default: in production the entrance sits behind TLS termination, never bare on the network. */
  host?: string
  /** The hive's apps; a function is asked on every hello, so a reloaded config takes effect without a restart. */
  config: Pick<HiveConfig, 'hive' | 'apps'> | (() => Pick<HiveConfig, 'hive' | 'apps'>)
  /** Local consoles (http://localhost:5173) that may read /v1/census across origins; loopback only, like the census. */
  consoleOrigins?: string[]
  /** Where hellos are counted; in memory by default. The caller opens and closes it. */
  census?: Census
  /** Sessions and the contract declarations by hash; in memory by default. The caller opens and closes it. */
  sessions?: Sessions
  catalog?: Record<Capability, Release[]>
  minSdk?: string
  key?: SigningKey
  /** Where bot tokens are read from, by the names in telegramBotTokenEnv. */
  env?: Record<string, string | undefined>
  /** Extra origins for local development (http://localhost:5173); never in production. */
  devOrigins?: string[]
  /** The hive's threat level; reported in Welcome, and from 1 up it asks for a challenge if one can be checked. */
  threat?: () => ThreatLevel
  /** Checks a captcha answer. Without it no challenge is asked: a challenge nobody can pass would lock everyone out. */
  verifyChallenge?: (answer: string) => boolean | Promise<boolean>
  /** Hellos one address may send per minute, with a burst of the same size. */
  hellosPerMinute?: number
  /** The direct path to cells' HTTP (cells.ts, ADR-0010); without it /v1/cells/ is not served. */
  cells?: Pick<CellPath, 'handle' | 'health'> & Partial<Pick<CellPath, 'blocked'>>
  /** The data capability, sign-in and server functions (api.ts); without it only the handshake is served. */
  api?: Pick<ApiOptions, 'store' | 'live' | 'auth' | 'call' | 'files' | 'heartbeatMs' | 'quota'>
  now?: () => number
  log?: (line: string) => void
}

export type { CensusEntry } from './census.ts'

export type Entrance = {
  port: number
  census: () => CensusEntry[]
  /** Each app's clients since the last call, against its contract now (hive.sys.entrance.clients); starts a new window. */
  clients: () => Promise<EntranceClients[]>
  close: () => Promise<void>
}

const checkHello = compileCheck(Hello, 'hello')

class Refusal extends Error {
  readonly body: EntranceError
  /** The origin the answer may be read from, once it is known to be the app's. */
  readonly origin?: string
  /** The rest of the request was not read: the connection closes after the answer. */
  readonly close: boolean

  constructor(body: EntranceError, origin?: string, close = false) {
    super(body.message)
    this.body = body
    this.origin = origin
    this.close = close
  }
}

const refuse = (error: EntranceErrorCode, message: string, extra: Partial<EntranceError> = {}) => new Refusal({ error, message, ...extra })
const TOO_LARGE = () => new Refusal({ error: 'bad_request', message: 'запрос больше 8 КБ' }, undefined, true)

export { contractHash } from './contract.ts'

/**
 * The body, up to 8 KB. Past that the rest is not kept: the request is drained and the connection closes
 * after the refusal, so the client reads an answer instead of a dropped socket.
 */
const readBody = (request: IncomingMessage) =>
  new Promise<string>((resolve, reject) => {
    if (Number(request.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      request.resume()
      return reject(TOO_LARGE())
    }
    let size = 0
    const chunks: Buffer[] = []
    const collect = (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY_BYTES) return void chunks.push(chunk)
      request.off('data', collect)
      request.resume()
      reject(TOO_LARGE())
    }
    request.on('data', collect)
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', reject)
  })

export const createEntrance = (options: EntranceOptions): Promise<Entrance> => {
  const {
    port,
    host = '127.0.0.1',
    config,
    catalog = CATALOG,
    minSdk = MIN_SDK,
    env = {},
    devOrigins = [],
    consoleOrigins = [],
    census = createMemoryCensus(),
    sessions = createMemorySessions(),
    threat = () => 0 as ThreatLevel,
    verifyChallenge,
    hellosPerMinute = 20,
    now = () => Date.now(),
    log = () => {},
  } = options
  const key = options.key ?? loadSigningKey()
  if (key.ephemeral) log('entrance: no HIVE_ENTRANCE_KEY, signing with a fresh key; tokens die with this process')

  const current = typeof config === 'function' ? config : () => config
  const knownOrigins = () => new Set([...Object.values(current().apps).flatMap((app) => app.origins), ...devOrigins])
  const api = options.api ? createApi({ ...options.api, config: current, key, devOrigins, payloadKb: DEFAULT_PAYLOAD_KB, now, log }) : null
  const nonces = new Map<string, number>()
  const buckets = new Map<string, { tokens: number; at: number }>()

  /** A token bucket per address: a burst is fine, a steady stream past the rate is not. */
  const takeToken = (address: string) => {
    const time = now()
    const bucket = buckets.get(address) ?? { tokens: hellosPerMinute, at: time }
    bucket.tokens = Math.min(hellosPerMinute, bucket.tokens + ((time - bucket.at) / 60_000) * hellosPerMinute)
    bucket.at = time
    buckets.set(address, bucket)
    if (bucket.tokens < 1) return Math.ceil(((1 - bucket.tokens) / hellosPerMinute) * 60)
    bucket.tokens -= 1
    return 0
  }


  /** What each app's hellos did since the last report: counted here, taken by clients(). */
  const windows = new Map<string, { since: number; hellos: number; resumed: number; refused: Partial<Record<EntranceErrorCode, number>> }>()
  const windowOf = (app: string) => {
    let entry = windows.get(app)
    if (!entry) windows.set(app, (entry = { since: now(), hellos: 0, resumed: 0, refused: {} }))
    return entry
  }

  /** Who comes to each app, and which of its frontend versions the contract as it is now breaks. `take` starts a new window. */
  const clients = async (take: boolean): Promise<EntranceClients[]> => {
    const time = now()
    const reports: EntranceClients[] = []
    for (const [appId, app] of Object.entries(current().apps)) {
      const { declaration, hash } = measure(`clients report: ${appId}: contract`, () => {
        const declaration = contractDeclaration(appId, app, catalog, time)
        return { declaration, hash: hashDeclaration(declaration) }
      })
      sessions.remember(hash, declaration)
      const versions = await sessions.versions(appId, time)
      const compatible = measure(`clients report: ${appId}: compatibility of ${versions.length} version(s)`, () => compatibilityReport(versions, { hash, declaration }, sessions.declarationOf))
      const window = windowOf(appId)
      if (take) windows.delete(appId)
      reports.push({
        app: appId,
        windowMs: Math.max(1, time - window.since),
        hellos: window.hellos,
        resumed: window.resumed,
        refused: window.refused as Record<string, number>,
        active: versions.reduce((sum, version) => sum + version.active, 0),
        sessions: versions.reduce((sum, version) => sum + version.sessions, 0),
        contract: hash,
        versions: compatible
          .slice(0, 20)
          .map(({ changes, lastSeen, ...version }) => ({
            ...version,
            lastSeen: new Date(lastSeen).toISOString(),
            breaks: changes.filter((change) => change.severity === 'breaks').map((change) => change.text.slice(0, 300)).slice(0, 20),
          })),
        ts: new Date(time).toISOString(),
      })
    }
    return reports
  }

  /** `seen.app` is set once the hello is known to be the app's: its refusals after that count for the app. */
  const welcome = async (request: IncomingMessage, address: string, seen: { app?: string }): Promise<{ body: Welcome; origin?: string }> => {
    const wait = takeToken(address)
    if (wait) throw refuse('rate_limited', 'слишком много рукопожатий с одного адреса', { retryAfter: wait })

    let hello: Hello
    try {
      const parsed: unknown = JSON.parse(await readBody(request))
      const problem = checkHello(parsed)
      if (problem) throw refuse('bad_request', problem)
      hello = parsed as Hello
    } catch (error) {
      if (error instanceof Refusal) throw error
      throw refuse('bad_request', 'тело запроса не JSON')
    }

    // One answer for a wrong app and a wrong key: the entrance does not tell which apps exist.
    const hive = current()
    const app = hive.apps[hello.appId]
    if (!app || !app.publishableKeys.includes(hello.publishableKey)) throw refuse('unknown_app', 'неизвестное приложение или ключ')
    seen.app = hello.appId
    const { platform } = hello.client
    if (!app.platforms.includes(platform)) throw refuse('origin_denied', `приложению не разрешена платформа ${platform}`)

    const origin = request.headers.origin
    const originAllowed = !!origin && (app.origins.includes(origin) || devOrigins.includes(origin))
    if (origin && !originAllowed) throw refuse('origin_denied', `источник ${origin} не в списке приложения`)
    if (platform === 'web' && !origin) throw refuse('origin_denied', 'веб-клиент без заголовка Origin')
    const allowedOrigin = originAllowed ? origin : undefined

    if (platform === 'telegram') {
      const token = app.telegramBotTokenEnv ? env[app.telegramBotTokenEnv] : undefined
      if (!token) {
        log(`entrance: ${hello.appId} has no bot token in ${app.telegramBotTokenEnv ?? 'telegramBotTokenEnv'}; Telegram clients are refused`)
        throw new Refusal({ error: 'origin_denied', message: 'улей не настроен проверять Telegram для этого приложения' }, allowedOrigin)
      }
      const check = hello.attestation ? checkInitData(hello.attestation, token, now()) : { ok: false as const, reason: 'нет initData' }
      if (!check.ok) throw new Refusal({ error: 'origin_denied', message: `initData не подтверждена: ${check.reason}` }, allowedOrigin)
    }

    const time = now()
    const nonceKey = `${hello.appId}:${hello.nonce}`
    if ((nonces.get(nonceKey) ?? 0) > time) throw new Refusal({ error: 'replay', message: 'этот nonce уже был' }, allowedOrigin)
    nonces.set(nonceKey, time + NONCE_TTL_MS)

    if (compareVersions(hello.client.sdkVersion, minSdk) < 0) {
      throw new Refusal({ error: 'upgrade_required', message: `SDK ${hello.client.sdkVersion} старее ${minSdk}`, minSdk }, allowedOrigin)
    }

    const level = threat()
    if (verifyChallenge && level >= 1 && !(hello.challenge && (await verifyChallenge(hello.challenge)))) {
      throw new Refusal({ error: 'challenge', message: `уровень угрозы ${level}: нужна проверка` }, allowedOrigin)
    }

    const limits = { rps: app.quotas.rpsUser, payloadKb: DEFAULT_PAYLOAD_KB }
    const granted: Welcome['granted'] = []
    const denied: Welcome['denied'] = []
    for (const want of hello.wants) {
      const result = negotiate(catalog[want.capability], want.range, app.capabilities[want.capability], time)
      if (result.kind === 'upgrade') {
        throw new Refusal(
          { error: 'upgrade_required', message: `${want.capability}@${want.range} больше не обслуживается`, minSdk, capability: want.capability },
          allowedOrigin,
        )
      }
      if (result.kind === 'granted') granted.push({ capability: want.capability, version: result.version, limits })
      else denied.push({ capability: want.capability, reason: result.reason })
    }

    const declaration = contractDeclaration(hello.appId, app, catalog, time)
    const hash = hashDeclaration(declaration)
    sessions.remember(hash, declaration)
    const built = hello.client.contractHash ?? ''
    const { session, resumed } = await sessions.start(
      { app: hello.appId, platform, sdkVersion: hello.client.sdkVersion, appVersion: hello.client.appVersion, contractHash: built },
      hello.resumeFrom,
      time,
    )
    const sessionId = session.id
    const counted = windowOf(hello.appId)
    counted.hellos += 1
    if (resumed) counted.resumed += 1
    // An older frontend is still compatible if nothing it uses changed: only adding is not a reason to update.
    const { status } = clientStatus(built, { hash, declaration }, sessions.declarationOf)
    const scope = ['anon', ...granted.map((grant) => `${grant.capability}@${grant.version}`)].join(' ')
    const anonToken = signToken(key, { iss: `hive:${hive.hive.name}`, aud: hello.appId, sub: sessionId, scope }, ANON_TOKEN_TTL_S, time)

    census.record({ app: hello.appId, platform, sdkVersion: hello.client.sdkVersion, appVersion: hello.client.appVersion }, time)

    return {
      origin: allowedOrigin,
      body: {
        sessionId,
        ...(resumed ? { resumed: true } : {}),
        anonToken,
        granted,
        denied,
        contract: { hash, compatible: !built || status === 'current' || status === 'compatible', minSdk },
        threatLevel: level,
      },
    }
  }

  const send = (response: ServerResponse, status: number, body: unknown, origin?: string, extra: Record<string, string> = {}) => {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}),
      ...extra,
    })
    response.end(JSON.stringify(body))
  }

  const blocked = options.cells?.blocked
  // Uploads stream through, so a request may take up to two minutes to arrive; the headers still ten seconds.
  const http = createServer({ headersTimeout: 10_000, requestTimeout: 120_000 }, (request, response) => {
    // the caller: behind a trusted proxy, the address it forwarded (a header from anyone else is not believed)
    const peer = request.socket.remoteAddress ?? 'unknown'
    const address = clientAddress(request)
    const path = (request.url ?? '/').split('?')[0]
    const origin = request.headers.origin
    // a blocked caller behind our proxy: the connection is the proxy's, shared with others, so it is refused per request
    if (blocked && address !== plainAddress(peer) && blocked(address)) return send(response, 403, { error: 'blocked', message: 'адрес заблокирован' })

    if (request.method === 'OPTIONS' && path === HELLO_PATH) {
      // A preflight does not say which app it is for: any app's origin may ask, the hello itself decides.
      if (!origin || !knownOrigins().has(origin)) return send(response, 403, { error: 'origin_denied', message: 'источник не известен улью' })
      response.writeHead(204, {
        'access-control-allow-origin': origin,
        'access-control-allow-methods': 'POST',
        'access-control-allow-headers': 'content-type',
        'access-control-max-age': '600',
        vary: 'Origin',
      })
      return response.end()
    }
    if (request.method === 'POST' && path === HELLO_PATH) {
      const seen: { app?: string } = {}
      welcome(request, address, seen)
        .then(({ body, origin: allowed }) => send(response, 200, body, allowed))
        .catch((error: unknown) => {
          if (seen.app && error instanceof Refusal) {
            const refused = windowOf(seen.app).refused
            refused[error.body.error] = (refused[error.body.error] ?? 0) + 1
          }
          if (!(error instanceof Refusal)) {
            log(`entrance: hello failed: ${(error as Error).message}`)
            return send(response, 500, { error: 'bad_request', message: 'внутренняя ошибка летка' })
          }
          const headers: Record<string, string> = {
            ...(error.body.retryAfter ? { 'retry-after': String(error.body.retryAfter) } : {}),
            ...(error.close ? { connection: 'close' } : {}),
          }
          send(response, ENTRANCE_STATUS[error.body.error], error.body, error.origin, headers)
        })
      return
    }
    if (request.method === 'GET' && path === '/.well-known/jwks.json') return send(response, 200, jwks([key]), undefined, { 'cache-control': 'public, max-age=300' })
    if (request.method === 'GET' && path === '/health') return send(response, 200, { ok: true, census: census.health(), sessions: sessions.health(), ...(options.cells ? { cells: options.cells.health() } : {}) })
    if (options.cells?.handle(request, response, path)) return
    // Who connected, by app, platform and version: only from this machine until the console has sign-in.
    // `apps` says which apps the entrance knows right now; public answers never do (see unknown_app).
    if (request.method === 'GET' && path === '/v1/census' && LOOPBACK.has(peer) && !request.headers[FORWARDED_HEADER]) {
      const reader = origin && consoleOrigins.includes(origin) ? origin : undefined
      // each app's frontend versions against its contract now, without starting a new window
      void clients(false)
        .then((apps) => send(response, 200, { clients: census.entries(), apps: Object.keys(current().apps), compat: apps }, reader))
        .catch((error: Error) => send(response, 500, { error: 'unavailable', message: error.message }, reader))
      return
    }
    if (api?.handle(request, response, path, (candidate) => knownOrigins().has(candidate))) return
    send(response, 404, { error: 'bad_request', message: `нет такого пути: ${path}` })
  })

  // Old nonces and quiet addresses are forgotten once a minute.
  const sweep = setInterval(timed('hello sweep', () => {
    const time = now()
    nonces.forEach((until, nonce) => until <= time && nonces.delete(nonce))
    buckets.forEach((bucket, address) => time - bucket.at > 60_000 && buckets.delete(address))
  }), 60_000)
  sweep.unref()

  return new Promise((resolve, reject) => {
    http.once('error', reject)
    // the guard's blocks of an address: dropped as the connection opens, before a byte of the request is read
    // (a proxy's connection is never dropped here: its callers are told apart per request, above)
    if (blocked) {
      http.on('connection', (socket) => {
        const peer = socket.remoteAddress && plainAddress(socket.remoteAddress)
        if (!proxyTrust().trusted(peer) && blocked(peer)) socket.destroy()
      })
    }
    http.listen(port, host, () => {
      resolve({
        port: (http.address() as AddressInfo).port,
        census: () => census.entries(),
        clients: () => clients(true),
        close: () =>
          new Promise<void>((done) => {
            clearInterval(sweep)
            api?.close()
            http.closeAllConnections()
            http.close(() => done())
          }),
      })
    })
  })
}

