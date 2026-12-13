import type { StorageChange, StorageSnapshot } from '@hive/contracts'
import { adviseStorage, toStorageChange, type AdviseOptions } from '@hive/storage'

/**
 * Storage advice on the live hive (ADR-0009). The collector publishes a snapshot of each app's
 * database every minute; rates need two snapshots, so each new one is compared with the oldest kept
 * one at least MIN_WINDOW_MS older and at most WINDOW_MS. What the rules find is shown as advice, and
 * the card says so: the live hive builds indexes (the queen turns that finding into a plan, and
 * storagePlans.ts shows it), but nothing could apply a cache, a partition or a JSONB column.
 */

/** Rates over up to an hour: long enough that a short burst does not decide alone. */
export const WINDOW_MS = 60 * 60_000
/** Shorter than this, two snapshots say little about a week. */
export const MIN_WINDOW_MS = 5 * 60_000
/** A piece of advice no rule repeated for this long is dropped. */
export const ADVICE_KEPT_MS = 24 * 3600_000
const SHOWN = 30

export const ADVICE_NOTE = 'Пока это совет: живой улей сам строит только индексы, а кэш, партиции и колонки из JSONB оркестратор применять не умеет.'

export const createStorageAdvice = (options: Partial<AdviseOptions> = {}) => {
  const snapshots = new Map<string, StorageSnapshot[]>()
  const advice = new Map<string, { change: StorageChange; lastSeen: number }>()
  let shown = '[]'

  const list = (): StorageChange[] =>
    [...advice.values()]
      .map((entry) => entry.change)
      .sort((a, b) => b.proposedAt - a.proposedAt)
      .slice(0, SHOWN)

  return {
    list,
    /** Takes one snapshot; returns the advice when it changed, or null. */
    snapshot: (current: StorageSnapshot): StorageChange[] | null => {
      const kept = (snapshots.get(current.app) ?? []).filter((old) => old.at < current.at && current.at - old.at <= WINDOW_MS)
      const previous = kept.find((old) => current.at - old.at >= MIN_WINDOW_MS)
      snapshots.set(current.app, [...kept, current])

      if (previous) {
        for (const proposal of adviseStorage(previous, current, options)) {
          // an index is the queen's to propose: it runs as a plan, not as advice
          if (proposal.rule === 'index') continue
          const fresh = toStorageChange(proposal)
          const known = advice.get(fresh.id)
          advice.set(fresh.id, {
            lastSeen: current.at,
            // the newest numbers, but the first time it was advised stays its time
            change: { ...fresh, status: 'advised', proposedAt: known?.change.proposedAt ?? current.at, explanation: `${fresh.explanation} ${ADVICE_NOTE}` },
          })
        }
      }
      for (const [id, entry] of advice) if (current.at - entry.lastSeen > ADVICE_KEPT_MS) advice.delete(id)

      const next = JSON.stringify(list())
      if (next === shown) return null
      shown = next
      return list()
    },
  }
}
