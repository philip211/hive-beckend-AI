import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { AppConfig, configProblems, type HiveConfig } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { buildPlan } from '@hive/scan/plan'
import type { ScanResult } from '@hive/scan/model'
import sample from '@hive/scan/fixtures/recipes-app.scan.json'
import { appIdFrom, capabilitiesFrom, configEntry, entryYaml, newDevKey, originOf, sdkSnippet } from './connectEntry'

const checkApp = compileCheck(AppConfig, 'app')
const plan = buildPlan(sample as unknown as ScanResult)
const fixed = (bytes: number) => Uint8Array.from({ length: bytes }, (_, index) => index * 7)

describe('the entry the connection wizard writes', () => {
  it('makes an id the config accepts from any name', () => {
    expect(appIdFrom('Рецепты')).toBe('retsepty')
    expect(appIdFrom('SUSHIPAK-OS')).toBe('sushipak-os')
    expect(appIdFrom('  Мой магазин 2  ')).toBe('moy-magazin-2')
    expect(appIdFrom('2048')).toBe('app-2048')
  })

  it('reads the domain the way people type it', () => {
    expect(originOf('recipes.example.com')).toBe('https://recipes.example.com')
    expect(originOf('https://Recipes.example.com/app')).toBe('https://recipes.example.com')
    expect(originOf('localhost')).toBeNull()
  })

  it('asks only for what the scan found', () => {
    expect(capabilitiesFrom(null)).toEqual({ data: '^1' })
    expect(capabilitiesFrom(plan)).toMatchObject({ data: '^1', stream: '^1', auth: '^1', files: '^1' })
  })

  it('writes YAML that parses back into an entry the hive accepts, next to the apps already there', () => {
    for (const platform of ['web', 'mobile', 'telegram', 'unity', 'server'] as const) {
      const key = newDevKey(fixed)
      const entry = configEntry({ id: 'retsepty', title: 'Рецепты', platform, domain: 'recipes.example.com', key, plan })
      const parsed = (parse(`apps:\n${entryYaml('retsepty', entry)}`) as { apps: Record<string, unknown> }).apps.retsepty
      expect(parsed).toEqual(entry)
      expect(checkApp(parsed)).toBeNull()
      const config = { security: { threat: { autoLowerFrom: 1, autoRaiseTo: 3 }, tokens: { accessTtl: '15m', refreshTtl: '30d' } }, regulation: { thresholds: { spread: [0.5, 2] } }, queen: { heartbeat: { every: '5s', electAfter: '15s' } }, apps: { retsepty: parsed } } as unknown as HiveConfig
      expect(configProblems(config)).toEqual([])
    }
  })

  it('gives the frontend a call with every required option', () => {
    const entry = configEntry({ id: 'retsepty', title: 'Рецепты', platform: 'web', domain: 'recipes.example.com', key: 'pk_dev_abcdefghijklmnopqrst', plan: null })
    const snippet = sdkSnippet('retsepty', entry, 'http://127.0.0.1:8080')
    for (const part of ["url: 'http://127.0.0.1:8080'", "appId: 'retsepty'", "publishableKey: 'pk_dev_abcdefghijklmnopqrst'", "platform: 'web'", 'appVersion:', "wants: ['data@^1']", 'createHive(', 'codegen retsepty']) {
      expect(snippet).toContain(part)
    }
  })
})
