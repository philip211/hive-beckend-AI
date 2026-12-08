import type { ThreatLevel } from '@hive/contracts'

/**
 * The guard at the entrance (8), for real: the server reports what looks like an attack, the guard
 * scores the last ten seconds and turns that into the hive's threat level.
 *
 * It rises at once and calms down slowly. A level drops one step only after the score has stayed
 * below half its entry score for CALM_MS: without that hysteresis, an attack that pauses for a moment
 * would make the defence flap on and off.
 */

export type Suspicion = 'origin' | 'oversize' | 'flood' | 'capacity' | 'junk'

const WINDOW_MS = 10_000
const CALM_MS = 15_000
/**
 * The guard must not become the weak spot itself: during a flood it keeps at most this many events
 * (far above what level 3 needs) and re-reads the window at most every EVALUATE_MS.
 */
const MAX_NOTES = 5000
const EVALUATE_MS = 100

/** How much one event of each kind counts: a frame over the limit is a deliberate act, a stray message may not be. */
const WEIGHT: Record<Suspicion, number> = { origin: 1, oversize: 5, flood: 5, capacity: 1, junk: 1 }

/** Score over the window needed to enter each level. */
const ENTRY: Record<1 | 2 | 3, number> = { 1: 15, 2: 80, 3: 400 }

const FORMS: Record<Suspicion, [string, string, string]> = {
  origin: ['подключение с чужого origin', 'подключения с чужого origin', 'подключений с чужого origin'],
  oversize: ['кадр больше 4 КБ', 'кадра больше 4 КБ', 'кадров больше 4 КБ'],
  flood: ['шквал сообщений', 'шквала сообщений', 'шквалов сообщений'],
  capacity: ['подключение сверх предела', 'подключения сверх предела', 'подключений сверх предела'],
  junk: ['непрошеное сообщение', 'непрошеных сообщения', 'непрошеных сообщений'],
}

const plural = (count: number, [one, few, many]: [string, string, string]) => {
  const tens = count % 100
  const ones = count % 10
  if (tens >= 11 && tens <= 14) return many
  if (ones === 1) return one
  if (ones >= 2 && ones <= 4) return few
  return many
}

export type Guard = {
  note: (kind: Suspicion) => void
  /** Re-reads the window; call once a second so the level can calm down without new events. */
  tick: () => void
  level: () => ThreatLevel
  /** Events in the window by kind, for /health. */
  counts: () => Partial<Record<Suspicion, number>>
}

export const createGuard = ({
  onChange,
  now = Date.now,
}: {
  onChange: (level: ThreatLevel, cause: string) => void
  now?: () => number
}): Guard => {
  let notes: { at: number; kind: Suspicion }[] = []
  let level: ThreatLevel = 0
  let calmSince: number | null = null
  let evaluatedAt = -Infinity

  const counts = () => {
    const result: Partial<Record<Suspicion, number>> = {}
    notes.forEach(({ kind }) => (result[kind] = (result[kind] ?? 0) + 1))
    return result
  }

  /** "за 10 с: 300 подключений с чужого origin, 2 кадра больше 4 КБ", the busiest kind first. */
  const describe = () =>
    `за 10 с: ${Object.entries(counts())
      .sort((a, b) => b[1] * WEIGHT[b[0] as Suspicion] - a[1] * WEIGHT[a[0] as Suspicion])
      .map(([kind, count]) => `${count} ${plural(count, FORMS[kind as Suspicion])}`)
      .join(', ')}`

  const evaluate = () => {
    const time = now()
    evaluatedAt = time
    notes = notes.filter((note) => time - note.at < WINDOW_MS)
    const score = notes.reduce((sum, note) => sum + WEIGHT[note.kind], 0)
    const target = (score >= ENTRY[3] ? 3 : score >= ENTRY[2] ? 2 : score >= ENTRY[1] ? 1 : 0) as ThreatLevel

    if (target > level) {
      level = target
      calmSince = null
      onChange(level, describe())
      return
    }
    if (level === 0) return
    if (score >= ENTRY[level as 1 | 2 | 3] / 2) {
      calmSince = null
      return
    }
    calmSince ??= time
    if (time - calmSince < CALM_MS) return
    level = (level - 1) as ThreatLevel
    calmSince = level ? time : null
    onChange(level, `атака стихла: ${CALM_MS / 1000} с ниже порога`)
  }

  return {
    note: (kind) => {
      if (notes.length < MAX_NOTES) notes.push({ at: now(), kind })
      if (now() - evaluatedAt >= EVALUATE_MS) evaluate()
    },
    tick: evaluate,
    level: () => level,
    counts,
  }
}
