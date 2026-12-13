import { describe, expect, it } from 'vitest'
import { createProxyTrust } from './address.ts'

const from = (remoteAddress: string, forwarded?: string) => ({ socket: { remoteAddress }, headers: forwarded === undefined ? {} : { 'x-forwarded-for': forwarded } }) as never

describe('the caller’s address', () => {
  it('is the socket’s when the connection is not from our proxy, whatever the header says', () => {
    const trust = createProxyTrust()
    expect(trust.clientOf(from('203.0.113.9', '1.2.3.4'))).toBe('203.0.113.9')
    expect(trust.clientOf(from('::ffff:203.0.113.9'))).toBe('203.0.113.9')
  })

  it('is the first untrusted address from the right behind our proxies; what the caller wrote to the left is not believed', () => {
    const trust = createProxyTrust('127.0.0.1,10.0.0.0/8')
    // the caller sent «x-forwarded-for: 6.6.6.6», the balancer 10.1.1.1 saw 198.51.100.4, the local Caddy saw 10.1.1.1
    expect(trust.clientOf(from('127.0.0.1', '6.6.6.6, 198.51.100.4, 10.1.1.1'))).toBe('198.51.100.4')
    expect(trust.clientOf(from('127.0.0.1'))).toBe('127.0.0.1')
    // garbage in the header: the last address we could vouch for
    expect(trust.clientOf(from('127.0.0.1', '198.51.100.4, nonsense'))).toBe('127.0.0.1')
    // all hops ours: the leftmost
    expect(trust.clientOf(from('127.0.0.1', '10.0.0.7'))).toBe('10.0.0.7')
  })

  it('refuses a list it cannot read', () => {
    expect(() => createProxyTrust('localhost')).toThrow(/HIVE_TRUSTED_PROXIES/)
  })
})
