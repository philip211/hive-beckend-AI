import type { BaselineKind, ChangeMetric } from '@hive/contracts'
import { DAY, HOUR, MINUTE, valueOf, WEEK, type RollupStore } from './rollup.ts'

/**
 * The norm of a group's measure at a moment: a corridor around the median of comparable moments in its
 * own history. The best scale wins:
 * - week: the same hour of the week (and the hours either side) in up to five past weeks, from two;
 * - day: the same hour in up to seven past days, from three;
 * - hour: the minutes 70 to 10 before, from thirty. The last ten are left out, so a change that has
 *   just started is not already part of its own norm.
 */
export type Norm = { kind: BaselineKind; median: number; lo: number; hi: number; samples: number }

/** The narrowest a corridor may be, so a group that never changes does not raise an alarm at every wobble. */
const FLOOR: Record<ChangeMetric, (median: number) => number> = {
  load: () => 0.1,
  rps: (median) => Math.max(20, median * 0.25),
  failing: () => 1,
  offline: () => 1,
  trembling: () => 1,
}

/** History each norm needs before it is trusted, counted back from the moment it is wanted for. */
export const NEEDS: Record<BaselineKind, number> = { week: 2 * WEEK, day: 3 * DAY, hour: 40 * MINUTE }

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

const corridor = (kind: BaselineKind, metric: ChangeMetric, values: number[]): Norm => {
  const centre = median(values)
  // Median absolute deviation, scaled to a standard deviation: robust to the odd spike in the history.
  const spread = Math.max(3 * 1.4826 * median(values.map((value) => Math.abs(value - centre))), FLOOR[metric](centre))
  return { kind, median: centre, lo: Math.max(0, centre - spread), hi: centre + spread, samples: values.length }
}

const hourly = (store: RollupStore, group: string, metric: ChangeMetric, at: number, step: number, periods: number, need: number) => {
  const hour = at - (at % HOUR)
  const values: number[] = []
  let periodsFound = 0
  for (let k = 1; k <= periods; k += 1) {
    let found = false
    for (const shift of [-HOUR, 0, HOUR]) {
      const row = store.get(group, 'hour', hour - k * step + shift)
      const value = row && valueOf(row, metric)
      if (value === undefined || value === null) continue
      values.push(value)
      found = true
    }
    if (found) periodsFound += 1
  }
  return periodsFound >= need ? values : null
}

export const normOf = (store: RollupStore, group: string, metric: ChangeMetric, at: number): Norm | null => {
  const week = hourly(store, group, metric, at, WEEK, 5, 2)
  if (week) return corridor('week', metric, week)
  const day = hourly(store, group, metric, at, DAY, 7, 3)
  if (day) return corridor('day', metric, day)
  const minute = at - (at % MINUTE)
  const values: number[] = []
  for (let t = minute - 70 * MINUTE; t < minute - 10 * MINUTE; t += MINUTE) {
    const row = store.get(group, 'minute', t)
    const value = row && valueOf(row, metric)
    if (value !== undefined && value !== null) values.push(value)
  }
  return values.length >= 30 ? corridor('hour', metric, values) : null
}
