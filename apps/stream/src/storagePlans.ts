import { planRisk, type IndexTrial, type Plan, type PlannerEstimate, type StorageChange, type StorageCheckKey } from '@hive/contracts'
import { cacheChangeOf, indexChangeOf, indexKeyLabel, liveRuleOf, ruleIdOf } from '@hive/storage'

/**
 * Index plans on the live hive (protocol 1.9), as the console's «Эволюция» shows them: one change per
 * plan, from the queen's proposal through the quorum's checks to the orchestrator's build and the
 * forecast check. The storage checks the live hive runs are the hypothetical index (the planner asked
 * through HypoPG, 1.11), the masked copy and the automatic rollback after the build; the quorum's other
 * checks are on the plan card. Once the trial has measured the copy, its numbers replace the rule's guess.
 * A database without HypoPG drops the hypothetical check when the trial reports no planner.
 */

/** A change stays in the list this long after it was proposed. */
export const STORAGE_PLAN_KEPT_MS = 24 * 3600_000

type CheckState = StorageChange['checks'][number]['state']
/** The change with one of its checks in a new state; a check the change does not have stays absent. */
const withCheck = (change: StorageChange, key: StorageCheckKey, state: CheckState): StorageChange => ({
  ...change,
  checks: change.checks.map((check) => (check.key === key ? { key, state } : check)),
})
const stateOf = (change: StorageChange, key: StorageCheckKey) => change.checks.find((check) => check.key === key)?.state

const sentence = (text: string) => {
  const trimmed = text.trim()
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}${/[.!?]$/.test(trimmed) ? '' : '.'}`
}

export const createStoragePlans = () => {
  const changes = new Map<string, StorageChange>()
  /** The queen's own words, which the latest outcome is added to. */
  const words = new Map<string, string>()
  /** Plans the quorum gave a person's check (class C, its own or raised by earned autonomy). */
  const forPerson = new Set<string>()

  const update = (planId: string, next: (change: StorageChange) => StorageChange) => {
    const change = changes.get(planId)
    if (!change) return false
    changes.set(planId, next(change))
    return true
  }
  const told = (planId: string, reason?: string) => (reason ? `${words.get(planId) ?? ''} ${sentence(reason)}`.trim() : (words.get(planId) ?? ''))

  return {
    list: () => [...changes.values()],
    /** The rule ids of the findings that are plans now: their advice is not shown next to them. */
    rules: () => new Set([...changes.keys()].map(ruleIdOf)),

    /** hive.sys.plan.proposed: true when it is a storage plan the list now has. */
    proposed: (plan: Plan, now = Date.now()) => {
      if (plan.kind !== 'storage') return false
      const proposedAt = Date.parse(plan.createdAt)
      if (now - proposedAt > STORAGE_PLAN_KEPT_MS) return false
      const cache = liveRuleOf(plan) === 'cache'
      const change = indexChangeOf(plan)
      const cached = cacheChangeOf(plan)
      const fallback = plan.explanation.split(/[.:]/)[0] ?? plan.id
      words.set(plan.id, plan.explanation)
      changes.set(plan.id, {
        id: plan.id,
        app: plan.target.app ?? '',
        cell: plan.target.cell ?? '',
        rule: cache ? 'cache' : 'index',
        title: cache
          ? 'problem' in cached ? fallback : `Кэш ${cached.route} на ${cached.ttlSeconds >= 120 ? `${Math.round(cached.ttlSeconds / 60)} мин` : `${cached.ttlSeconds} с`}`
          : 'problem' in change ? fallback : `Индекс ${change.table} (${indexKeyLabel(change)})`,
        risk: planRisk(plan),
        status: 'checking',
        explanation: plan.explanation,
        proposedAt,
        forecast: plan.expected.map(({ metric, from, to }) => ({ metric, from, to, source: 'rule' as const })),
        // a cache is checked by switching it on: the canary and the forecast check after it are its auto-rollback
        checks: cache
          ? [{ key: 'auto-rollback', state: 'pending' }]
          : [
              { key: 'hypothetical-index', state: 'pending' },
              { key: 'masked-copy', state: 'pending' },
              { key: 'auto-rollback', state: 'pending' },
            ],
      })
      return true
    },

    /**
     * hive.sys.plan.voted: the trial starts once the reviewer agreed, the planner first; the canary's vote
     * is the copy's, unless the planner already said no and nothing was copied. The first vote names the
     * checks: one for a person makes the change class C, and it waits for that person after the canary.
     */
    voted: ({ planId, check, passed, checks }: { planId: string; check: string; passed: boolean; checks?: readonly string[] }) =>
      update(planId, (change) => {
        const named = checks?.includes('human') ? (forPerson.add(planId), { ...change, risk: 'C' as const }) : change
        if (check === 'reviewer' && passed) return withCheck(named, 'hypothetical-index', 'running')
        if (check !== 'canary') return named
        const copied = stateOf(named, 'hypothetical-index') === 'failed' ? named : withCheck(named, 'masked-copy', passed ? 'passed' : 'failed')
        return passed && forPerson.has(planId) ? { ...copied, status: 'waiting' } : copied
      }),

    /** hive.sys.plan.trialed: the planner's word, and what the copy measured, which replaces the rule's guess. */
    trialed: ({ planId, measured, planner }: { planId: string; measured?: IndexTrial; planner?: PlannerEstimate }) =>
      update(planId, (change) => {
        const asked = planner
          ? withCheck(change, 'hypothetical-index', planner.used ? 'passed' : 'failed')
          : { ...change, checks: change.checks.filter((check) => check.key !== 'hypothetical-index') }
        if (!measured) return planner && !planner.used ? asked : withCheck(asked, 'masked-copy', 'running')
        const overhead = measured.insertBeforeMs > 0 ? Math.max(0, (measured.insertAfterMs / measured.insertBeforeMs - 1) * 100) : 0
        const round = (value: number) => Math.round(value * 10) / 10
        return {
          ...withCheck(asked, 'masked-copy', 'running'),
          forecast: [
            { metric: 'statement_mean_ms', from: round(measured.beforeMs), to: round(measured.afterMs), source: 'copy' },
            { metric: 'write_overhead_percent', from: 0, to: round(overhead), source: 'copy' },
          ],
        }
      }),

    /** hive.sys.plan.approved / rejected: an approved plan keeps checking until the orchestrator built it. */
    decided: (planId: string, approved: boolean, at: number, reason?: string) =>
      update(planId, (change) => {
        if (!approved) return { ...change, status: 'rejected', decidedAt: at, explanation: told(planId, reason) }
        // a person approved what waited for them: it is being built now
        return change.status === 'waiting' ? { ...change, status: 'checking' } : change
      }),

    /** hive.sys.plan.applied: built, or not built and the table left as it was. A built index is watched until its forecast check. */
    applied: ({ planId, rolledBack, reason }: { planId: string; rolledBack: boolean; reason?: string }, at: number) =>
      update(planId, (change) => {
        const next = { ...change, status: rolledBack ? ('rejected' as const) : ('applied' as const), decidedAt: at, explanation: told(planId, reason) }
        if (!rolledBack) words.set(planId, next.explanation)
        return rolledBack ? next : withCheck(next, 'auto-rollback', 'running')
      }),

    /** hive.sys.plan.verified: the read as it really went after the index; the guard kept it, unless a revert follows. */
    verified: ({ planId, metric, actual }: { planId: string; metric: string; actual: number }) =>
      update(planId, (change) => ({
        ...withCheck(change, 'auto-rollback', 'passed'),
        measured: [...(change.measured ?? []).filter((entry) => entry.metric !== metric), { metric, value: Math.round(actual * 10) / 10 }],
      })),

    /** hive.sys.plan.revert: the quorum found the index not worth it and asked for the rollback. */
    revert: ({ planId, reason }: { planId: string; reason: string }) =>
      update(planId, (change) => {
        const explanation = told(planId, `кворум просит откатить: ${reason}`)
        words.set(planId, explanation)
        return { ...withCheck(change, 'auto-rollback', 'running'), explanation }
      }),

    /** hive.sys.plan.reverted: the index dropped again (rolled back), or why it stayed. */
    reverted: ({ planId, reverted, reason }: { planId: string; reverted: boolean; reason: string }, at: number) =>
      update(planId, (change) => {
        const explanation = told(planId, reverted ? reason : `откатить не удалось: ${reason}`)
        words.set(planId, explanation)
        if (!reverted) return { ...withCheck(change, 'auto-rollback', 'failed'), explanation }
        return { ...withCheck(change, 'auto-rollback', 'failed'), status: 'rolled-back', decidedAt: at, explanation }
      }),

    /** Drops changes proposed more than a day ago; true when any went. */
    sweep: (now: number) => {
      let dropped = false
      for (const [id, change] of changes) {
        if (now - change.proposedAt <= STORAGE_PLAN_KEPT_MS) continue
        changes.delete(id)
        words.delete(id)
        forPerson.delete(id)
        dropped = true
      }
      return dropped
    },
  }
}
