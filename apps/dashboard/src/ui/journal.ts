import type { HiveEvent, HiveEventKind } from '../state/hiveStore'
import type { HiveCell } from '@hive/contracts'

/** Journal filters: by what kind of trace a line is. */
export type JournalTopic = 'all' | 'failures' | 'mechanisms' | 'queen'

export const JOURNAL_TOPICS: { id: JournalTopic; label: string }[] = [
  { id: 'all', label: 'Все' },
  { id: 'failures', label: 'Сбои и лечение' },
  { id: 'mechanisms', label: 'Реакции улья' },
  { id: 'queen', label: 'Матка и планы' },
]

const TOPIC_OF: Record<HiveEventKind, Exclude<JournalTopic, 'all'>> = {
  error: 'failures',
  offline: 'failures',
  recovered: 'failures',
  quarantine: 'failures',
  respawn: 'failures',
  'breaker-open': 'failures',
  'breaker-closed': 'failures',
  tremble: 'mechanisms',
  alarm: 'mechanisms',
  anomaly: 'mechanisms',
  winter: 'mechanisms',
  spring: 'mechanisms',
  'stop-signal': 'mechanisms',
  'swarm-started': 'mechanisms',
  'swarm-settled': 'mechanisms',
  promoted: 'mechanisms',
  'queen-silent': 'queen',
  'queen-elected': 'queen',
  'plan-proposed': 'queen',
  'plan-approved': 'queen',
  'plan-rejected': 'queen',
  'plan-applied': 'queen',
  'forecast-checked': 'queen',
  'plan-reverted': 'queen',
}

export const topicOf = (kind: HiveEventKind) => TOPIC_OF[kind]

/** Lines that match the topic and, if one is chosen, belong to a cell of that group. */
export const filterJournal = (events: HiveEvent[], cells: Record<string, HiveCell>, topic: JournalTopic, group: string | null) =>
  events.filter(
    (event) =>
      (topic === 'all' || TOPIC_OF[event.kind] === topic) && (!group || (!!event.cellId && cells[event.cellId]?.group === group)),
  )

/** How many journal lines share each trace: a chain worth opening has more than one. */
export const chainSizes = (events: HiveEvent[]) => {
  const sizes = new Map<string, number>()
  events.forEach((event) => {
    if (event.traceId) sizes.set(event.traceId, (sizes.get(event.traceId) ?? 0) + 1)
  })
  return sizes
}

/** One chain of decisions, from the cause to the last reaction: oldest first, unlike the journal. */
export const chainOf = (events: HiveEvent[], traceId: string) => events.filter((event) => event.traceId === traceId).reverse()

/** How many lines of each kind arrived since `since`, for the journal's summary. */
export const countSince = (events: HiveEvent[], since: number) => {
  const counts = { failures: 0, recovered: 0, quarantine: 0, alarms: 0, plans: 0 }
  for (const event of events) {
    if (event.at < since) continue
    if (event.kind === 'error' || event.kind === 'offline' || event.kind === 'breaker-open') counts.failures += 1
    if (event.kind === 'recovered' || event.kind === 'respawn' || event.kind === 'breaker-closed') counts.recovered += 1
    if (event.kind === 'quarantine') counts.quarantine += 1
    if (event.kind === 'alarm') counts.alarms += 1
    if (event.kind === 'plan-proposed') counts.plans += 1
  }
  return counts
}
