import type { AppConfig } from '@hive/contracts'
import type { BackendPlan } from './plan.ts'

/**
 * The app's entry for hive.config.yaml, as the console's connection wizard and `hive app create` write it.
 * Pure functions, so the entry can be checked against the same schema and rules the hive applies to the file.
 */

export type WizardPlatform = 'web' | 'mobile' | 'telegram' | 'unity' | 'server'

/** The wizard's platforms in the names of the config and the entrance. */
export const CONFIG_PLATFORM: Record<WizardPlatform, AppConfig['platforms'][number]> = {
  web: 'web',
  mobile: 'react-native',
  telegram: 'telegram',
  unity: 'unity',
  server: 'server',
}

const LATIN: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o',
  п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
}

/** The id under `apps` from a name a person typed: «Рецепты» → "retsepty". Lowercase latin, digits and dashes. */
export const appIdFrom = (name: string) => {
  const latin = [...name.toLowerCase()].map((char) => LATIN[char] ?? char).join('')
  const id = latin.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return /^[a-z]/.test(id) ? id : `app-${id}`.replace(/-+$/, '')
}

export const APP_ID = /^[a-z][a-z0-9_-]*$/

/** What the app may ask the entrance for, from what the scan found in its code. */
export const capabilitiesFrom = (plan: BackendPlan | null): AppConfig['capabilities'] => {
  const kinds = new Set(plan?.lines.map((line) => line.kind) ?? [])
  return {
    data: '^1',
    ...(kinds.has('realtime') ? { stream: '^1' } : {}),
    ...(kinds.has('auth') ? { auth: '^1' } : {}),
    ...(kinds.has('bucket') ? { files: '^1' } : {}),
  }
}

/** A development key in the format the entrance accepts. */
export const newDevKey = (random: (bytes: number) => Uint8Array = (bytes) => crypto.getRandomValues(new Uint8Array(bytes))) => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  return `pk_dev_${Array.from(random(20), (byte) => alphabet[byte % alphabet.length]).join('')}`
}

/** A domain as a person types it: "recipes.example.com", maybe with https:// or a trailing slash. */
export const originOf = (domain: string) => {
  const host = domain.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase()
  return /^[a-z0-9.-]+(:\d+)?$/.test(host) && host.includes('.') ? `https://${host}` : null
}

export type EntryInput = { id: string; title: string; platform: WizardPlatform; domain: string; key: string; plan: BackendPlan | null }

/** Starting quotas: small, so a new app cannot crowd the hive out before anyone has looked at it. */
const START_QUOTAS: AppConfig['quotas'] = { rpsUser: 10, rpsApp: 500, storageGb: 1, aiTokensPerDay: 0 }
const START_SLO: AppConfig['slo'] = { p95Ms: 200, errorRate: 0.001 }

export const configEntry = ({ id, title, platform, domain, key, plan }: EntryInput): AppConfig => {
  const configPlatform = CONFIG_PLATFORM[platform]
  const origin = originOf(domain)
  const needsOrigin = configPlatform === 'web' || configPlatform === 'telegram'
  return {
    title: title.trim() || id,
    platforms: [configPlatform],
    origins: needsOrigin && origin ? [origin] : [],
    publishableKeys: [key],
    ...(configPlatform === 'telegram' ? { telegramBotTokenEnv: `HIVE_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_BOT_TOKEN` } : {}),
    capabilities: capabilitiesFrom(plan),
    quotas: START_QUOTAS,
    slo: START_SLO,
  }
}

const inline = (record: Record<string, string | number>) =>
  `{ ${Object.entries(record)
    .map(([key, value]) => `${key}: ${typeof value === 'string' ? JSON.stringify(value) : value}`)
    .join(', ')} }`

/** The entry as lines to paste under `apps:` in hive.config.yaml, in the file's own style. */
export const entryYaml = (id: string, entry: AppConfig) =>
  [
    `  ${id}:`,
    entry.title ? `    title: ${entry.title}` : null,
    `    platforms: [${entry.platforms.join(', ')}]`,
    `    origins: [${entry.origins.map((origin) => JSON.stringify(origin)).join(', ')}]`,
    `    publishableKeys: [${entry.publishableKeys.join(', ')}]`,
    entry.telegramBotTokenEnv ? `    telegramBotTokenEnv: ${entry.telegramBotTokenEnv}` : null,
    `    capabilities: ${inline(entry.capabilities as Record<string, string>)}`,
    `    quotas: ${inline(entry.quotas)}`,
    `    slo: ${inline(entry.slo)}`,
  ]
    .filter((line) => line !== null)
    .join('\n')

/** The SDK call the frontend makes, with what the entry allows it to ask for. */
export const sdkSnippet = (id: string, entry: AppConfig, entranceUrl: string) => {
  const wants = Object.entries(entry.capabilities).map(([capability, range]) => `'${capability}@${range}'`)
  if (entry.platforms[0] === 'unity') {
    return `// Клиента для Unity ещё нет: рукопожатие — POST ${entranceUrl}/v1/hello\n// с appId "${id}" и ключом ${entry.publishableKeys[0]}, схема Hello — в packages/contracts.`
  }
  return [
    `import { createHive } from '@hive/client'`,
    '',
    `// Рукопожатие — при первом запросе. Типы коллекций и хэш контракта: npm run hive -- codegen ${id} --out src/hive.gen.ts`,
    `export const hive = createHive({`,
    `  url: '${entranceUrl}',`,
    `  appId: '${id}',`,
    `  publishableKey: '${entry.publishableKeys[0]}',`,
    `  platform: '${entry.platforms[0]}',`,
    `  appVersion: '1.0.0',`,
    `  wants: [${wants.join(', ')}],`,
    `})`,
    '',
    `// const stop = hive.data('коллекция').where({ ... }).live((rows) => …)`,
  ].join('\n')
}
