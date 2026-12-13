import { quotaChangeOf, quotaPath, type Plan, type QuotaUsage } from '@hive/contracts'

/**
 * The queen's reading of the quotas: what the orchestrator's fronts counted against each app's
 * rpsApp (hive.sys.quota.usage.<app>, every 5 s). An app pressed against its quota for PRESSED_READINGS
 * reports in a row (requests refused, or nearly all of its quota used) gets a plan to raise rpsApp by
 * regulation.hysteresis.maxChangePerPlan: `tune-thresholds`, class B, so the quorum tries the new quota
 * as a canary against the app's SLO before it stays. One plan per app at a time; after it settles,
 * the app waits regulation.hysteresis.cooldown before the next one.
 *
 * The forecast is what share of requests will still be refused at the new quota with the demand of
 * now: a quota 20% higher does not take a demand twice the quota to nothing.
 */

/** A report counts as pressure at this share of the quota used... */
export const PRESSURE_SHARE = 0.9
/** ...or this share of requests refused. */
export const REFUSED_SHARE = 0.01
const PRESSED_READINGS = 3
const PLAN_TTL_MS = 15 * 60 * 1000
/** A report older than this is history being replayed: it is read but proposes nothing. */
const FRESH_MS = 30_000

const round = (value: number, digits = 3) => Math.round(value * 10 ** digits) / 10 ** digits

/** The demand in a report, requests a second, and the share of it refused. */
export const pressureOf = (usage: QuotaUsage) => {
  const seconds = usage.windowMs / 1000
  const asked = usage.admitted + usage.refused
  const demand = asked / seconds
  const refusedShare = asked ? usage.refused / asked : 0
  const pressed = refusedShare >= REFUSED_SHARE || usage.admitted / seconds >= usage.rpsApp * PRESSURE_SHARE
  return { demand, refusedShare, pressed }
}

export type QuotaSettings = { maxChangePerPlan: number; cooldownMs: number }

export const createQuotaMind = ({ newId = () => crypto.randomUUID() }: { newId?: () => string } = {}) => {
  const pressed = new Map<string, number>()
  const open = new Map<string, { planId: string; expiresAt: number }>()
  const appOf = new Map<string, string>()
  const settledAt = new Map<string, number>()

  const plan = (usage: QuotaUsage, settings: QuotaSettings, now: number): Plan | null => {
    const { demand, refusedShare } = pressureOf(usage)
    const from = usage.rpsApp
    const to = Math.max(from + 1, Math.floor(from * (1 + settings.maxChangePerPlan)))
    const path = quotaPath(usage.app, 'rpsApp')
    const expected = demand > 0 ? Math.max(0, 1 - to / demand) : 0
    const proposal: Plan = {
      id: newId(),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + PLAN_TTL_MS).toISOString(),
      kind: 'thresholds',
      target: { app: usage.app },
      ops: [{ op: 'tune-thresholds', target: path, params: { from, to } }],
      rationale: [
        { signal: 'refused_share', value: round(refusedShare), baseline: 0 },
        { signal: 'rate', value: round(demand, 1), baseline: from },
      ],
      expected: [{ metric: 'refused_share', from: round(refusedShare), to: round(expected), withinMin: 5 }],
      risk: 'B',
      rollback: [{ op: 'tune-thresholds', target: path, params: { from: to, to: from } }],
      explanation: `${usage.app} упирается в квоту: спрос ${round(demand, 1)} запросов/с при rpsApp ${from}, отказано ${Math.round(refusedShare * 100)}% уже ${PRESSED_READINGS} замера подряд. Поднять rpsApp ${from} → ${to} (шаг не больше ${Math.round(settings.maxChangePerPlan * 100)}%), отказов станет около ${Math.round(expected * 100)}%. Откат — вернуть ${from}.`,
    }
    return 'problem' in quotaChangeOf(proposal) ? null : proposal
  }

  return {
    /** A quota plan on the bus, hers or an earlier queen's: the app is taken until it settles or expires. */
    proposed: (proposal: Plan) => {
      const change = quotaChangeOf(proposal)
      if ('problem' in change) return
      appOf.set(proposal.id, change.app)
      open.set(change.app, { planId: proposal.id, expiresAt: Date.parse(proposal.expiresAt) })
    },
    /** Rejected or applied: the app is free after the cooldown, and its readings start over. */
    settled: (planId: string, at: number) => {
      const app = appOf.get(planId)
      if (!app) return
      if (open.get(app)?.planId === planId) open.delete(app)
      settledAt.set(app, at)
      pressed.delete(app)
    },
    /** One report; the plan to propose now, if any. A reserve queen (`speaking` false) keeps count but proposes nothing. */
    usage: (usage: QuotaUsage, settings: QuotaSettings, now: number, speaking: boolean): Plan | null => {
      const readings = pressureOf(usage).pressed ? (pressed.get(usage.app) ?? 0) + 1 : 0
      pressed.set(usage.app, readings)
      if (!speaking || readings < PRESSED_READINGS || now - Date.parse(usage.ts) > FRESH_MS) return null
      const taken = open.get(usage.app)
      if (taken && taken.expiresAt > now) return null
      const settled = settledAt.get(usage.app)
      if (settled !== undefined && now - settled < settings.cooldownMs) return null
      const proposal = plan(usage, settings, now)
      if (!proposal) return null
      open.set(usage.app, { planId: proposal.id, expiresAt: Date.parse(proposal.expiresAt) })
      appOf.set(proposal.id, usage.app)
      return proposal
    },
  }
}
