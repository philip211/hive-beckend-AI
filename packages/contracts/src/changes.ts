import { Type, type Static } from 'typebox'

/**
 * «Что изменилось»: what the hive did out of the ordinary over a period. hive.stream serves it at
 * GET /changes?hours=N; the dashboard's in-browser demo builds the same report from the same code.
 *
 * It shows deviations from the norm, not raw numbers. The norm of a group comes from its own history,
 * at the best scale the history allows:
 * - week: the same hour of the week, over the past weeks;
 * - day: the same hour, over the past days;
 * - hour: the hour before (a hive that has just started has nothing better).
 */

const closed = { additionalProperties: false } as const
const timestamp = () => Type.Number({ minimum: 0 })

export const BaselineKind = Type.Enum(['week', 'day', 'hour'])
export type BaselineKind = Static<typeof BaselineKind>

/** Measures of a group that can deviate from its norm. */
export const ChangeMetric = Type.Enum(['load', 'rps', 'failing', 'offline', 'trembling'])
export type ChangeMetric = Static<typeof ChangeMetric>

export const ChangeItem = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    /** anomaly: a measure left its norm for a while; event: something the hive did (winter, quarantine…). */
    kind: Type.Enum(['anomaly', 'event']),
    /** The sentence the list shows, e.g. "auth: ошибки ×3 к норме с 13:10". */
    title: Type.String({ minLength: 1 }),
    /** Why it is in the list: the norm and the peak, or the cause the hive gave. */
    detail: Type.Optional(Type.String()),
    group: Type.Optional(Type.String()),
    cellId: Type.Optional(Type.String()),
    metric: Type.Optional(ChangeMetric),
    direction: Type.Optional(Type.Enum(['up', 'down'])),
    startedAt: timestamp(),
    /** Null while it still goes on. */
    endedAt: Type.Union([timestamp(), Type.Null()]),
    /** How many times it happened in the period (events of one kind are folded into one line). */
    count: Type.Integer({ minimum: 1 }),
    /** The norm the anomaly was measured against. */
    baseline: Type.Optional(BaselineKind),
    /** Higher first; ongoing anomalies of errors and outages rank above everything else. */
    importance: Type.Number({ minimum: 0 }),
    tone: Type.Enum(['ember', 'honey', 'glacier', 'dusk', 'frost']),
  },
  closed,
)
export type ChangeItem = Static<typeof ChangeItem>

export const ChangesReport = Type.Object(
  {
    generatedAt: timestamp(),
    /** The period, in ms back from generatedAt. */
    windowMs: Type.Number({ exclusiveMinimum: 0 }),
    /** Oldest moment the history reaches; null when nothing is recorded yet. */
    historySince: Type.Union([timestamp(), Type.Null()]),
    /** The best norm the history allows right now; null while even the hourly one is not ready. */
    baseline: Type.Union([BaselineKind, Type.Null()]),
    /** When the hourly norm becomes available, while it is not. */
    baselineReadyAt: Type.Optional(timestamp()),
    /** Whether the history is the scripted demo's. */
    demo: Type.Boolean(),
    items: Type.Array(ChangeItem),
  },
  { ...closed, $id: 'hive.changes@1' },
)
export type ChangesReport = Static<typeof ChangesReport>
