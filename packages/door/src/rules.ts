import type { GuardRule, RuleBook } from '@hive/contracts'

/**
 * The targeted rules a door holds (ADR-0010, stage 2): a table per app, as the guard last sent it
 * (hive.sys.rules.<app>). Checking a request is a lookup by key, so it costs as little as the quota does.
 *
 * - block: the key is answered 403 until the rule ends;
 * - limit: the key gets `perSecond` requests a second (a token bucket, a second's worth of burst) and
 *   429 past it; everyone else goes on as before.
 *
 * A rule past its `until` is ignored even if no new table came: a guard that went quiet does not keep
 * anyone punished.
 */

export type RuleVerdict = { pass: true } | { pass: false; status: 403 | 429; rule: GuardRule }

const PASS: RuleVerdict = { pass: true }

export type RuleTable = {
  /** Replaces an app's rules with the guard's latest table. */
  set: (book: RuleBook) => void
  check: (app: string, cell: string, route: string, key: string) => RuleVerdict
  list: (app: string) => GuardRule[]
}

export const createRuleTable = (now = () => Date.now()): RuleTable => {
  /** By app, then by key: a request looks up only its own key. */
  const byApp = new Map<string, Map<string, GuardRule[]>>()
  const buckets = new Map<string, { tokens: number; at: number }>()

  const take = (rule: GuardRule, at: number) => {
    const rate = rule.perSecond ?? 1
    const id = `${rule.id}\u0000${rule.key}`
    const bucket = buckets.get(id) ?? { tokens: Math.max(1, rate), at }
    bucket.tokens = Math.min(Math.max(1, rate), bucket.tokens + ((at - bucket.at) / 1000) * rate)
    bucket.at = at
    buckets.set(id, bucket)
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  return {
    set: (book) => {
      const byKey = new Map<string, GuardRule[]>()
      for (const rule of book.rules) byKey.set(rule.key, [...(byKey.get(rule.key) ?? []), rule])
      byApp.set(book.app, byKey)
      // a bucket outlives its rule only until the next table: a rule set again starts with a full one
      const live = new Set([...byApp.values()].flatMap((keys) => [...keys.values()].flat().map((rule) => `${rule.id}\u0000${rule.key}`)))
      for (const id of buckets.keys()) if (!live.has(id)) buckets.delete(id)
    },
    check: (app, cell, route, key) => {
      const rules = byApp.get(app)?.get(key)
      if (!rules) return PASS
      const at = now()
      for (const rule of rules) {
        if (Date.parse(rule.until) <= at) continue
        if (rule.cell && rule.cell !== cell) continue
        if (rule.route && rule.route !== route) continue
        if (rule.action === 'block') return { pass: false, status: 403, rule }
        if (!take(rule, at)) return { pass: false, status: 429, rule }
      }
      return PASS
    },
    list: (app) => [...(byApp.get(app)?.values() ?? [])].flat().filter((rule) => Date.parse(rule.until) > now()),
  }
}
