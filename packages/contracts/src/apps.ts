import { Type, type Static } from 'typebox'
import { AppConfig, HiveConfig } from './config.ts'

/**
 * GET /apps on hive.stream: the hive's applications as hive.config.yaml declares them, for the console's
 * projects, keys and connection wizard. Only what is safe to show: publishable keys are public by design,
 * a bot token appears as the name of its variable and whether that variable is set, never its value.
 */

const closed = { additionalProperties: false } as const

export const AppEntry = Type.Object(
  {
    /** The key under `apps` in hive.config.yaml, e.g. "mafia". */
    id: Type.String({ minLength: 1 }),
    ...AppConfig.properties,
    /** Whether the variable named by telegramBotTokenEnv is set where hive.stream runs. */
    telegramBotTokenSet: Type.Optional(Type.Boolean()),
  },
  closed,
)
export type AppEntry = Static<typeof AppEntry>

export const AppsReport = Type.Object(
  {
    generatedAt: Type.Number({ minimum: 0 }),
    /** Where the list comes from: the config file hive.stream read, or nothing it could read. */
    source: Type.Enum(['config', 'none']),
    /** The file, as hive.stream found it; absent when there is none. */
    path: Type.Optional(Type.String()),
    hive: Type.Optional(HiveConfig.properties.hive),
    apps: Type.Array(AppEntry),
    /** What is wrong with the file: schema problems and rule problems, one line each. Empty when it is sound. */
    problems: Type.Array(Type.String()),
  },
  { ...closed, $id: 'hive.apps@1' },
)
export type AppsReport = Static<typeof AppsReport>
