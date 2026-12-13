import type { Capability, EntranceError, EntranceErrorCode, Hello, Platform, Welcome } from '@hive/contracts'

/**
 * The client SDK: how a frontend enters the hive. It runs the handshake (POST /v1/hello), keeps the short
 * token fresh, and reacts to each refusal the way the spec says: developer errors are thrown at once,
 * a rate limit waits as long as asked, a network failure retries after 1, 2, 4… up to 30 s with jitter.
 * It holds no secrets: the publishable key only names the app.
 */

export const SDK_VERSION = '0.3.0'

export type HiveClientOptions = {
  /** The entrance, e.g. https://hive.example.com or http://127.0.0.1:8080. */
  url: string
  appId: string
  publishableKey: string
  /** web by default. */
  platform?: Platform
  /** Version of the frontend, as its developer numbers it; 0.0.0 by default. */
  appVersion?: string
  /** What the frontend needs, as "data@^1"; data and auth by default. */
  wants?: string[]
  /** Hash of the app contract the frontend was built with, from codegen. */
  contractHash?: string
  /** Telegram initData, or a platform attestation token; asked for anew at every handshake. */
  attestation?: () => string | undefined | Promise<string | undefined>
  /** The answer to a challenge (a captcha token), once the person has solved one after a `challenge` refusal. */
  challenge?: () => string | undefined | Promise<string | undefined>
  /**
   * Where the session id is kept between page loads, so a reload continues the session (resumeFrom)
   * instead of starting one. sessionStorage of the tab by default where there is one; null keeps it
   * only for this run (token renewals still continue it). The id carries no rights.
   */
  sessionStore?: SessionStore | null
  /** Attempts on network failures and rate limits before giving up. */
  maxAttempts?: number
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  random?: () => number
}

export type SessionStore = { load: () => string | null; save: (sessionId: string) => void }

/** The tab's sessionStorage, if the platform has one and lets it be used. */
const tabStore = (appId: string): SessionStore | null => {
  const storage = (globalThis as { sessionStorage?: Storage }).sessionStorage
  if (!storage) return null
  const key = `hive:${appId}:session`
  return {
    load: () => {
      try {
        return storage.getItem(key)
      } catch {
        return null
      }
    },
    save: (sessionId) => {
      try {
        storage.setItem(key, sessionId)
      } catch {
        // private mode or a full storage: the session simply starts afresh next load
      }
    },
  }
}

/** A refusal of the entrance, with what the frontend should do about it. */
export class HiveError extends Error {
  readonly code: EntranceErrorCode | 'network'
  readonly details: Partial<EntranceError>

  constructor(code: EntranceErrorCode | 'network', message: string, details: Partial<EntranceError> = {}) {
    super(message)
    this.name = 'HiveError'
    this.code = code
    this.details = details
  }

  /** Show «обновите приложение»: the client is older than the hive talks to. */
  get upgradeRequired() {
    return this.code === 'upgrade_required'
  }
}

/** Refusals no retry can fix: they are the developer's to see, or the person's to act on. */
export const FINAL: EntranceErrorCode[] = ['bad_request', 'unknown_app', 'origin_denied', 'upgrade_required', 'challenge', 'forbidden', 'not_found', 'conflict']

/** "data@^1" → { capability: 'data', range: '^1' } */
export const parseWant = (want: string): Hello['wants'][number] => {
  const match = /^(data|stream|ai|files|auth)@([\^~]?\d+(?:\.\d+){0,2})$/.exec(want)
  if (!match) throw new HiveError('bad_request', `не понимаю «${want}»: ожидается возможность@диапазон, например data@^1`)
  return { capability: match[1] as Capability, range: match[2] }
}

const nonce = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')

/** When the token expires, in ms; read from its payload, which the client may read but not trust for rights. */
export const tokenExpiry = (token: string) => {
  try {
    const payload = token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')
    const { exp } = JSON.parse(atob(payload)) as { exp?: number }
    return typeof exp === 'number' ? exp * 1000 : 0
  } catch {
    return 0
  }
}

/** Delay before retry `attempt` (from 0): 1, 2, 4… up to 30 s, each somewhere between half and all of it. */
export const backoff = (attempt: number, random: () => number) => {
  const ceiling = Math.min(30_000, 1000 * 2 ** attempt)
  return Math.round(ceiling / 2 + random() * (ceiling / 2))
}

/** A token is renewed when less than this is left of it. */
const RENEW_BEFORE_MS = 30_000

export type HiveSession = {
  readonly welcome: Welcome
  /** The negotiated version of a capability, or undefined when it was not granted. */
  version: (capability: Capability) => string | undefined
  /** A valid token, renewed with a new handshake when it is about to expire. */
  token: () => Promise<string>
}

/** The handshake alone: a session with the Welcome and a token kept fresh. createHive (hive.ts) builds on it. */
export const openSession = async (options: HiveClientOptions): Promise<HiveSession> => {
  const {
    maxAttempts = 6,
    fetch: request = globalThis.fetch.bind(globalThis),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    random = Math.random,
  } = options
  const wants = (options.wants ?? ['data@^1', 'auth@^1']).map(parseWant)
  const endpoint = new URL('/v1/hello', options.url).toString()
  const store = options.sessionStore === undefined ? tabStore(options.appId) : options.sessionStore
  let sessionId = store?.load() ?? null

  const hello = async (): Promise<Welcome> => {
    for (let attempt = 0; ; attempt += 1) {
      const body: Hello = {
        appId: options.appId,
        publishableKey: options.publishableKey,
        client: {
          platform: options.platform ?? 'web',
          sdkVersion: SDK_VERSION,
          appVersion: options.appVersion ?? '0.0.0',
          ...(options.contractHash ? { contractHash: options.contractHash } : {}),
        },
        wants,
        ...(sessionId ? { resumeFrom: sessionId } : {}),
        nonce: nonce(),
      }
      const attestation = await options.attestation?.()
      if (attestation) body.attestation = attestation
      const challenge = await options.challenge?.()
      if (challenge) body.challenge = challenge

      let response: Response
      try {
        response = await request(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      } catch (error) {
        if (attempt + 1 >= maxAttempts) throw new HiveError('network', `леток недоступен: ${(error as Error).message}`)
        await sleep(backoff(attempt, random))
        continue
      }
      if (response.ok) {
        const welcome = (await response.json()) as Welcome
        if (welcome.sessionId !== sessionId) store?.save(welcome.sessionId)
        sessionId = welcome.sessionId
        return welcome
      }

      const refusal = (await response.json().catch(() => null)) as EntranceError | null
      if (!refusal?.error) {
        // A proxy's error page, a 502 while the entrance restarts: the same as a network failure.
        if (attempt + 1 >= maxAttempts) throw new HiveError('network', `леток ответил HTTP ${response.status}`)
        await sleep(backoff(attempt, random))
        continue
      }
      if (FINAL.includes(refusal.error) || attempt + 1 >= maxAttempts) throw new HiveError(refusal.error, refusal.message, refusal)
      // replay: the next attempt carries a new nonce anyway; rate_limited: wait as long as asked.
      await sleep(refusal.error === 'rate_limited' ? (refusal.retryAfter ?? 1) * 1000 : 0)
    }
  }

  let current = await hello()
  let renewing: Promise<Welcome> | null = null

  return {
    get welcome() {
      return current
    },
    version: (capability) => current.granted.find((grant) => grant.capability === capability)?.version,
    token: async () => {
      if (tokenExpiry(current.anonToken) - Date.now() > RENEW_BEFORE_MS) return current.anonToken
      renewing ??= hello().finally(() => {
        renewing = null
      })
      current = await renewing
      return current.anonToken
    },
  }
}
