import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify, type KeyObject } from 'node:crypto'

/**
 * Tokens of the entrance: JWTs signed with Ed25519 (EdDSA), as the spec's security model says. Cells check
 * them against the public keys the entrance serves at /.well-known/jwks.json, never against a shared secret.
 */

export type TokenClaims = {
  iss: string
  /** The app the token is for; a token of another app is not accepted. */
  aud: string
  /** The session: the handshake's, or once signed in the person's session. */
  sub: string
  /** The signed-in person's id; absent on the handshake's anonymous token. */
  uid?: string
  scope: string
  iat: number
  exp: number
  jti: string
}

export type SigningKey = { kid: string; privateKey: KeyObject; publicKey: KeyObject; ephemeral: boolean }

const base64url = (data: Buffer | string) => Buffer.from(data).toString('base64url')

/** The key id: the start of the public key's hash, so a rotated key gets a new id by itself. */
const kidOf = (publicKey: KeyObject) => createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16)

/**
 * The signing key from a PKCS#8 PEM (HIVE_ENTRANCE_KEY), or a fresh one for development. A fresh key
 * dies with the process, and every token it signed with it.
 */
export const loadSigningKey = (pem?: string): SigningKey => {
  if (pem) {
    // a file of environment settings (systemd's EnvironmentFile) holds one line per value: the PEM's line
    // breaks come written as \n there
    const privateKey = createPrivateKey(pem.includes('\n') ? pem : pem.replace(/\\n/g, '\n'))
    if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('HIVE_ENTRANCE_KEY must be an Ed25519 private key')
    const publicKey = createPublicKey(privateKey)
    return { kid: kidOf(publicKey), privateKey, publicKey, ephemeral: false }
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { kid: kidOf(publicKey), privateKey, publicKey, ephemeral: true }
}

export const signToken = (key: SigningKey, claims: Omit<TokenClaims, 'iat' | 'exp' | 'jti'>, ttlSeconds: number, now = Date.now()): string => {
  const iat = Math.floor(now / 1000)
  const header = base64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT', kid: key.kid }))
  const payload = base64url(JSON.stringify({ ...claims, iat, exp: iat + ttlSeconds, jti: randomUUID() }))
  const signature = sign(null, Buffer.from(`${header}.${payload}`), key.privateKey)
  return `${header}.${payload}.${base64url(signature)}`
}

export type Jwk = { kty: string; crv: string; x: string; kid: string; alg: 'EdDSA'; use: 'sig' }

/** The public half, as a JSON Web Key Set. */
export const jwks = (keys: SigningKey[]): { keys: Jwk[] } => ({
  keys: keys.map((key) => {
    const { kty, crv, x } = key.publicKey.export({ format: 'jwk' }) as { kty: string; crv: string; x: string }
    return { kty, crv, x, kid: key.kid, alg: 'EdDSA', use: 'sig' }
  }),
})

/**
 * Checks a token the way a cell would: signature by a known key, the audience, the expiry. Returns the
 * claims, or null for anything wrong with it.
 */
export const verifyToken = (token: string, keys: { keys: Jwk[] }, audience: string, now = Date.now()): TokenClaims | null => {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString()) as { alg?: string; kid?: string }
    if (header.alg !== 'EdDSA') return null
    const jwk = keys.keys.find((key) => key.kid === header.kid)
    if (!jwk) return null
    const publicKey = createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x }, format: 'jwk' })
    if (!verify(null, Buffer.from(`${parts[0]}.${parts[1]}`), publicKey, Buffer.from(parts[2], 'base64url'))) return null
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as TokenClaims
    if (claims.aud !== audience || claims.exp <= Math.floor(now / 1000)) return null
    return claims
  } catch {
    return null
  }
}
