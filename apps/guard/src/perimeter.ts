import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from 'node:path'
import type { GuardRule } from '@hive/contracts'

/**
 * The guard's blocks carried out on the perimeter (ADR-0010): an address the guard blocked should be
 * turned away before Node reads a byte of its request. On a server that is the proxy in front of the
 * hive, so the guard keeps a list there (HIVE_PERIMETER_DIR, .hive/perimeter by default):
 * - blocked-ips.txt: one address a line, with when its block ends, for any tool to read;
 * - caddy-blocked.caddy: a snippet for Caddy (`import` it inside the site block): the addresses answered
 *   403 by Caddy itself;
 * - HIVE_PERIMETER_RELOAD: a command run after the list changed, e.g. `caddy reload --config /etc/caddy/Caddyfile`;
 * - HIVE_CROWDSEC_CSCLI: the path of cscli; each new block goes to CrowdSec as a decision for the rule's time,
 *   so its bouncers (the firewall too) drop the address.
 *
 * Only blocks of an address (key ip:<address>) go there: a key a frontend states (x-hive-key) is read from
 * the request, so the doors keep those. A loopback address is never sent: behind a proxy every request
 * comes from it. A perimeter block is the whole hive's, as a proxy or a firewall can do no other.
 */

const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/

/** The addresses a set of rules blocks, each with the latest end of its blocks; loopback left out. */
export const blockedAddresses = (rules: GuardRule[], now = Date.now()) => {
  const until = new Map<string, string>()
  for (const rule of rules) {
    if (rule.action !== 'block' || !rule.key.startsWith('ip:') || Date.parse(rule.until) <= now) continue
    const address = rule.key.slice(3).replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '')
    if (!isIP(address) || LOOPBACK.test(address)) continue
    if ((until.get(address) ?? '') < rule.until) until.set(address, rule.until)
  }
  return until
}

export const caddySnippet = (addresses: string[]) =>
  addresses.length
    ? `# written by the hive's guard (ADR-0010): addresses it blocked, answered by Caddy itself\n@hive_blocked remote_ip ${addresses.join(' ')}\nrespond @hive_blocked "blocked by the hive's guard" 403\n`
    : `# written by the hive's guard (ADR-0010): no address is blocked now\n`

export type Perimeter = { follow: (rules: GuardRule[]) => void }

export const createPerimeter = ({
  dir,
  reload = process.env.HIVE_PERIMETER_RELOAD,
  cscli = process.env.HIVE_CROWDSEC_CSCLI,
  log,
  now = () => Date.now(),
}: {
  dir: string
  reload?: string
  cscli?: string
  log: (line: string) => void
  now?: () => number
}): Perimeter => {
  const listFile = join(dir, 'blocked-ips.txt')
  const caddyFile = join(dir, 'caddy-blocked.caddy')
  const write = (file: string, text: string) => {
    writeFileSync(`${file}.tmp`, text)
    renameSync(`${file}.tmp`, file)
  }
  const told = new Set<string>()
  let last = (() => {
    try {
      return readFileSync(listFile, 'utf8')
    } catch {
      return null
    }
  })()

  return {
    follow: (rules) => {
      const blocked = blockedAddresses(rules, now())
      const addresses = [...blocked.keys()].sort()
      const list = addresses.map((address) => `${address} until ${blocked.get(address)}\n`).join('')
      if (list === last) return
      mkdirSync(dir, { recursive: true })
      write(listFile, list)
      write(caddyFile, caddySnippet(addresses))
      last = list
      log(`perimeter: ${addresses.length ? `${addresses.length} address(es) blocked: ${addresses.join(', ')}` : 'no address blocked'} (${dir})`)
      if (reload) {
        execFile(reload.split(' ')[0]!, reload.split(' ').slice(1), { timeout: 15_000 }, (error) => {
          if (error) log(`perimeter: ${reload} failed: ${error.message.split('\n')[0]}`)
        })
      }
      for (const address of addresses) {
        if (!cscli || told.has(address)) continue
        told.add(address)
        const seconds = Math.max(1, Math.round((Date.parse(blocked.get(address)!) - now()) / 1000))
        execFile(cscli, ['decisions', 'add', '--ip', address, '--duration', `${seconds}s`, '--reason', 'hive guard: block'], { timeout: 15_000 }, (error) => {
          if (error) log(`perimeter: CrowdSec did not take ${address}: ${error.message.split('\n')[0]}`)
        })
      }
      for (const address of told) if (!blocked.has(address)) told.delete(address)
    },
  }
}
