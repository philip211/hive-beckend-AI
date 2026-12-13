import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { setQuotaText } from './quotaConfig.ts'

const CONFIG = fileURLToPath(new URL('../../../hive.config.yaml', import.meta.url))
const text = readFileSync(CONFIG, 'utf8')
const rpsApp = { app: 'letok', field: 'rpsApp' as const, path: 'apps.letok.quotas.rpsApp' }
const lines = (value: string) => value.split(/\r?\n/)

describe('a quota written into hive.config.yaml', () => {
  it('changes only the number: comments and layout stay as a person wrote them', () => {
    const next = setQuotaText(text, rpsApp, 2000, 2400)
    if (!('text' in next)) throw new Error(next.problem)
    const before = lines(text)
    const changed = lines(next.text).filter((line, k) => line !== before[k])
    expect(changed).toHaveLength(1)
    expect(changed[0]).toContain('rpsApp: 2400')
    expect(lines(next.text)).toHaveLength(before.length)
  })

  it('refuses when the file no longer holds the value the plan was written for', () => {
    expect(setQuotaText(text, rpsApp, 1800, 2160)).toEqual({ problem: expect.stringContaining('файл меняли после плана') })
  })

  it('refuses a value that breaks the config rules', () => {
    const rpsUser = { app: 'letok', field: 'rpsUser' as const, path: 'apps.letok.quotas.rpsUser' }
    expect(setQuotaText(text, rpsUser, 10, 5000)).toEqual({ problem: expect.stringContaining('нарушает правила') })
  })

  it('refuses an app the file does not have', () => {
    expect(setQuotaText(text, { ...rpsApp, app: 'nobody', path: 'apps.nobody.quotas.rpsApp' }, 1, 2)).toEqual({ problem: expect.stringContaining('нет apps.nobody.quotas') })
  })
})
