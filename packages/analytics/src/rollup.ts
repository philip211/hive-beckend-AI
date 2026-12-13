import type { ChangeMetric, HiveCell, HiveMessage, SignalKind } from '@hive/contracts'

/**
 * Rollups: what every group looked like, minute by minute and hour by hour. The recorder samples the
 * cells it knows from hive.stream messages every few seconds and folds the samples into one row per
 * group and minute; finished minutes fold into hours. The store keeps them in memory by default; the
 * stream of a live hive writes them through to Postgres (history.ts), so the history survives a restart.
 */

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const WEEK = 7 * DAY

/** One group over one minute or one hour: averages of the samples. rps is null where no cell reports it. */
export type Row = { at: number; cells: number; load: number; rps: number | null; failing: number; offline: number; trembling: number }

export const valueOf = (row: Row, metric: ChangeMetric) => row[metric]

export type Scale = 'minute' | 'hour'

export type RollupStore = {
  add: (group: string, scale: Scale, row: Row) => void
  get: (group: string, scale: Scale, at: number) => Row | undefined
  groups: () => string[]
  /** Start of the oldest row, or null when nothing is recorded. */
  oldest: () => number | null
  prune: (scale: Scale, before: number) => void
}

export const createMemoryStore = (): RollupStore => {
  const series: Record<Scale, Map<string, Map<number, Row>>> = { minute: new Map(), hour: new Map() }
  let oldest: number | null = null
  return {
    add: (group, scale, row) => {
      const rows = series[scale].get(group) ?? new Map<number, Row>()
      rows.set(row.at, row)
      series[scale].set(group, rows)
      if (oldest === null || row.at < oldest) oldest = row.at
    },
    get: (group, scale, at) => series[scale].get(group)?.get(at),
    groups: () => [...new Set([...series.minute.keys(), ...series.hour.keys()])],
    oldest: () => oldest,
    prune: (scale, before) => {
      series[scale].forEach((rows) => rows.forEach((_, at) => at < before && rows.delete(at)))
      const left = [...series.minute.values(), ...series.hour.values()].flatMap((rows) => [...rows.keys()])
      oldest = left.length ? Math.min(...left) : null
    },
  }
}

/** A signal the hive gave, kept for the period's list of events. */
export type RecordedEvent = { id: string; kind: SignalKind; at: number; group?: string; cellId?: string; detail?: string; cause?: string }

/** Where recorded events go besides memory: the live stream writes them to Postgres (history.ts). */
export type EventLog = {
  add: (event: RecordedEvent) => void
  prune: (before: number) => void
}

export type RecorderOptions = {
  store?: RollupStore
  /** Events recorded before, oldest first: what the history loaded after a restart. */
  events?: RecordedEvent[]
  eventLog?: EventLog
  minuteRetentionMs?: number
  hourRetentionMs?: number
  eventRetentionMs?: number
  maxEvents?: number
}

type Sums = { at: number; n: number; cells: number; load: number; rps: number; rpsSamples: number; failing: number; offline: number; trembling: number }

const empty = (at: number): Sums => ({ at, n: 0, cells: 0, load: 0, rps: 0, rpsSamples: 0, failing: 0, offline: 0, trembling: 0 })

const rowOf = (sums: Sums): Row => ({
  at: sums.at,
  cells: sums.cells / sums.n,
  load: sums.load / sums.n,
  rps: sums.rpsSamples ? sums.rps / sums.rpsSamples : null,
  failing: sums.failing / sums.n,
  offline: sums.offline / sums.n,
  trembling: sums.trembling / sums.n,
})

/** Hours fold minute rows, so a sample is counted once whatever the minute's number of samples. */
const addRow = (sums: Sums, row: Row) => {
  sums.n += 1
  sums.cells += row.cells
  sums.load += row.load
  sums.failing += row.failing
  sums.offline += row.offline
  sums.trembling += row.trembling
  if (row.rps !== null) {
    sums.rps += row.rps
    sums.rpsSamples += 1
  }
}

export type Recorder = ReturnType<typeof createRecorder>

export const createRecorder = ({
  store = createMemoryStore(),
  minuteRetentionMs = 2 * DAY,
  hourRetentionMs = 5 * WEEK,
  eventRetentionMs = DAY + HOUR,
  maxEvents = 20_000,
  events: recorded = [],
  eventLog,
}: RecorderOptions = {}) => {
  const cells = new Map<string, HiveCell>()
  const events: RecordedEvent[] = recorded.slice(-maxEvents)
  // A signal heard twice (the stream replays plans after a restart, with the same id) is one event.
  const known = new Set(events.map((event) => event.id))
  const minutes = new Map<string, Sums>()
  const hours = new Map<string, Sums>()
  let demo = false
  let eventKey = 0

  const observe = (message: HiveMessage) => {
    switch (message.type) {
      case 'snapshot':
        cells.clear()
        message.cells.forEach((cell) => cells.set(cell.id, cell))
        return
      case 'update':
        for (const change of message.cells) {
          const known = cells.get(change.id)
          cells.set(change.id, known ? { ...known, ...change } : ({ name: change.id, group: 'unknown', status: 'idle', load: 0, tier: 'core', brood: false, updatedAt: 0, ...change } as HiveCell))
        }
        return
      case 'remove':
        message.ids.forEach((id) => cells.delete(id))
        return
      case 'scenario':
        // Only a simulator sends scenario frames: the history it leaves is a demo's.
        demo = true
        return
      case 'signal': {
        const { signal } = message
        if (signal.kind === 'queen-heartbeat' || signal.kind === 'dance') return
        if (signal.id && known.has(signal.id)) return
        const cell = signal.cellId ? cells.get(signal.cellId) : undefined
        const event: RecordedEvent = {
          id: signal.id ?? `event-${signal.at}-${(eventKey += 1)}`,
          kind: signal.kind,
          at: signal.at,
          ...(cell ? { group: cell.group } : {}),
          ...(signal.cellId ? { cellId: signal.cellId } : {}),
          ...(signal.detail ? { detail: signal.detail } : {}),
          ...(signal.cause ? { cause: signal.cause } : {}),
        }
        events.push(event)
        known.add(event.id)
        eventLog?.add(event)
        if (events.length > maxEvents) forget(events.length - maxEvents)
        return
      }
      default:
        return
    }
  }

  const forget = (count: number) => events.splice(0, count).forEach((event) => known.delete(event.id))

  /**
   * The hour a minute belongs to, when it is not open yet. Minutes of it already in the store count:
   * after a restart in the middle of an hour, its row still covers the whole hour.
   */
  const openHour = (group: string, hourAt: number, before: number) => {
    const sums = empty(hourAt)
    for (let at = hourAt; at < before; at += MINUTE) {
      const row = store.get(group, 'minute', at)
      if (row) addRow(sums, row)
    }
    return sums
  }

  const closeHour = (group: string, sums: Sums) => {
    if (sums.n) store.add(group, 'hour', rowOf(sums))
  }

  const closeMinute = (group: string, sums: Sums) => {
    if (!sums.n) return
    const row = rowOf(sums)
    store.add(group, 'minute', row)
    const hourAt = row.at - (row.at % HOUR)
    let hour = hours.get(group)
    if (hour && hour.at !== hourAt) {
      closeHour(group, hour)
      hour = undefined
    }
    hour ??= openHour(group, hourAt, row.at)
    addRow(hour, row)
    hours.set(group, hour)
  }

  /** Takes one sample of every group; a minute that has ended becomes a row. */
  const sample = (now = Date.now()) => {
    const minuteAt = now - (now % MINUTE)
    const groups = new Map<string, HiveCell[]>()
    cells.forEach((cell) => groups.set(cell.group, [...(groups.get(cell.group) ?? []), cell]))

    // Minutes that ended close first, including those of groups that have no cells any more.
    minutes.forEach((sums, group) => {
      if (sums.at === minuteAt) return
      closeMinute(group, sums)
      minutes.delete(group)
    })

    groups.forEach((members, group) => {
      const sums = minutes.get(group) ?? empty(minuteAt)
      const reporting = members.filter((cell) => cell.rps !== undefined)
      sums.n += 1
      sums.cells += members.length
      // Load is the average of the cells that work: a failed or sleeping cell has no load, it has a status.
      const working = members.filter((cell) => cell.status === 'active' || cell.status === 'idle')
      sums.load += working.length ? working.reduce((total, cell) => total + cell.load, 0) / working.length : 0
      sums.failing += members.filter((cell) => cell.status === 'error' || cell.status === 'quarantine').length
      sums.offline += members.filter((cell) => cell.status === 'offline').length
      sums.trembling += members.filter((cell) => cell.trembling).length
      if (reporting.length) {
        sums.rps += reporting.reduce((total, cell) => total + (cell.rps ?? 0), 0)
        sums.rpsSamples += 1
      }
      minutes.set(group, sums)
    })

    prune(now)
  }

  let prunedAt = 0
  const prune = (now: number) => {
    if (now - prunedAt < HOUR) return
    prunedAt = now
    store.prune('minute', now - minuteRetentionMs)
    store.prune('hour', now - hourRetentionMs)
    const keepFrom = now - eventRetentionMs
    const drop = events.findIndex((event) => event.at >= keepFrom)
    forget(drop < 0 ? events.length : drop)
    eventLog?.prune(keepFrom)
  }

  return { observe, sample, store, events: () => events, demo: () => demo, group: (cellId: string) => cells.get(cellId)?.group }
}
