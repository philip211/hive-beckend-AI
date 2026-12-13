import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cellSource } from './bus.ts'
import { configProblems, mayChangeConfig, parseDuration, type HiveConfig } from './config.ts'
import { cellName, manifestProblems, widensRights, type CellManifest } from './manifest.ts'
import { effectiveRisk, planRisk, QUORUM_STEPS, type PlanOp } from './plan.ts'
import { createSignalField, signalWeight, Tremble } from './signals.ts'
import { compileCheck } from './validate.ts'
import { CellManifest as ManifestSchema, HiveConfig as ConfigSchema } from './index.ts'

const manifest: CellManifest = {
  apiVersion: 'hive/v1',
  kind: 'Cell',
  id: 'letok.orders.v1',
  template: { name: 'node-cell', version: '0.1.0', digest: `sha256:${'a'.repeat(64)}` },
  app: 'letok',
  role: 'data',
  class: 'core',
  provides: [{ capability: 'data.orders', version: '1.0.0', input: {}, output: {}, idempotent: false }],
  consumes: [],
  emits: [{ subject: 'app.letok.orders.created.v1', schema: 'letok.orders.created@1' }],
  data: { tables: [{ name: 'orders', access: 'rw' }], personalData: true },
  egress: [],
  resources: { cpu: '250m', memory: '256Mi', maxInstances: 4, minInstances: 1 },
  slo: { p95Ms: 150, errorRate: 0.001 },
  threshold: { min: 0.3, max: 0.8 },
}

describe('signal decay', () => {
  const at = (ms: number) => new Date(ms).toISOString()

  it('fades as intensity · e^(−t/τ) with τ = ttl/3, and drops at ttl', () => {
    const signal = { time: at(0), ttlms: 30_000, intensity: 1 }
    expect(signalWeight(signal, 0)).toBe(1)
    expect(signalWeight(signal, 10_000)).toBeCloseTo(Math.exp(-1), 6)
    expect(signalWeight(signal, 29_999)).toBeCloseTo(0.05, 2)
    expect(signalWeight(signal, 30_000)).toBe(0)
  })

  it('lets a repeat from the same instance replace its signal instead of adding up', () => {
    const field = createSignalField()
    const noisy = cellSource('letok', 'orders', 'a1')
    for (let second = 0; second < 10; second += 1) field.observe(Tremble.create({ handoffWaitMs: 900, limitMs: 250 }, { source: noisy, intensity: 1, now: second * 1000 }))
    field.observe(Tremble.create({ handoffWaitMs: 400, limitMs: 250 }, { source: cellSource('letok', 'orders', 'b2'), intensity: 0.5, now: 9_000 }))
    expect(field.size()).toBe(2)
    expect(field.total('hive.sig.tremble', 9_000)).toBeCloseTo(1.5, 6)
    expect(field.weights('hive.sig.tremble', 9_000)[0].source).toBe(noisy)
    expect(field.total('hive.sig.tremble', 40_000)).toBe(0)
    expect(field.size()).toBe(0)
  })
})

describe('manifest hive/v1', () => {
  it('passes a sound manifest and names the cell from its id', () => {
    expect(compileCheck(ManifestSchema)(manifest)).toBeNull()
    expect(manifestProblems(manifest)).toEqual([])
    expect(cellName(manifest)).toBe('orders')
  })

  it('refuses topics of other cells, a foreign id and an ai cell without a budget', () => {
    const problems = manifestProblems({
      ...manifest,
      id: 'mafia.orders.v1',
      role: 'ai',
      emits: [{ subject: 'app.letok.payments.paid.v1', schema: 'x@1' }],
    })
    expect(problems.join('\n')).toMatch(/does not start with its app/)
    expect(problems.join('\n')).toMatch(/publishes only app\.letok\.orders/)
    expect(problems.join('\n')).toMatch(/budget/)
  })

  it('tells a change that widens rights from one that does not', () => {
    expect(widensRights(manifest, { ...manifest, resources: { ...manifest.resources, maxInstances: 2 } })).toBe(false)
    expect(widensRights(manifest, { ...manifest, egress: ['api.stripe.com'] })).toBe(true)
    expect(widensRights(manifest, { ...manifest, data: { ...manifest.data, tables: [...manifest.data.tables, { name: 'users', access: 'r' }] } })).toBe(true)
  })
})

describe('plans', () => {
  const op = (name: PlanOp['op']): PlanOp => ({ op: name, target: 'letok.orders', params: {} })

  it('takes the class from the operations, not from the queen', () => {
    expect(planRisk({ risk: 'A', ops: [op('scale-instances')] })).toBe('A')
    expect(planRisk({ risk: 'A', ops: [op('scale-instances'), op('expand-manifest')] })).toBe('C')
    expect(planRisk({ risk: 'B', ops: [op('add-index')] })).toBe('B')
  })

  it('gives storage changes less autonomy the harder they are to undo (ADR-0009)', () => {
    expect(planRisk({ risk: 'A', ops: [op('set-cache')] })).toBe('A')
    expect(planRisk({ risk: 'A', ops: [op('add-index')] })).toBe('B')
    expect(planRisk({ risk: 'A', ops: [op('revert-expand')] })).toBe('B')
    expect(planRisk({ risk: 'A', ops: [op('partition-table')] })).toBe('C')
    expect(planRisk({ risk: 'A', ops: [op('promote-jsonb-field')] })).toBe('C')
  })

  it('treats every plan one class stricter while the queen forecasts badly', () => {
    expect(effectiveRisk({ risk: 'A', ops: [op('scale-instances')] }, 0.9, 0.8)).toBe('A')
    expect(effectiveRisk({ risk: 'A', ops: [op('scale-instances')] }, 0.6, 0.8)).toBe('B')
    expect(effectiveRisk({ risk: 'B', ops: [op('create-cell')] }, 0.6, 0.8)).toBe('C')
    expect(QUORUM_STEPS.C.at(-1)).toBe('human')
  })
})

describe('hive.config.yaml', () => {
  it('reads durations', () => {
    expect(parseDuration('250ms')).toBe(250)
    expect(parseDuration('15m')).toBe(900_000)
    expect(() => parseDuration('soon')).toThrow()
  })

  it('lets the queen touch only regulation and app quotas', () => {
    expect(mayChangeConfig('queen', 'regulation.tremble.handoffWaitMs')).toBe(true)
    expect(mayChangeConfig('queen', 'apps.letok.quotas.rpsApp')).toBe(true)
    expect(mayChangeConfig('queen', 'apps.letok.origins')).toBe(false)
    expect(mayChangeConfig('queen', 'security.tokens.accessTtl')).toBe(false)
    expect(mayChangeConfig('queen', 'queen.autonomy.minAccuracy')).toBe(false)
    expect(mayChangeConfig('human', 'security.tokens.accessTtl')).toBe(true)
  })

  it('accepts the example config of the repository as JSON-compatible data', async () => {
    const { parse } = await import('yaml')
    const config = parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'hive.config.yaml'), 'utf8')) as HiveConfig
    expect(compileCheck(ConfigSchema, 'config')(config)).toBeNull()
    expect(configProblems(config)).toEqual([])
    expect(configProblems({ ...config, security: { ...config.security, tokens: { ...config.security.tokens, accessTtl: '60d' } } })).toEqual([
      'security.tokens.accessTtl must be shorter than refreshTtl',
    ])
  })

  it('wants a bot token for Telegram apps and one owner per publishable key', async () => {
    const { parse } = await import('yaml')
    const config = parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'hive.config.yaml'), 'utf8')) as HiveConfig
    const { telegramBotTokenEnv: _, ...letok } = config.apps.letok
    expect(configProblems({ ...config, apps: { ...config.apps, letok } })).toEqual(['apps.letok: a Telegram app needs telegramBotTokenEnv to check initData'])
    const shared = { ...config.apps.mafia, publishableKeys: config.apps.letok.publishableKeys }
    expect(configProblems({ ...config, apps: { ...config.apps, mafia: shared } })).toHaveLength(1)
  })
})
