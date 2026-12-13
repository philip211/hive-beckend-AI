import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import type { AuthSession } from '@hive/contracts'
import { DataRefusal } from '@hive/data'

/**
 * Sign-up and sign-in for an app's people (the auth capability). They live in the app's own database
 * (data.hive_users, data.hive_sessions; @hive/data schema.ts), never in the hive's.
 *
 * - Passwords: scrypt (N 2^15, r 8, p 1) with a salt per person; only the hash is stored.
 * - The access token is short (security.tokens.accessTtl) and carries the person's id; the refresh token
 *   is long (refreshTtl), random, and stored only as its SHA-256. With rotateRefresh each refresh gives a
 *   new one and the old one stops working, so a stolen refresh token dies at its owner's next use.
 * - A wrong email and a wrong password are one answer, and both take the time of a hash.
 */

/** A store as pg's Pool and Client both are: one statement, its rows. */
export type Store = { query: <Row extends Record<string, unknown> = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<{ rows: Row[]; rowCount: number | null }> }

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }
const KEY_BYTES = 32

const derive = (password: string, salt: Buffer, params = SCRYPT) =>
  new Promise<Buffer>((resolve, reject) => scrypt(password.normalize('NFKC'), salt, KEY_BYTES, params, (error, key) => (error ? reject(error) : resolve(key))))

/** "scrypt$N$r$p$salt$hash", base64url parts: the parameters travel with the hash, so they can be raised later. */
export const hashPassword = async (password: string) => {
  const salt = randomBytes(16)
  const key = await derive(password, salt)
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$')
}

export const checkPassword = async (password: string, stored: string) => {
  const [scheme, N, r, p, salt, hash] = stored.split('$')
  if (scheme !== 'scrypt' || !salt || !hash) return false
  const expected = Buffer.from(hash, 'base64url')
  const key = await derive(password, Buffer.from(salt, 'base64url'), { N: Number(N), r: Number(r), p: Number(p), maxmem: SCRYPT.maxmem })
  return key.length === expected.length && timingSafeEqual(key, expected)
}

/** Spent on an unknown email, so it takes as long as a known one with a wrong password. */
const DUMMY_HASH = hashPassword('hive-dummy-password')

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')
const newRefreshToken = () => randomBytes(32).toString('base64url')

export type AuthSettings = { accessTtlS: number; refreshTtlS: number; rotateRefresh: boolean }
/** Signs the person's access token: the entrance's key, the app as audience. */
export type IssueAccess = (claims: { session: string; user: string }, ttlS: number) => string

const refuse = (code: ConstructorParameters<typeof DataRefusal>[0], message: string) => new DataRefusal(code, message)

const openSession = async (store: Store, user: { id: string; email: string }, settings: AuthSettings, issue: IssueAccess, now: number): Promise<AuthSession> => {
  const refreshToken = newRefreshToken()
  const { rows } = await store.query<{ id: string }>(
    'INSERT INTO data.hive_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3) RETURNING id',
    [user.id, tokenHash(refreshToken), new Date(now + settings.refreshTtlS * 1000)],
  )
  return { user, accessToken: issue({ session: rows[0]!.id, user: user.id }, settings.accessTtlS), refreshToken, expiresAt: now + settings.accessTtlS * 1000 }
}

export const signUp = async (store: Store, credentials: { email: string; password: string }, settings: AuthSettings, issue: IssueAccess, now = Date.now()) => {
  const hash = await hashPassword(credentials.password)
  try {
    const { rows } = await store.query<{ id: string; email: string }>('INSERT INTO data.hive_users (email, password_hash) VALUES ($1, $2) RETURNING id, email', [credentials.email.trim(), hash])
    return await openSession(store, rows[0]!, settings, issue, now)
  } catch (error) {
    if ((error as { code?: string }).code === '23505') throw refuse('conflict', 'этот email уже зарегистрирован: войдите')
    throw error
  }
}

export const signIn = async (store: Store, credentials: { email: string; password: string }, settings: AuthSettings, issue: IssueAccess, now = Date.now()) => {
  const { rows } = await store.query<{ id: string; email: string; password_hash: string }>('SELECT id, email, password_hash FROM data.hive_users WHERE lower(email) = lower($1)', [credentials.email.trim()])
  const user = rows[0]
  const ok = await checkPassword(credentials.password, user?.password_hash ?? (await DUMMY_HASH))
  if (!user || !ok) throw refuse('unauthorized', 'неверный email или пароль')
  return openSession(store, { id: user.id, email: user.email }, settings, issue, now)
}

/** A new access token for a live refresh token; with rotation, a new refresh token too and the old one is gone. */
export const refresh = async (store: Store, refreshToken: string, settings: AuthSettings, issue: IssueAccess, now = Date.now()): Promise<AuthSession> => {
  const { rows } = await store.query<{ id: string; user_id: string; email: string }>(
    'SELECT s.id, s.user_id, u.email FROM data.hive_sessions s JOIN data.hive_users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > $2',
    [tokenHash(refreshToken), new Date(now)],
  )
  const session = rows[0]
  if (!session) throw refuse('unauthorized', 'сессия истекла или завершена: войдите снова')
  const user = { id: session.user_id, email: session.email }
  if (!settings.rotateRefresh) {
    return { user, accessToken: issue({ session: session.id, user: user.id }, settings.accessTtlS), refreshToken, expiresAt: now + settings.accessTtlS * 1000 }
  }
  // Only one refresh can take the old token: a second one with the same token finds nothing to delete.
  const taken = await store.query('DELETE FROM data.hive_sessions WHERE id = $1', [session.id])
  if (!taken.rowCount) throw refuse('unauthorized', 'сессия истекла или завершена: войдите снова')
  return openSession(store, user, settings, issue, now)
}

export const signOut = async (store: Store, refreshToken: string) => {
  await store.query('DELETE FROM data.hive_sessions WHERE token_hash = $1', [tokenHash(refreshToken)])
}

/** Expired sessions, removed now and then. */
export const sweepSessions = (store: Store, now = Date.now()) => store.query('DELETE FROM data.hive_sessions WHERE expires_at <= $1', [new Date(now)])
