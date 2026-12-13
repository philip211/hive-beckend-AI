import { Type, type Static } from 'typebox'
import { ThreatLevel } from './stream.ts'

/**
 * The entrance (леток): the one way into the hive from outside. Every launch of a frontend starts with
 * the handshake: the client says who it is and what it wants (Hello), the entrance answers with a short
 * anonymous token and the capabilities it may use, at versions both sides speak (Welcome).
 *
 * The frontend holds no secrets: its code is taken as fully known to an attacker. The publishable key
 * only names the app; every right comes as a short token.
 */

const closed = { additionalProperties: false } as const

/** Named functions the hive offers a client; one capability may be served by many cells. */
export const CAPABILITIES = ['data', 'stream', 'ai', 'files', 'auth'] as const
export const Capability = Type.Enum([...CAPABILITIES])
export type Capability = (typeof CAPABILITIES)[number]

export const PLATFORMS = ['web', 'telegram', 'react-native', 'unity', 'server'] as const
export const Platform = Type.Enum([...PLATFORMS])
export type Platform = (typeof PLATFORMS)[number]

const SEMVER = '^\\d+\\.\\d+\\.\\d+$'
const RANGE = '^[\\^~]?\\d+(\\.\\d+){0,2}$'

/** A publishable key: names the app, safe to ship in a frontend. */
export const PUBLISHABLE_KEY = '^pk_[A-Za-z0-9_]{16,64}$'

/** 1. Client → entrance: POST /v1/hello */
export const Hello = Type.Object(
  {
    appId: Type.String({ pattern: '^[a-z][a-z0-9_-]*$', maxLength: 64 }),
    publishableKey: Type.String({ pattern: PUBLISHABLE_KEY }),
    client: Type.Object(
      {
        platform: Platform,
        sdkVersion: Type.String({ pattern: SEMVER }),
        /** Version of the frontend itself, as its developer numbers it. */
        appVersion: Type.String({ minLength: 1, maxLength: 64 }),
        /** Hash of the app contract the frontend was built with. */
        contractHash: Type.Optional(Type.String({ pattern: '^[0-9a-f]{64}$' })),
      },
      closed,
    ),
    /** e.g. { capability: 'data', range: '^1' } */
    wants: Type.Array(Type.Object({ capability: Capability, range: Type.String({ pattern: RANGE }) }, closed), { minItems: 1, maxItems: 5 }),
    /** Play Integrity / App Attest token, or Telegram initData. */
    attestation: Type.Optional(Type.String({ maxLength: 4096 })),
    /** The answer to a challenge the entrance asked for earlier. */
    challenge: Type.Optional(Type.String({ maxLength: 4096 })),
    /**
     * The sessionId of an earlier Welcome: the client renews its token, or the page was reloaded. The
     * entrance continues that session if it knows it, for the same app and platform, seen in the last
     * 24 hours; otherwise a new one starts. It grants nothing a fresh hello would not.
     */
    resumeFrom: Type.Optional(Type.String({ pattern: '^[0-9a-f-]{36}$' })),
    /** Fresh for every hello: a repeated one is refused. */
    nonce: Type.String({ minLength: 16, maxLength: 128 }),
  },
  { ...closed, $id: 'hive.entrance/hello@1' },
)
export type Hello = Static<typeof Hello>

export const DenyReason = Type.Enum(['not_enabled', 'version', 'policy'])
export type DenyReason = Static<typeof DenyReason>

/** 4. Entrance → client */
export const Welcome = Type.Object(
  {
    sessionId: Type.String({ minLength: 1 }),
    /** The hello continued the session it named in resumeFrom. */
    resumed: Type.Optional(Type.Boolean()),
    /** A JWT (EdDSA), 5 minutes: public operations and sign-in only. */
    anonToken: Type.String({ minLength: 1 }),
    granted: Type.Array(
      Type.Object(
        {
          capability: Capability,
          /** The newest version both the client and the app speak. */
          version: Type.String({ pattern: SEMVER }),
          limits: Type.Object({ rps: Type.Integer({ minimum: 1 }), payloadKb: Type.Integer({ minimum: 1 }) }, closed),
        },
        closed,
      ),
    ),
    denied: Type.Array(Type.Object({ capability: Capability, reason: DenyReason }, closed)),
    contract: Type.Object({ hash: Type.String({ pattern: '^[0-9a-f]{64}$' }), compatible: Type.Boolean(), minSdk: Type.String({ pattern: SEMVER }) }, closed),
    /** The frontend may show a captcha ahead of time. */
    threatLevel: ThreatLevel,
  },
  { ...closed, $id: 'hive.entrance/welcome@1' },
)
export type Welcome = Static<typeof Welcome>

/**
 * Why the entrance said no, and what the SDK does about it:
 * - bad_request: the hello breaks its schema; an error for the developer;
 * - unknown_app: wrong appId or key; an error for the developer, no retries;
 * - origin_denied: the origin, or the Telegram signature, is not the app's; an error for the developer;
 * - replay: this nonce was seen already; the SDK retries with a new one;
 * - upgrade_required (426): the SDK or the client is too old; show «обновите приложение»;
 * - challenge: threat level ≥ 1 or a suspicious source; show a captcha and retry with its answer;
 * - rate_limited (429): retry after retryAfter seconds.
 *
 * After the handshake (data, auth, calls):
 * - unauthorized (401): no token, an expired one or a wrong password; the SDK renews a token once;
 * - forbidden (403): the collection's rules do not let this person do that;
 * - not_found (404): no such collection or server function;
 * - conflict (409): a unique field already has this value;
 * - quota_exceeded (507): the app has used its storageGb; writes stop, reads and deletes go on; no retries;
 * - unavailable (503): the store or the function is down; the SDK retries like a network failure.
 */
export const ENTRANCE_ERRORS = ['bad_request', 'unknown_app', 'origin_denied', 'replay', 'upgrade_required', 'challenge', 'rate_limited', 'unauthorized', 'forbidden', 'not_found', 'conflict', 'quota_exceeded', 'unavailable'] as const
export const EntranceErrorCode = Type.Enum([...ENTRANCE_ERRORS])
export type EntranceErrorCode = (typeof ENTRANCE_ERRORS)[number]

export const ENTRANCE_STATUS: Record<EntranceErrorCode, number> = {
  bad_request: 400,
  unknown_app: 401,
  origin_denied: 403,
  replay: 409,
  upgrade_required: 426,
  challenge: 403,
  rate_limited: 429,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  quota_exceeded: 507,
  unavailable: 503,
}

export const EntranceError = Type.Object(
  {
    error: EntranceErrorCode,
    message: Type.String({ minLength: 1 }),
    minSdk: Type.Optional(Type.String({ pattern: SEMVER })),
    /** The capability no common version was found for. */
    capability: Type.Optional(Capability),
    retryAfter: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { ...closed, $id: 'hive.entrance/error@1' },
)
export type EntranceError = Static<typeof EntranceError>
