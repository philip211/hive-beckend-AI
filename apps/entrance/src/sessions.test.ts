import { randomBytes } from 'node:crypto'
import { SDK_VERSION } from '@hive/client'
import { EntranceClients, type HiveConfig, type Welcome } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { afterEach, describe, expect, it } from 'vitest'
import { createEntrance, HELLO_PATH, type Entrance } from './entrance.ts'
import { createMemorySessions, RESUME_WITHIN_MS } from './sessions.ts'

/**
 * Sessions and the compatibility guard through the entrance: a renewal continues its session, an older
 * frontend is told it is compatible while nothing it uses changed, and the report says which version
 * a change of the declaration breaks.
 */

const ORIGIN = 'https://letok.example.com'
const KEY = 'pk_test_letok_0123456789'
const checkClients = compileCheck(EntranceClients, 'clients')

const recipes = (fields: Record<string, unknown>) => ({ data: { collections: { recipes: { fields, read: 'public', write: 'signed-in', live: true } } } })

const letok = (data: Record<string, unknown>) =>
  ({
    platforms: ['web', 'telegram'],
    origins: [ORIGIN],
    publishableKeys: [KEY],
    capabilities: { data: '^1' },
    quotas: { rpsUser: 10, rpsApp: 2000, storageGb: 5, aiTokensPerDay: 0 },
    slo: { p95Ms: 150, errorRate: 0.001 },
    ...data,
  }) as unknown as HiveConfig['apps'][string]

const V1 = recipes({ title: { type: 'text' }, rating: { type: 'integer', optional: true } })

let running: Entrance[] = []
afterEach(async () => {
  await Promise.all(running.map((entrance) => entrance.close()))
  running = []
})

const start = async (initial = V1) => {
  let clock = Date.parse('2026-12-09T20:00:00.000Z')
  let apps = { letok: letok(initial) }
  const entrance = await createEntrance({ port: 0, config: () => ({ hive: { name: 'test' }, apps }) as never, sessions: createMemorySessions(), now: () => clock })
  running.push(entrance)
  const url = `http://127.0.0.1:${entrance.port}`
  const hello = async (client: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const response = await fetch(`${url}${HELLO_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN },
      body: JSON.stringify({
        appId: 'letok',
        publishableKey: KEY,
        client: { platform: 'web', sdkVersion: SDK_VERSION, appVersion: '1.3.0', ...client },
        wants: [{ capability: 'data', range: '^1' }],
        nonce: randomBytes(16).toString('hex'),
        ...extra,
      }),
    })
    return { status: response.status, body: (await response.json()) as Welcome & { error?: string } }
  }
  return {
    entrance,
    hello,
    later: (ms: number) => void (clock += ms),
    declare: (data: Record<string, unknown>) => void (apps = { letok: letok(data) }),
  }
}

describe('sessions', () => {
  it('a renewal with resumeFrom continues the session; another platform, or a day of silence, starts a new one', async () => {
    const { hello, later } = await start()
    const first = (await hello()).body
    expect(first.resumed).toBeUndefined()
    const renewed = (await hello({}, { resumeFrom: first.sessionId })).body
    expect(renewed).toMatchObject({ sessionId: first.sessionId, resumed: true })
    const telegram = (await hello({ platform: 'web' }, { resumeFrom: '00000000-0000-4000-8000-000000000000' })).body
    expect(telegram.sessionId).not.toBe(first.sessionId)
    later(RESUME_WITHIN_MS + 1)
    const tomorrow = (await hello({}, { resumeFrom: first.sessionId })).body
    expect(tomorrow.sessionId).not.toBe(first.sessionId)
    expect(tomorrow.resumed).toBeUndefined()
  })
})

describe('the compatibility guard', () => {
  it('keeps an older frontend compatible while the change only adds, and says when it breaks it', async () => {
    const { hello, declare } = await start()
    const built = (await hello()).body.contract.hash
    declare(recipes({ title: { type: 'text' }, rating: { type: 'integer', optional: true }, notes: { type: 'text', optional: true } }))
    const added = (await hello({ contractHash: built })).body.contract
    expect(added.hash).not.toBe(built)
    expect(added.compatible).toBe(true)
    declare(recipes({ title: { type: 'text' } }))
    expect((await hello({ contractHash: built })).body.contract.compatible).toBe(false)
  })

  it('reports each app’s clients: hellos, resumes, refusals, and the versions a change breaks', async () => {
    const { entrance, hello, declare } = await start()
    const old = (await hello({ appVersion: '1.3.0' })).body
    await hello({ appVersion: '1.3.0', contractHash: old.contract.hash }, { resumeFrom: old.sessionId })
    declare(recipes({ title: { type: 'text' }, rating: { type: 'integer', optional: true }, cookMinutes: { type: 'integer' } }))
    const fresh = (await hello({ appVersion: '1.4.0' })).body
    await hello({ appVersion: '1.4.0', contractHash: fresh.contract.hash })
    expect((await hello({ platform: 'unity' })).status).toBe(403)

    const [report] = await entrance.clients()
    expect(checkClients(report)).toBeNull()
    expect(report).toMatchObject({ app: 'letok', hellos: 4, resumed: 1, refused: { origin_denied: 1 }, active: 3, sessions: 3, contract: fresh.contract.hash })
    const broken = report.versions.find((version) => version.appVersion === '1.3.0' && version.contractHash === old.contract.hash)
    expect(broken).toMatchObject({ status: 'breaks', sessions: 1, breaks: ['новое обязательное поле cookMinutes: старые клиенты его не пишут'] })
    expect(report.versions.find((version) => version.appVersion === '1.4.0' && version.contractHash)).toMatchObject({ status: 'current', breaks: [] })
    expect(report.versions[0].status).toBe('breaks')

    const [next] = await entrance.clients()
    expect(next).toMatchObject({ hellos: 0, resumed: 0, refused: {}, sessions: 3 })
  })
})
