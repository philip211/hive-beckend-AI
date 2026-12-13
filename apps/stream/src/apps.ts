import { configProblems, HiveConfig, type AppsReport } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { parse } from 'yaml'

const configCheck = compileCheck(HiveConfig, 'config')

/**
 * The /apps report from the text of hive.config.yaml. Pure: the caller reads the file (every request, so an
 * edit shows up without a restart) and passes what is in the environment.
 *
 * A file that breaks its schema still lists the apps it can, with the problems beside them: the console
 * shows what is wrong instead of an empty page.
 */
export const buildAppsReport = (text: string | null, path: string, env: Record<string, string | undefined>, now = Date.now()): AppsReport => {
  if (text === null) return { generatedAt: now, source: 'none', apps: [], problems: [`${path} не найден`] }
  let config: HiveConfig
  try {
    config = parse(text) as HiveConfig
  } catch (error) {
    return { generatedAt: now, source: 'config', path, apps: [], problems: [`не читается как YAML: ${(error as Error).message.split('\n')[0]}`] }
  }
  const schemaProblem = configCheck(config)
  const problems = schemaProblem ? schemaProblem.split('; ') : configProblems(config)
  const apps = Object.entries(config?.apps ?? {}).map(([id, app]) => ({
    id,
    ...app,
    ...(app.telegramBotTokenEnv ? { telegramBotTokenSet: !!env[app.telegramBotTokenEnv] } : {}),
  }))
  if (schemaProblem) return { generatedAt: now, source: 'config', path, apps: [], problems }
  return { generatedAt: now, source: 'config', path, hive: config.hive, apps, problems }
}
