import { Type, type Static } from 'typebox'

/**
 * Plans of the queen. The queen has no right to execute anything: it can only publish a plan to
 * hive.sys.plan.proposed. A plan is a list of typed operations from a closed catalogue, never free
 * text, and it always carries its rollback.
 *
 * The risk class is decided by the quorum from the operations, not by the queen: a plan the queen
 * marked A that contains a C operation is a C plan.
 */

/**
 * The operation catalogue with the class each operation forces:
 * - A, reversible and small: needs the quorum
 * - B, structural: quorum and a canary
 * - C, irreversible or widening rights: quorum and a person
 *
 * Storage evolution (ADR-0009): the less reversible a change to how data is kept, the less autonomy.
 * A schema change goes expand/contract, so until contract the old shape is kept and revert-expand
 * can return to it. An index is easy to drop but slows every write to its table, so it is B: it is
 * checked on a masked copy first, which is its canary.
 */
export const OPERATION_RISK = {
  'scale-instances': 'A',
  'reassign-instances': 'A',
  'set-cache': 'A',
  'drop-index': 'A',
  'add-index': 'B',
  'create-cell': 'B',
  'additive-schema-change': 'B',
  'tune-thresholds': 'B',
  'revert-expand': 'B',
  'partition-table': 'C',
  'promote-jsonb-field': 'C',
  'destructive-migration': 'C',
  'expand-manifest': 'C',
  swarm: 'C',
  'raise-budget': 'C',
} as const

export type Operation = keyof typeof OPERATION_RISK
export type RiskClass = 'A' | 'B' | 'C'

const OPERATIONS = Object.keys(OPERATION_RISK) as Operation[]
const ISO_TIME = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$'

export const PlanOp = Type.Object(
  { op: Type.Enum(OPERATIONS), target: Type.String({ minLength: 1 }), params: Type.Record(Type.String(), Type.Unknown()) },
  { additionalProperties: false },
)
export type PlanOp = Static<typeof PlanOp>

export const PLAN_KINDS = ['capacity', 'rebalance', 'schema', 'storage', 'new-capability', 'thresholds', 'swarm', 'budget'] as const

export const Plan = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    createdAt: Type.String({ pattern: ISO_TIME }),
    /** An expired plan is never applied. */
    expiresAt: Type.String({ pattern: ISO_TIME }),
    kind: Type.Enum([...PLAN_KINDS]),
    target: Type.Object({ app: Type.Optional(Type.String()), cell: Type.Optional(Type.String()) }, { additionalProperties: false }),
    ops: Type.Array(PlanOp, { minItems: 1 }),
    /** The signals the plan rests on. */
    rationale: Type.Array(Type.Object({ signal: Type.String(), value: Type.Number(), baseline: Type.Number() }, { additionalProperties: false }), { minItems: 1 }),
    /** The forecast: what should change, and by when. Its accuracy is how the queen earns autonomy. */
    expected: Type.Array(
      Type.Object({ metric: Type.String(), from: Type.Number(), to: Type.Number(), withinMin: Type.Number({ exclusiveMinimum: 0 }) }, { additionalProperties: false }),
      { minItems: 1 },
    ),
    /** The class the queen proposes; the quorum may raise it. */
    risk: Type.Enum(['A', 'B', 'C']),
    /** How to undo it; a plan without one is rejected. */
    rollback: Type.Array(PlanOp, { minItems: 1 }),
    /** For a person, not for a machine. */
    explanation: Type.String({ minLength: 1 }),
  },
  { additionalProperties: false, $id: 'hive.plan@1' },
)
export type Plan = Static<typeof Plan>

const ORDER: Record<RiskClass, number> = { A: 0, B: 1, C: 2 }

/** The class a plan actually gets: the highest of its own claim and of every operation in it. */
export const planRisk = (plan: Pick<Plan, 'risk' | 'ops'>): RiskClass =>
  plan.ops.reduce<RiskClass>((risk, op) => (ORDER[OPERATION_RISK[op.op]] > ORDER[risk] ? OPERATION_RISK[op.op] : risk), plan.risk)

/**
 * Earned autonomy: when the queen's forecasts come true less often than the threshold, every plan
 * is treated one class stricter (A as B, B as C).
 */
export const effectiveRisk = (plan: Pick<Plan, 'risk' | 'ops'>, accuracy: number, minAccuracy: number): RiskClass => {
  const risk = planRisk(plan)
  if (accuracy >= minAccuracy) return risk
  return risk === 'A' ? 'B' : 'C'
}

/** What the quorum requires for a class, in order. */
export const QUORUM_STEPS: Record<RiskClass, readonly string[]> = {
  A: ['schema', 'invariants', 'policies', 'simulation', 'reviewer'],
  B: ['schema', 'invariants', 'policies', 'simulation', 'reviewer', 'canary'],
  C: ['schema', 'invariants', 'policies', 'simulation', 'reviewer', 'canary', 'human'],
}
