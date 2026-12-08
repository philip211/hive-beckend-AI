import { Tremble } from '@hive/contracts'
import type { Cell } from './cell.ts'
import type { Backlog } from './outbox.ts'

/**
 * The tremble dance (3): a cell that cannot hand its work over fast enough says so. The outbox
 * backlog feeds the vitals (queue depth, handoff wait), and a wait above the limit becomes a
 * hive.sig.tremble signal whose intensity grows with the wait: at four times the limit it is full.
 * Signals from one instance replace each other, so repeating it every few seconds is safe.
 */
export const reportHandoff = (cell: Cell, limitMs = Number(process.env.HIVE_TREMBLE_MS ?? 250), everyMs = 5_000) => {
  let signalledAt = 0
  return ({ pending, oldestMs }: Backlog) => {
    cell.vitals.set({ queueDepth: pending, handoffWaitMs: oldestMs })
    if (oldestMs <= limitMs || Date.now() - signalledAt < everyMs) return
    signalledAt = Date.now()
    cell.signal(Tremble, { handoffWaitMs: oldestMs, limitMs }, Math.min(1, oldestMs / (4 * limitMs)))
    cell.log.warn('tremble: work waits to be handed over', { handoffWaitMs: oldestMs, limitMs, pending })
  }
}
