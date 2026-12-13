import type { Plan, StorageSnapshot } from '@hive/contracts'
import { adviseStorage, cacheChangeOf, createSnapshotHistory, indexChangeOf, liveCachePlan, liveIndexPlan, ruleIdOf, type AdviseOptions, type StorageProposal } from '@hive/storage'

/**
 * The queen's reading of storage (ADR-0009, protocol 1.9). The collector's snapshots go through the
 * storage rules; an index or a cache (1.12) the rules find becomes a plan for the quorum. A partition
 * or a JSONB column stays advice in the console: it changes a table's shape, which is a person's call.
 *
 * One plan per finding at a time. After the quorum rejects one, or the orchestrator builds or refuses
 * it, the same finding waits cooldownMs: the next snapshots must show it again on their own. An index
 * the hive built and then undid (hive.sys.plan.reverted) was tried on the live table and did not help:
 * the same finding waits revertedMs, or the slow read would bring the same index back within the hour.
 */

/** The plan a finding becomes on the live hive, or null when the live hive cannot carry it out. */
const livePlan = (proposal: StorageProposal, at: number): Plan | null => {
  if (proposal.rule === 'index') {
    const plan = liveIndexPlan(proposal, at)
    return 'problem' in indexChangeOf(plan) ? null : plan
  }
  if (proposal.rule === 'cache') {
    const plan = liveCachePlan(proposal, at)
    return 'problem' in cacheChangeOf(plan) ? null : plan
  }
  return null
}

/** A snapshot older than this is history being replayed: it fills the window but proposes nothing. */
const FRESH_MS = 2 * 60_000

export const createStorageMind = ({ cooldownMs = 30 * 60_000, revertedMs = 7 * 24 * 3600_000, advise = {} as Partial<AdviseOptions> } = {}) => {
  const history = createSnapshotHistory()
  /** Open plans by the rule's id, and each plan's rule. */
  const open = new Map<string, { planId: string; expiresAt: number }>()
  const ruleOf = new Map<string, string>()
  const settledAt = new Map<string, number>()
  /** Findings whose index was built and undone: not proposed again before this time. */
  const heldUntil = new Map<string, number>()
  /** Cache plans by id, and the findings whose cache is on now: proposed again only once it is undone. */
  const cachePlans = new Set<string>()
  const cached = new Set<string>()

  return {
    /** A storage plan on the bus, hers or an earlier queen's: its finding is taken until it settles or expires. */
    proposed: (plan: Plan) => {
      if (plan.kind !== 'storage') return
      if (plan.ops[0]?.op === 'set-cache') cachePlans.add(plan.id)
      const ruleId = ruleIdOf(plan.id)
      ruleOf.set(plan.id, ruleId)
      open.set(ruleId, { planId: plan.id, expiresAt: Date.parse(plan.expiresAt) })
    },
    /** Rejected or applied: the finding is free again after the cooldown. */
    settled: (planId: string, at: number) => {
      const ruleId = ruleOf.get(planId)
      if (!ruleId) return
      if (open.get(ruleId)?.planId === planId) open.delete(ruleId)
      settledAt.set(ruleId, at)
    },
    /** Applied and held: a cache stays on with no end, so its finding is not proposed again meanwhile. */
    applied: (planId: string) => {
      if (cachePlans.has(planId)) cached.add(ruleOf.get(planId) ?? ruleIdOf(planId))
    },
    /** Built, found not worth it and dropped again: the finding waits revertedMs. */
    reverted: (planId: string, at: number) => {
      const ruleId = ruleOf.get(planId) ?? ruleIdOf(planId)
      cached.delete(ruleId)
      heldUntil.set(ruleId, Math.max(heldUntil.get(ruleId) ?? 0, at + revertedMs))
    },
    /**
     * Takes a snapshot; returns the index plans to propose now. `speaking` is false for a reserve
     * queen: she keeps the window filled, so a takeover does not start from nothing, but proposes nothing.
     * `settings` are the rules' thresholds as hive.config.yaml has them now (regulation.storage).
     */
    snapshot: (snapshot: StorageSnapshot, now: number, speaking: boolean, settings: Partial<AdviseOptions> = {}): Plan[] => {
      if (!history.add(snapshot) || !speaking || now - snapshot.at > FRESH_MS) return []
      const pair = history.window(snapshot.app)
      if (!pair) return []
      const plans: Plan[] = []
      for (const proposal of adviseStorage(pair.previous, pair.current, { ...advise, ...settings })) {
        const ruleId = proposal.plan.id
        const taken = open.get(ruleId)
        if (taken && taken.expiresAt > now) continue
        const settled = settledAt.get(ruleId)
        if (settled !== undefined && now - settled < cooldownMs) continue
        if ((heldUntil.get(ruleId) ?? 0) > now || cached.has(ruleId)) continue
        const plan = livePlan(proposal, now)
        if (!plan) continue
        open.set(ruleId, { planId: plan.id, expiresAt: Date.parse(plan.expiresAt) })
        ruleOf.set(plan.id, ruleId)
        if (plan.ops[0]?.op === 'set-cache') cachePlans.add(plan.id)
        plans.push(plan)
      }
      return plans
    },
  }
}
