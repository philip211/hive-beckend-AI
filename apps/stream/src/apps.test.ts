import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkAppsReport } from '@hive/contracts/validate'
import { buildAppsReport } from './apps.ts'

const repositoryConfig = readFileSync(join(import.meta.dirname, '..', '..', '..', 'hive.config.yaml'), 'utf8')

describe('the /apps report', () => {
  it('lists the apps of the repository config, and matches its schema', () => {
    const report = buildAppsReport(repositoryConfig, 'hive.config.yaml', {}, 1)
    expect(checkAppsReport(report)).toBeNull()
    expect(report.problems).toEqual([])
    expect(report.apps.map((app) => [app.id, app.title])).toEqual([
      ['letok', 'Леток'],
      ['mafia', 'Мафия'],
    ])
  })

  it('says whether a bot token is set, never what it is', () => {
    const report = buildAppsReport(repositoryConfig, 'hive.config.yaml', { HIVE_MAFIA_BOT_TOKEN: 'secret-value' })
    const mafia = report.apps.find((app) => app.id === 'mafia')
    expect(mafia).toMatchObject({ telegramBotTokenEnv: 'HIVE_MAFIA_BOT_TOKEN', telegramBotTokenSet: true })
    expect(report.apps.find((app) => app.id === 'letok')?.telegramBotTokenSet).toBe(false)
    expect(JSON.stringify(report)).not.toContain('secret-value')
  })

  it('reports a missing file, broken YAML and broken rules as problems', () => {
    expect(buildAppsReport(null, 'nowhere.yaml', {})).toMatchObject({ source: 'none', apps: [], problems: ['nowhere.yaml не найден'] })
    expect(buildAppsReport('apps: [', 'x.yaml', {}).problems[0]).toMatch(/YAML/)
    const shared = repositoryConfig.replace('pk_dev_mafia_8d2e6b1f0a', 'pk_dev_letok_4f9a1c7e2b')
    expect(buildAppsReport(shared, 'x.yaml', {}).problems).toEqual(['apps.mafia: publishable key pk_dev_letok_4f9a1c7e2b already belongs to apps.letok'])
  })

  it('lists no apps from a file that breaks its schema, only what is wrong', () => {
    const report = buildAppsReport(repositoryConfig.replace('stage: A', 'stage: Z'), 'x.yaml', {})
    expect(report.apps).toEqual([])
    expect(report.problems.join(' ')).toMatch(/stage/)
    expect(checkAppsReport(report)).toBeNull()
  })
})
