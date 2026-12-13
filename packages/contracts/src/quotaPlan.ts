import { mayChangeConfig } from './config.ts'
import type { Plan } from './plan.ts'

/**
 * A quota plan (kind thresholds): the queen asks to move one of an app's request quotas in
 * hive.config.yaml, `tune-thresholds` on the path `apps.<app>.quotas.<field>`, by at most
 * regulation.hysteresis.maxChangePerPlan, with the exact way back. The queen, the quorum and the
 * orchestrator read a plan through this one function, so none of them reads it differently.
 */

/** The quotas the queen may tune: request rates. Storage and connections change what the server holds, so they stay a person's. */
export const TUNABLE_QUOTAS = ['rpsApp', 'rpsUser'] as const
export type TunableQuota = (typeof TUNABLE_QUOTAS)[number]

export type QuotaChange = { path: string; app: string; field: TunableQuota; from: number; to: number }

export const quotaPath = (app: string, field: TunableQuota) => `apps.${app}.quotas.${field}`

/** The change a quota plan makes, or why it is not one the hive carries out. */
export const quotaChangeOf = (plan: Pick<Plan, 'kind' | 'ops' | 'rollback' | 'target'>): QuotaChange | { problem: string } => {
  if (plan.kind !== 'thresholds') return { problem: `это план «${plan.kind}», а не изменение квоты` }
  const [op, ...more] = plan.ops
  if (!op || more.length || op.op !== 'tune-thresholds') return { problem: 'план квоты — одна операция tune-thresholds' }
  const [section, app, group, field, ...tail] = op.target.split('.')
  if (section !== 'apps' || !app || group !== 'quotas' || tail.length || !TUNABLE_QUOTAS.includes(field as TunableQuota)) {
    return { problem: `${op.target}: матка меняет только ${TUNABLE_QUOTAS.map((name) => `apps.<app>.quotas.${name}`).join(' и ')}` }
  }
  if (!mayChangeConfig('queen', op.target)) return { problem: `${op.target} матке менять нельзя` }
  if (plan.target.app !== app) return { problem: `операция меняет квоту ${app}, а план заявлен для ${plan.target.app ?? 'неизвестного приложения'}` }
  const { from, to } = op.params
  if (!Number.isInteger(from) || !Number.isInteger(to) || (from as number) < 1 || (to as number) < 1 || from === to) {
    return { problem: 'from и to квоты — разные целые больше нуля' }
  }
  const [back, ...extra] = plan.rollback
  const exact = !extra.length && back?.op === 'tune-thresholds' && back.target === op.target && back.params.from === to && back.params.to === from
  if (!exact) return { problem: 'откат должен вернуть прежнее значение квоты' }
  return { path: op.target, app, field: field as TunableQuota, from: from as number, to: to as number }
}

/** How far a plan moves the quota, as a share of where it was: 2000 → 2400 is 0.2. */
export const quotaStep = (change: Pick<QuotaChange, 'from' | 'to'>) => Math.abs(change.to - change.from) / change.from
