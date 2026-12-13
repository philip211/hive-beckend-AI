import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { GuardRule } from '@hive/contracts'
import { blockedAddresses, caddySnippet, createPerimeter } from './perimeter.ts'

const NOW = Date.parse('2026-12-13T12:00:00Z')
const rule = (key: string, action: GuardRule['action'] = 'block', until = '2026-12-13T12:15:00.000Z'): GuardRule => ({
  id: `${action}-${key}`,
  app: 'letok',
  key,
  action,
  until,
  reason: 'перебор номеров',
  by: 'guard',
})

describe('the perimeter', () => {
  it('takes only live blocks of an address, never a frontend’s key, a limit or loopback', () => {
    const blocked = blockedAddresses(
      [rule('ip:203.0.113.7'), rule('ip:::ffff:198.51.100.4'), rule('thief'), rule('ip:192.0.2.1', 'limit'), rule('ip:127.0.0.1'), rule('ip:::1'), rule('ip:192.0.2.9', 'block', '2026-12-13T11:00:00.000Z')],
      NOW,
    )
    expect([...blocked.keys()].sort()).toEqual(['198.51.100.4', '203.0.113.7'])
  })

  it('writes the list and a Caddy snippet when the blocks change, and only then', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hive-perimeter-'))
    const lines: string[] = []
    try {
      const perimeter = createPerimeter({ dir, log: (line) => lines.push(line), now: () => NOW })
      perimeter.follow([rule('ip:203.0.113.7')])
      perimeter.follow([rule('ip:203.0.113.7')])
      expect(lines).toHaveLength(1)
      expect(readFileSync(join(dir, 'blocked-ips.txt'), 'utf8')).toBe('203.0.113.7 until 2026-12-13T12:15:00.000Z\n')
      expect(readFileSync(join(dir, 'caddy-blocked.caddy'), 'utf8')).toContain('@hive_blocked remote_ip 203.0.113.7')
      perimeter.follow([])
      expect(readFileSync(join(dir, 'caddy-blocked.caddy'), 'utf8')).toBe(caddySnippet([]))
      expect(lines).toHaveLength(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
