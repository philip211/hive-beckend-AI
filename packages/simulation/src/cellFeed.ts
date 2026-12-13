import type { CellEvent, CellEventKind, CellEventOrigin, CellUpdate, HiveCell, HiveMessage, HiveSignal, SignalKind } from '@hive/contracts'
import { newEventId } from '@hive/contracts'

/**
 * The event feed of one cell: what the cell terminal prints. Two parts:
 * - the hub keeps the recent lines of every cell and hands them to whoever watches that cell;
 * - the derived feed turns hive.stream messages into lines, for a source that has no raw events
 *   of its own (the scripted simulation). A live source records the CloudEvents it receives instead.
 */

/** Lines a hub keeps per cell, so a new watcher sees the recent past at once. */
export const FEED_BACKLOG = 200

export type FeedListener = (events: CellEvent[]) => void

export type FeedHub = {
  /** Adds a line to a cell's feed and passes it to the cell's watchers. */
  push: (cellId: string, event: CellEvent) => void
  /** Calls back with the backlog at once, then with every new line; returns the unwatch. */
  watch: (cellId: string, listener: FeedListener) => () => void
  /** Whether anyone watches the cell right now. */
  watched: (cellId: string) => boolean
  /** Drops a cell's backlog, e.g. once it has left the hive. Its watchers stay. */
  forget: (cellId: string) => void
}

export const createFeedHub = (backlog = FEED_BACKLOG): FeedHub => {
  const lines = new Map<string, CellEvent[]>()
  const listeners = new Map<string, Set<FeedListener>>()

  return {
    push: (cellId, event) => {
      const list = lines.get(cellId) ?? []
      list.push(event)
      if (list.length > backlog) list.splice(0, list.length - backlog)
      lines.set(cellId, list)
      listeners.get(cellId)?.forEach((listener) => listener([event]))
    },
    watch: (cellId, listener) => {
      const set = listeners.get(cellId) ?? new Set()
      set.add(listener)
      listeners.set(cellId, set)
      listener([...(lines.get(cellId) ?? [])])
      return () => {
        set.delete(listener)
        if (!set.size) listeners.delete(cellId)
      }
    },
    watched: (cellId) => !!listeners.get(cellId)?.size,
    forget: (cellId) => {
      lines.delete(cellId)
    },
  }
}

const percent = (share: number) => `${Math.round(share * 100)}%`

/** The cell's vector in one line, from what the stream knows about it. */
export const vitalsSummary = (cell: HiveCell) =>
  [
    `нагрузка ${percent(cell.load)}`,
    cell.queueDepth !== undefined && `очередь ${percent(cell.queueDepth)}${cell.threshold !== undefined ? ` (порог ${percent(cell.threshold)})` : ''}`,
    cell.handoffWaitMs !== undefined && `ожидание ${Math.round(cell.handoffWaitMs)} мс`,
    cell.rps !== undefined && `${Math.round(cell.rps)} запр/с`,
  ]
    .filter(Boolean)
    .join('  ')

const SIGNAL_WORDS: Record<SignalKind, string> = {
  tremble: 'тремор: затор на передаче',
  alarm: 'тревога',
  quarantine: 'снята с трафика на карантин',
  respawn: 'пересоздана из шаблона',
  promoted: 'новая версия',
  'queen-heartbeat': 'сердцебиение матки',
  'queen-silent': 'матка молчит',
  'queen-elected': 'выбрана новая матка',
  winter: 'зимний режим',
  spring: 'весна',
  'plan-proposed': 'матка предложила план',
  'plan-approved': 'план принят кворумом',
  'plan-rejected': 'план отклонён',
  'plan-applied': 'оркестратор применил план',
  'forecast-checked': 'кворум проверил прогноз матки',
  'plan-reverted': 'оркестратор откатил план',
  'stop-signal': 'стоп-сигнал конкурирующему плану',
  dance: 'танец',
  'breaker-open': 'предохранитель разомкнут',
  'breaker-closed': 'предохранитель замкнут',
  'swarm-started': 'роение началось',
  'swarm-settled': 'рой переехал',
  anomaly: 'стража заметила аномалию',
}

const kindOfSignal = (kind: SignalKind): CellEventKind => {
  if (kind.startsWith('plan-') || kind === 'stop-signal') return 'decision'
  if (kind === 'quarantine' || kind === 'respawn' || kind === 'promoted') return 'lifecycle'
  return 'signal'
}

/** What a change of status says about the cell, and in which colour. */
const statusLine = (before: HiveCell, after: HiveCell): { kind: CellEventKind; summary: string } | null => {
  if (before.status === after.status) return null
  const queue =
    after.queueDepth !== undefined && after.threshold !== undefined
      ? `: очередь ${percent(after.queueDepth)} ${after.queueDepth > after.threshold ? 'выше' : 'ниже'} порога ${percent(after.threshold)}`
      : ''
  switch (after.status) {
    case 'active':
      return { kind: 'lifecycle', summary: `взялась за работу${queue}` }
    case 'idle':
      return { kind: 'lifecycle', summary: `ждёт работы${queue}` }
    case 'error':
      return { kind: 'error', summary: 'ошибки выше нормы' }
    case 'offline':
      return { kind: 'lifecycle', summary: 'недоступна' }
    case 'asleep':
      return { kind: 'lifecycle', summary: 'уснула до весны: зимний режим' }
    case 'quarantine':
      return null // the quarantine signal says it, with its cause
  }
}

/** Throttle of vitals lines: the simulation changes a cell many times a second, a real cell reports every 5 s. */
const VITALS_EVERY_MS = 1000

export type DerivedFeed = FeedHub & {
  /** Every hive.stream message of the source goes through here. */
  observe: (message: HiveMessage) => void
}

/**
 * A feed made from hive.stream messages: vitals from cell updates (at most once a second while someone
 * watches), status changes, the signals that name the cell, and its leaving. Every line says it came
 * from the given origin, so a demo line is never shown as a real event.
 */
export const createDerivedFeed = (origin: CellEventOrigin = 'simulation', now = () => Date.now()): DerivedFeed => {
  const hub = createFeedHub()
  const cells = new Map<string, HiveCell>()
  const vitalsAt = new Map<string, number>()

  const line = (kind: CellEventKind, summary: string, envelope: unknown, extra: Partial<CellEvent> = {}): CellEvent => ({
    id: newEventId(),
    at: now(),
    kind,
    summary,
    origin,
    envelope,
    ...extra,
  })

  const vitals = (cell: HiveCell, force = false) => {
    const at = now()
    if (!force && at - (vitalsAt.get(cell.id) ?? -Infinity) < VITALS_EVERY_MS) return
    vitalsAt.set(cell.id, at)
    hub.push(cell.id, line('vitals', vitalsSummary(cell), { source: 'hive.stream', cell: { ...cell } }))
  }

  const update = (change: CellUpdate) => {
    const before = cells.get(change.id)
    if (!before) {
      const born = { name: change.id, group: 'unknown', status: 'idle', load: 0, tier: 'core', brood: false, updatedAt: now(), ...change } as HiveCell
      cells.set(born.id, born)
      hub.push(born.id, line('lifecycle', 'появилась в улье', { source: 'hive.stream', cell: born }))
      return
    }
    const after = { ...before, ...change }
    cells.set(after.id, after)
    if (!hub.watched(after.id)) return
    const status = statusLine(before, after)
    if (status) hub.push(after.id, line(status.kind, status.summary, { source: 'hive.stream', before: before.status, cell: { ...after } }))
    vitals(after)
  }

  const signal = (signal: HiveSignal) => {
    const named = [...new Set([signal.cellId, ...(signal.cellIds ?? [])].filter((id): id is string => !!id))]
    if (signal.kind === 'queen-heartbeat') return
    for (const id of named) {
      const others = named.filter((other) => other !== id)
      const words = [SIGNAL_WORDS[signal.kind], signal.detail, signal.cause && `(${signal.cause})`].filter(Boolean).join(' ')
      hub.push(
        id,
        line(kindOfSignal(signal.kind), words, signal, {
          ...(signal.id ? { id: signal.id } : {}),
          ...(signal.traceId ? { traceId: signal.traceId } : {}),
          ...(others.length ? { cellIds: others } : {}),
          at: signal.at,
        }),
      )
    }
  }

  const observe = (message: HiveMessage) => {
    switch (message.type) {
      case 'snapshot':
        cells.clear()
        message.cells.forEach((cell) => cells.set(cell.id, cell))
        return
      case 'update':
        message.cells.forEach(update)
        return
      case 'remove':
        message.ids.forEach((id) => {
          hub.push(id, line('lifecycle', 'ушла из улья', { source: 'hive.stream', id }))
          hub.forget(id)
          cells.delete(id)
          vitalsAt.delete(id)
        })
        return
      case 'signal':
        signal(message.signal)
        return
      default:
        return
    }
  }

  return {
    ...hub,
    observe,
    // A new watcher gets the cell's current vector at once, not after the next change.
    watch: (cellId, listener) => {
      const cell = cells.get(cellId)
      if (cell) vitals(cell, true)
      return hub.watch(cellId, listener)
    },
  }
}
