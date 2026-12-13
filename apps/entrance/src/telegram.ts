import { createHmac, timingSafeEqual } from 'node:crypto'

/**
 * Telegram mini apps prove where they run with initData, signed by Telegram with the bot's token
 * (core.telegram.org/bots/webapps, «Validating data received via the Mini App"):
 * - the data-check-string is every field except `hash`, sorted, as key=value, joined by line feeds;
 * - the secret key is HMAC-SHA256 of the bot token, keyed with the string "WebAppData";
 * - `hash` must be the hex HMAC-SHA256 of the data-check-string with that secret key.
 * auth_date says when the mini app opened; older data is refused, so a stolen initData does not last.
 */

/** How old initData may be. A day: a mini app left open overnight still reconnects in the morning. */
export const INIT_DATA_MAX_AGE_S = 24 * 60 * 60

export type InitDataCheck = { ok: true; userId?: number } | { ok: false; reason: string }

export const checkInitData = (initData: string, botToken: string, now = Date.now(), maxAgeS = INIT_DATA_MAX_AGE_S): InitDataCheck => {
  const params = new URLSearchParams(initData)
  const hash = params.get('hash')
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return { ok: false, reason: 'no hash' }
  const fields = [...params.entries()].filter(([key]) => key !== 'hash').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const dataCheckString = fields.map(([key, value]) => `${key}=${value}`).join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const expected = createHmac('sha256', secret).update(dataCheckString).digest()
  if (!timingSafeEqual(expected, Buffer.from(hash, 'hex'))) return { ok: false, reason: 'signature does not match' }
  const authDate = Number(params.get('auth_date'))
  if (!Number.isFinite(authDate) || now / 1000 - authDate > maxAgeS) return { ok: false, reason: 'initData is too old' }
  try {
    const user = JSON.parse(params.get('user') ?? 'null') as { id?: unknown } | null
    return typeof user?.id === 'number' ? { ok: true, userId: user.id } : { ok: true }
  } catch {
    return { ok: true }
  }
}

/** Signs initData the way Telegram does; for tests and a local mini app without Telegram. */
export const signInitData = (fields: Record<string, string>, botToken: string) => {
  const dataCheckString = Object.entries(fields)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const hash = createHmac('sha256', secret).update(dataCheckString).digest('hex')
  return new URLSearchParams({ ...fields, hash }).toString()
}
