import { generateKeyPairSync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CATALOG, catalogProblems, negotiate, type Release } from './catalog.ts'
import { checkInitData, signInitData } from './telegram.ts'
import { jwks, loadSigningKey, signToken, verifyToken } from './tokens.ts'

const NOW = Date.parse('2027-03-01T12:00:00Z')

describe('catalog', () => {
  const data: Release[] = [
    { version: '1.0.0', releasedAt: '2026-01-01', retiresAt: '2027-01-01' },
    { version: '1.4.0', releasedAt: '2026-06-01' },
    { version: '2.0.0', releasedAt: '2026-06-01' },
    { version: '2.1.0', releasedAt: '2027-02-01' },
  ]

  it('keeps the promise of its own catalog', () => {
    expect(catalogProblems(CATALOG)).toEqual([])
  })

  it('finds versions retired too early or with nowhere to go', () => {
    expect(catalogProblems({ data: [{ version: '1.0.0', releasedAt: '2026-01-01', retiresAt: '2026-03-01' }, { version: '2.0.0', releasedAt: '2026-02-01' }] })).toEqual([
      'data@1.0.0 retires before 6 months of 2.0.0',
    ])
    expect(catalogProblems({ data: [{ version: '1.0.0', releasedAt: '2026-01-01', retiresAt: '2027-01-01' }] })).toEqual([
      'data@1.0.0 retires with no newer version to move to',
    ])
  })

  it('grants the newest version both sides speak', () => {
    expect(negotiate(data, '^1', '^1', NOW)).toEqual({ kind: 'granted', version: '1.4.0' })
    expect(negotiate(data, '^2', '^2', NOW)).toEqual({ kind: 'granted', version: '2.1.0' })
    expect(negotiate(data, '^2', '~2.0', NOW)).toEqual({ kind: 'granted', version: '2.0.0' })
  })

  it('denies what the app is not enabled for, or a version from the future', () => {
    expect(negotiate(data, '^1', undefined, NOW)).toEqual({ kind: 'denied', reason: 'not_enabled' })
    expect(negotiate(data, '^3', '^2', NOW)).toEqual({ kind: 'denied', reason: 'version' })
  })

  it('sends a client behind the hive to update', () => {
    expect(negotiate(data, '~1.0', '^1', NOW)).toEqual({ kind: 'upgrade' })
    // The app moved to v2: its old frontend asking for v1 is fixed only by an update.
    expect(negotiate(data, '^1', '^2', NOW)).toEqual({ kind: 'upgrade' })
    // Before the retirement date the old version is still served.
    expect(negotiate(data, '~1.0', '^1', Date.parse('2026-12-01'))).toEqual({ kind: 'granted', version: '1.0.0' })
  })
})

describe('tokens', () => {
  const key = loadSigningKey()
  const claims = { iss: 'hive:test', aud: 'letok', sub: 'session-1', scope: 'anon data@1.0.0' }

  it('reads its key from one line of a settings file, the PEM’s line breaks written as \\n', () => {
    const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const oneLine = pem.trim().replace(/\n/g, '\\n')
    expect(oneLine).not.toContain('\n')
    expect(loadSigningKey(oneLine).kid).toBe(loadSigningKey(pem).kid)
    expect(loadSigningKey(oneLine).ephemeral).toBe(false)
  })

  it('signs tokens that a cell can check with the published keys', () => {
    const token = signToken(key, claims, 300, NOW)
    const checked = verifyToken(token, jwks([key]), 'letok', NOW)
    expect(checked).toMatchObject({ ...claims, iat: NOW / 1000, exp: NOW / 1000 + 300 })
    expect(jwks([key]).keys[0]).toMatchObject({ kty: 'OKP', crv: 'Ed25519', kid: key.kid, alg: 'EdDSA' })
    expect(key.ephemeral).toBe(true)
  })

  it('refuses another app, an expired token, a foreign key and a forged payload', () => {
    const token = signToken(key, claims, 300, NOW)
    expect(verifyToken(token, jwks([key]), 'mafia', NOW)).toBeNull()
    expect(verifyToken(token, jwks([key]), 'letok', NOW + 301_000)).toBeNull()
    expect(verifyToken(token, jwks([loadSigningKey()]), 'letok', NOW)).toBeNull()
    const [header, , signature] = token.split('.')
    const forged = Buffer.from(JSON.stringify({ ...claims, scope: 'admin', exp: NOW / 1000 + 300 })).toString('base64url')
    expect(verifyToken(`${header}.${forged}.${signature}`, jwks([key]), 'letok', NOW)).toBeNull()
    expect(verifyToken('not a token', jwks([key]), 'letok', NOW)).toBeNull()
  })

  it('loads a configured Ed25519 key with a stable id and refuses other kinds', () => {
    const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const loaded = loadSigningKey(pem)
    expect(loaded.ephemeral).toBe(false)
    expect(loadSigningKey(pem).kid).toBe(loaded.kid)
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() => loadSigningKey(rsa)).toThrow(/Ed25519/)
  })
})

describe('Telegram initData', () => {
  const bot = '123456:test-bot-token'
  const fields = { auth_date: String(NOW / 1000 - 60), query_id: 'AAH', user: JSON.stringify({ id: 42, first_name: 'Пчела' }) }

  it('accepts data signed with the bot token and reads the user', () => {
    expect(checkInitData(signInitData(fields, bot), bot, NOW)).toEqual({ ok: true, userId: 42 })
  })

  it('refuses another bot, an edited field, a missing hash and stale data', () => {
    expect(checkInitData(signInitData(fields, bot), '999:other', NOW)).toMatchObject({ ok: false })
    const edited = new URLSearchParams(signInitData(fields, bot))
    edited.set('user', JSON.stringify({ id: 1 }))
    expect(checkInitData(edited.toString(), bot, NOW)).toEqual({ ok: false, reason: 'signature does not match' })
    expect(checkInitData('auth_date=1', bot, NOW)).toEqual({ ok: false, reason: 'no hash' })
    expect(checkInitData(signInitData(fields, bot), bot, NOW + 2 * 86_400_000)).toEqual({ ok: false, reason: 'initData is too old' })
  })
})
