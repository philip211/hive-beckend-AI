import { BlockList, isIP } from 'node:net'
import type { IncomingMessage } from 'node:http'

/**
 * Who is really calling (ADR-0010). Behind a proxy (Caddy, a balancer) every connection comes from the
 * proxy, and the caller's address is only in X-Forwarded-For. But anyone can write that header, so it is
 * believed only from a proxy we trust (HIVE_TRUSTED_PROXIES: addresses and subnets, comma-separated;
 * loopback by default, where a local Caddy stands). The header is read right to left: each trusted proxy
 * appends the address it saw, so the first address from the right that is not ours is the caller; what
 * is to the left of it the caller wrote itself and is not believed.
 */

export const FORWARDED_HEADER = 'x-forwarded-for'
const LOOPBACK = '127.0.0.0/8,::1/128'
/** Verdicts kept before they are forgotten all at once: many distinct addresses means a crowd with no proxy. */
const MAX_VERDICTS = 4_096

export type ProxyTrust = {
  /** True if this address is one of our proxies. */
  trusted: (address: string | undefined) => boolean
  /** The caller's address: the socket's, or, from a trusted proxy, the first untrusted one in X-Forwarded-For. */
  clientOf: (incoming: Pick<IncomingMessage, 'headers' | 'socket'>) => string
}

/** ::ffff:10.0.0.1 is 10.0.0.1: one address, one key. */
export const plainAddress = (address: string) => (address.startsWith('::ffff:') && isIP(address.slice(7)) === 4 ? address.slice(7) : address)

export const createProxyTrust = (list: string = LOOPBACK): ProxyTrust => {
  const proxies = new BlockList()
  for (const entry of list.split(',').map((part) => part.trim()).filter(Boolean)) {
    const [address = '', bits] = entry.split('/')
    const family = isIP(address)
    if (!family) throw new Error(`HIVE_TRUSTED_PROXIES: «${entry}» is not an address or a subnet`)
    const type = family === 4 ? 'ipv4' : 'ipv6'
    if (bits === undefined) proxies.addAddress(address, type)
    else proxies.addSubnet(address, Number(bits), type)
  }
  // BlockList.check builds an address object on every call: 5% of the entrance's processor at 1000 rps
  // (CPU profile, 2026-12-13). The peers are few (a proxy, the machine itself), so each verdict is kept.
  const verdicts = new Map<string, boolean>()
  const trusted = (address: string | undefined) => {
    if (!address) return false
    const known = verdicts.get(address)
    if (known !== undefined) return known
    const plain = plainAddress(address)
    const family = isIP(plain)
    const verdict = family !== 0 && proxies.check(plain, family === 4 ? 'ipv4' : 'ipv6')
    if (verdicts.size >= MAX_VERDICTS) verdicts.clear()
    verdicts.set(address, verdict)
    return verdict
  }
  return {
    trusted,
    clientOf: ({ headers, socket }) => {
      let caller = plainAddress(socket.remoteAddress ?? 'unknown')
      if (!trusted(caller)) return caller
      const forwarded = headers[FORWARDED_HEADER]
      const hops = (Array.isArray(forwarded) ? forwarded.join(',') : (forwarded ?? '')).split(',').map((hop) => hop.trim())
      for (let i = hops.length - 1; i >= 0; i--) {
        const hop = plainAddress(hops[i]!)
        if (!isIP(hop)) break // garbage: stop at the last address we could vouch for
        caller = hop
        if (!trusted(hop)) break
      }
      return caller
    },
  }
}

let shared: ProxyTrust | undefined
/** The trust read from HIVE_TRUSTED_PROXIES once, for the door and the entrance alike. */
export const proxyTrust = () => (shared ??= createProxyTrust(process.env.HIVE_TRUSTED_PROXIES || undefined))
export const clientAddress = (incoming: Pick<IncomingMessage, 'headers' | 'socket'>) => proxyTrust().clientOf(incoming)
