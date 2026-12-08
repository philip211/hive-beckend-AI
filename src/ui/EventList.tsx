import type { HiveEvent } from '../state/hiveStore'
import { useHiveStore } from '../state/hiveStore'
import { formatAgo, plural } from './format'
import { useNow } from './hooks'
import { describeEvent, EVENT_TONE } from './labels'

/** Chains of decisions: how many lines share each trace, and which chain is open. */
export type ChainControls = {
  sizes: Map<string, number>
  open: string | null
  onOpen: (traceId: string | null) => void
}

type EventListProps = {
  events: HiveEvent[]
  /** Announce new lines to screen readers; only the main journal does. */
  live?: boolean
  /** Lines about the cell being looked at need no link to it. */
  currentCellId?: string
  /** Show why the hive did each thing, under the line. Short journals leave it out. */
  causes?: boolean
  /** Offer to follow a line's chain of decisions; only the journal screen does. */
  chains?: ChainControls
}

/** Journal lines; a line about a cell opens that cell. */
export const EventList = ({ events, live = false, currentCellId, causes = false, chains }: EventListProps) => {
  const cells = useHiveStore((state) => state.cells)
  const select = useHiveStore((state) => state.select)
  const now = useNow()

  return (
    <ol className="events" aria-live={live ? 'polite' : undefined}>
      {events.map((event) => {
        const { subject, text } = describeEvent(event, cells)
        const content = (
          <>
            <i aria-hidden="true" />
            <span className="event__text">
              {subject && <b>{subject} </b>}
              {text}
              {causes && event.cause && (
                <span className="event__cause">
                  <span className="visually-hidden">Причина: </span>
                  {event.cause}
                </span>
              )}
            </span>
            <time dateTime={new Date(event.at).toISOString()}>{formatAgo(event.at, now)}</time>
          </>
        )
        const className = `event event--${EVENT_TONE[event.kind]}`
        const linked = event.cellId && event.cellId !== currentCellId && cells[event.cellId]
        const chainSize = chains && event.traceId ? (chains.sizes.get(event.traceId) ?? 0) : 0
        return (
          <li key={event.key} data-cell={event.cellId} data-trace={event.traceId}>
            {linked ? (
              <button type="button" className={className} onClick={() => select(event.cellId ?? null)}>
                {content}
              </button>
            ) : (
              <div className={className}>{content}</div>
            )}
            {chains && chainSize > 1 && chains.open !== event.traceId && (
              <button type="button" className="event__chain" onClick={() => chains.onOpen(event.traceId ?? null)}>
                цепочка из {chainSize} {plural(chainSize, ['события', 'событий', 'событий'])}
              </button>
            )}
          </li>
        )
      })}
    </ol>
  )
}
