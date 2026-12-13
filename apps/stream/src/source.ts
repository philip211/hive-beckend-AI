import type { HiveMessage, ThreatLevel } from '@hive/contracts'
import { createDerivedFeed, startHiveSimulation, type FeedListener } from '@hive/simulation'

/**
 * Where hive.stream gets the hive from: the scripted simulation or the live bus. The server only
 * greets, broadcasts and guards; the source decides what the hive is.
 */
export type HiveSource = {
  snapshot: () => Extract<HiveMessage, { type: 'snapshot' }>
  /** Scenario position; null for a real hive, which has no script. */
  scenario: () => Extract<HiveMessage, { type: 'scenario' }> | null
  /** Jump the script to a moment; a real hive has no script to jump. */
  jump?: (at: number) => void
  /** A person's decision on a plan or storage change (1.5); returns why it was refused, or null. `by` says where it came from. */
  decide?: (subject: 'plan' | 'storage', id: string, decision: 'approve' | 'reject', by?: string) => string | null
  /** A backup request from the console (1.10): back up, drill, a point-in-time copy, removing it; returns why it was refused, or null. */
  backup?: (action: 'backup' | 'drill' | 'copy' | 'drop-copy', target: number | undefined, by: string) => string | null
  /** Follows one cell's event feed: its recent lines at once, then each new one; returns the unwatch. */
  watch?: (cellId: string, listener: FeedListener) => () => void
  /** The guard's threat level, for a source that draws it. */
  guard?: (level: ThreatLevel, cause: string) => void
  stop: () => void
}

export type HiveSourceFactory = (broadcast: (message: HiveMessage) => void) => HiveSource

/** The scripted hive; its cell feeds are made from its own messages and say they are a demo. */
export const simulationSource =
  (cells: number): HiveSourceFactory =>
  (broadcast) => {
    const feed = createDerivedFeed('simulation')
    const simulation = startHiveSimulation(cells, (message) => {
      feed.observe(message)
      broadcast(message)
    })
    return { ...simulation, watch: feed.watch }
  }
