import { Type, type Static, type TSchema } from 'typebox'
import { AppData, AppFiles, dataProblems } from './data.ts'

/**
 * hive.config.yaml: every threshold, limit and mechanism switch of one hive, kept in the repository.
 * Each bio-mechanism has its own flag, so it can be compared with the hive running without it.
 *
 * Who may change what: the queen may propose changes to `regulation` and `apps.*.quotas` (class B
 * plans); `security` and `queen` are changed by a person only.
 */

const DURATION = '^\\d+(ms|s|m|h|d)$'
const duration = () => Type.String({ pattern: DURATION })
const share = () => Type.Number({ minimum: 0, maximum: 1 })
const closed = { additionalProperties: false } as const

/** Milliseconds in a duration such as "250ms", "30s", "5m", "24h" or "365d". */
export const parseDuration = (value: string) => {
  const match = /^(\d+)(ms|s|m|h|d)$/.exec(value)
  if (!match) throw new Error(`"${value}" is not a duration`)
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 'ms' | 's' | 'm' | 'h' | 'd']
  return Number(match[1]) * unit
}

const mechanism = <Fields extends Record<string, TSchema>>(fields: Fields) =>
  Type.Object({ enabled: Type.Boolean(), ...fields }, closed)

/** A semver range of a capability version, e.g. "^1". */
const RANGE = '^[\\^~]?\\d+(\\.\\d+){0,2}$'

export const AppConfig = Type.Object(
  {
    /** How people call the app, e.g. "Мафия"; the id under `apps` is for machines. */
    title: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
    platforms: Type.Array(Type.Enum(['web', 'telegram', 'react-native', 'unity', 'server']), { minItems: 1 }),
    origins: Type.Array(Type.String({ pattern: '^https://[a-z0-9.-]+(:\\d+)?$' })),
    /**
     * Publishable keys (pk_…) the entrance accepts for this app. They only name the app, so they live here
     * in the open. Rotation: add the new key, ship frontends with it, then remove the old one.
     */
    publishableKeys: Type.Array(Type.String({ pattern: '^pk_[A-Za-z0-9_]{16,64}$' }), { minItems: 1 }),
    /**
     * For a Telegram mini app: the environment variable holding the bot token, which checks the signature
     * of initData. The token itself is a secret and never goes into this file.
     */
    telegramBotTokenEnv: Type.Optional(Type.String({ pattern: '^[A-Z][A-Z0-9_]*$' })),
    /** Capability → semver range the app is enabled for, e.g. data: "^1". */
    capabilities: Type.Object(
      {
        data: Type.Optional(Type.String({ pattern: RANGE })),
        stream: Type.Optional(Type.String({ pattern: RANGE })),
        ai: Type.Optional(Type.String({ pattern: RANGE })),
        files: Type.Optional(Type.String({ pattern: RANGE })),
        auth: Type.Optional(Type.String({ pattern: RANGE })),
      },
      { ...closed, minProperties: 1 },
    ),
    quotas: Type.Object(
      {
        rpsUser: Type.Integer({ minimum: 1 }),
        rpsApp: Type.Integer({ minimum: 1 }),
        storageGb: Type.Number({ exclusiveMinimum: 0 }),
        aiTokensPerDay: Type.Integer({ minimum: 0 }),
        /** Postgres connections the app may hold through PgBouncer; without it, a share of the budget by rpsApp. */
        dbConnections: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
      },
      closed,
    ),
    slo: Type.Object({ p95Ms: Type.Number({ exclusiveMinimum: 0 }), errorRate: share() }, closed),
    /** Collections the frontend reaches through the SDK (data.ts); needs the data capability. */
    data: Type.Optional(AppData),
    /** File buckets the frontend uploads to through the SDK (data.ts); needs the files capability. */
    files: Type.Optional(AppFiles),
  },
  closed,
)

export type AppConfig = Static<typeof AppConfig>

export const HiveConfig = Type.Object(
  {
    hive: Type.Object(
      {
        name: Type.String({ pattern: '^[a-z][a-z0-9-]*$' }),
        region: Type.String({ minLength: 1 }),
        /** A: one server; B: two sites. */
        stage: Type.Enum(['A', 'B']),
      },
      closed,
    ),
    security: Type.Object(
      {
        tls: Type.Object({ minVersion: Type.Enum(['1.2', '1.3']), hsts: Type.Boolean() }, closed),
        tokens: Type.Object({ accessTtl: duration(), refreshTtl: duration(), rotateRefresh: Type.Boolean() }, closed),
        cells: Type.Object({ mtls: Type.Boolean(), certTtl: duration(), runAsRoot: Type.Boolean(), readOnlyFs: Type.Boolean() }, closed),
        egress: Type.Object({ default: Type.Enum(['deny', 'allow']), blockPrivateRanges: Type.Boolean() }, closed),
        images: Type.Object({ requireSignature: Type.Boolean() }, closed),
        admin: Type.Object({ requireVpn: Type.Boolean(), requirePasskey: Type.Boolean() }, closed),
        threat: Type.Object(
          {
            /** The guard raises the level automatically up to this one. */
            autoRaiseTo: Type.Enum([1, 2, 3]),
            /** The guard lowers the level by itself only from this one; higher levels wait for a person. */
            autoLowerFrom: Type.Enum([1, 2, 3]),
          },
          closed,
        ),
        audit: Type.Object({ retention: duration(), immutableCopy: Type.Boolean() }, closed),
      },
      closed,
    ),
    regulation: Type.Object(
      {
        thresholds: mechanism({ spread: Type.Tuple([Type.Number({ exclusiveMinimum: 0 }), Type.Number({ exclusiveMinimum: 0 })]) }),
        dance: mechanism({ poolShare: share() }),
        tremble: mechanism({ handoffWaitMs: Type.Number({ exclusiveMinimum: 0 }), ttl: duration() }),
        homeostasis: mechanism({ ladder: Type.Array(Type.Enum(['cache', 'scale', 'degrade', 'shed']), { minItems: 1 }) }),
        winter: mechanism({ enterAt: Type.Object({ cpu: share(), budget: Type.Number({ minimum: 0 }) }, closed) }),
        hygiene: mechanism({ anomalySigma: Type.Number({ exclusiveMinimum: 0 }), minHistory: duration() }),
        hysteresis: Type.Object({ cooldown: duration(), maxChangePerPlan: share() }, closed),
        /**
         * The storage rules the queen proposes index plans by (ADR-0009): a filtered read slower than
         * slowReadMs on a table of at least minRowsForIndex rows is worth an index. What is slow depends
         * on the app, so it is a setting; without it the rules' defaults hold (100 ms, 10 000 rows).
         */
        storage: Type.Optional(Type.Object({ slowReadMs: Type.Number({ exclusiveMinimum: 0 }), minRowsForIndex: Type.Integer({ minimum: 0 }) }, closed)),
      },
      closed,
    ),
    queen: Type.Object(
      {
        enabled: Type.Boolean(),
        model: Type.Object({ primary: Type.String({ minLength: 1 }), fallback: Type.String({ minLength: 1 }) }, closed),
        cycle: duration(),
        maxPlansPerHour: Type.Integer({ minimum: 0 }),
        /** Earned autonomy: the class plans start at, and the forecast accuracy needed to keep it. */
        autonomy: Type.Object({ startAt: Type.Enum(['A', 'B', 'C']), minAccuracy: share() }, closed),
        heartbeat: Type.Object({ every: duration(), electAfter: duration() }, closed),
      },
      closed,
    ),
    apps: Type.Record(Type.String({ pattern: '^[a-z][a-z0-9_-]*$' }), AppConfig),
  },
  { ...closed, $id: 'hive.config@1' },
)
export type HiveConfig = Static<typeof HiveConfig>

/** Rules about values that a schema cannot check. */
export const configProblems = (config: HiveConfig) => {
  const problems: string[] = []
  const { threat, tokens } = config.security
  if (threat.autoLowerFrom > threat.autoRaiseTo) problems.push('security.threat.autoLowerFrom is above autoRaiseTo')
  if (parseDuration(tokens.accessTtl) >= parseDuration(tokens.refreshTtl)) problems.push('security.tokens.accessTtl must be shorter than refreshTtl')
  const [low, high] = config.regulation.thresholds.spread
  if (low > high) problems.push('regulation.thresholds.spread must go from low to high')
  if (parseDuration(config.queen.heartbeat.electAfter) < 2 * parseDuration(config.queen.heartbeat.every)) {
    problems.push('queen.heartbeat.electAfter must cover at least two heartbeats')
  }
  const keyOwners = new Map<string, string>()
  for (const [name, app] of Object.entries(config.apps)) {
    if (app.platforms.includes('web') && app.origins.length === 0) problems.push(`apps.${name}: a web app needs at least one origin`)
    if (app.platforms.includes('telegram') && !app.telegramBotTokenEnv) problems.push(`apps.${name}: a Telegram app needs telegramBotTokenEnv to check initData`)
    for (const key of app.publishableKeys) {
      const owner = keyOwners.get(key)
      if (owner) problems.push(`apps.${name}: publishable key ${key} already belongs to apps.${owner}`)
      keyOwners.set(key, name)
    }
    if (app.quotas.rpsUser > app.quotas.rpsApp) problems.push(`apps.${name}.quotas.rpsUser is above rpsApp`)
    if (app.data && !app.capabilities.data) problems.push(`apps.${name}: collections need the data capability`)
    if (app.data) problems.push(...dataProblems(name, app.data))
    if (app.files && !app.capabilities.files) problems.push(`apps.${name}: file buckets need the files capability`)
  }
  return problems
}

export type ConfigActor = 'human' | 'queen'

/**
 * Whether an actor may change a config path such as "regulation.tremble.handoffWaitMs" or
 * "apps.mafia.quotas.rpsApp". The queen is limited to regulation and app quotas; a person may change anything.
 */
export const mayChangeConfig = (actor: ConfigActor, path: string) => {
  if (actor === 'human') return true
  const [section, app, field] = path.split('.')
  if (section === 'regulation') return true
  return section === 'apps' && Boolean(app) && field === 'quotas'
}
