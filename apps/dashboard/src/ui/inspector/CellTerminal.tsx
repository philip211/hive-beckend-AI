import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { CellEventKind, HiveCell } from '@hive/contracts'
import { CELL_EVENT_KINDS } from '@hive/contracts'
import { getFeed, resetFeed, subscribeFeed, type FeedLine } from '../../state/cellFeed'
import { useHiveStore } from '../../state/hiveStore'
import { FEED_KIND_LABEL, FEED_ORIGIN_LABEL } from '../labels'
import { Empty } from '../Empty'

/** Height of one line; fixed, so only the lines in view are drawn however long the feed grows. */
const ROW = 22
/** Lines drawn above and below the visible ones, so a fast scroll never shows a gap. */
const OVERSCAN = 12

const clock = (at: number) => {
  const date = new Date(at)
  const pad = (value: number, size = 2) => String(value).padStart(size, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
}

/** Follows the open cell: tells the stream which cell to send, and starts a clean feed for it. */
export const useCellWatch = (cellId: string) => {
  const control = useHiveStore((state) => state.control)
  useEffect(() => {
    // A new connection brings a new control: the stream gets the watch again and resends the backlog.
    resetFeed(cellId)
    control?.({ type: 'watch', cellId })
    return () => control?.({ type: 'watch', cellId: null })
  }, [cellId, control])
}

const matches = (line: FeedLine, hidden: Set<CellEventKind>, query: string) =>
  (line.kind === 'skipped' || !hidden.has(line.kind)) && (!query || line.summary.toLowerCase().includes(query))

/**
 * The cell's terminal: its event feed as a log, newest at the bottom. Every line is a real record of the
 * stream (or a demo one, and it says so); a click opens the record behind it.
 */
export const CellTerminal = ({ cell }: { cell: HiveCell }) => {
  useCellWatch(cell.id)
  const feed = useSyncExternalStore(subscribeFeed, getFeed)
  const cells = useHiveStore((state) => state.cells)
  const { select, hover, setWide } = useHiveStore.getState()
  const isWide = useHiveStore((state) => state.wide)

  const [hidden, setHidden] = useState<Set<CellEventKind>>(new Set())
  const [query, setQuery] = useState('')
  const [paused, setPaused] = useState<FeedLine[] | null>(null)
  const [follow, setFollow] = useState(true)
  const [openId, setOpenId] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [height, setHeight] = useState(240)
  const list = useRef<HTMLDivElement>(null)

  const source = paused ?? feed.lines
  const needle = query.trim().toLowerCase()
  const shown = useMemo(() => source.filter((line) => matches(line, hidden, needle)), [source, hidden, needle])
  const waiting = paused ? feed.lines.length - paused.length : 0
  const counts = useMemo(() => {
    const result = new Map<CellEventKind, number>()
    feed.lines.forEach((line) => line.kind !== 'skipped' && result.set(line.kind, (result.get(line.kind) ?? 0) + 1))
    return result
  }, [feed.lines])
  const origins = new Set(feed.lines.flatMap((line) => (line.kind === 'skipped' ? [] : [line.origin])))
  const demo = origins.size === 1 && origins.has('simulation')

  useLayoutEffect(() => {
    const element = list.current
    if (!element) return
    const observer = new ResizeObserver(() => setHeight(element.clientHeight))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  // Following: every new line scrolls the newest into view.
  useLayoutEffect(() => {
    if (follow && list.current) list.current.scrollTop = list.current.scrollHeight
  }, [follow, shown.length, height])

  const onScroll = () => {
    const element = list.current
    if (!element) return
    setScrollTop(element.scrollTop)
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < ROW
    if (follow !== atBottom) setFollow(atBottom)
  }

  const first = Math.max(0, Math.floor(scrollTop / ROW) - OVERSCAN)
  const last = Math.min(shown.length, Math.ceil((scrollTop + height) / ROW) + OVERSCAN)
  const open = openId ? feed.lines.find((line) => line.id === openId) : undefined
  const openEvent = open && open.kind !== 'skipped' ? open : undefined

  const toggleKind = (kind: CellEventKind) =>
    setHidden((previous) => {
      const next = new Set(previous)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })

  return (
    <section className="terminal" aria-label={`События соты ${cell.name}`}>
      <div className="terminal__bar">
        <div className="terminal__kinds" role="group" aria-label="Какие события показывать">
          {CELL_EVENT_KINDS.filter((kind) => counts.has(kind) || kind === 'vitals').map((kind) => (
            <button
              key={kind}
              type="button"
              className={`terminal__kind terminal__kind--${kind}`}
              aria-pressed={!hidden.has(kind)}
              onClick={() => toggleKind(kind)}
            >
              {FEED_KIND_LABEL[kind]}
              <span>{counts.get(kind) ?? 0}</span>
            </button>
          ))}
        </div>
        <div className="terminal__tools">
          <input
            className="terminal__search"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Найти в потоке"
            aria-label="Найти в потоке событий"
          />
          <button type="button" className="terminal__tool" aria-pressed={!!paused} onClick={() => setPaused(paused ? null : feed.lines)}>
            {paused ? (waiting ? `Продолжить, новых ${waiting}` : 'Продолжить') : 'Пауза'}
          </button>
          <button
            type="button"
            className="terminal__tool"
            aria-pressed={follow}
            onClick={() => {
              setFollow(true)
              setPaused(null)
            }}
          >
            {follow ? 'Следую за новыми' : 'К новым'}
          </button>
          <button type="button" className="terminal__tool" aria-pressed={isWide} onClick={() => setWide(!isWide)}>
            {isWide ? 'Свернуть' : 'Развернуть'}
          </button>
        </div>
      </div>

      <div className="terminal__list" ref={list} onScroll={onScroll} data-wide={isWide} tabIndex={0} aria-label="Поток событий, новые внизу">
        {shown.length ? (
          <div style={{ height: shown.length * ROW, position: 'relative' }}>
            {shown.slice(first, last).map((line, index) => (
              <button
                key={line.id}
                type="button"
                className={`terminal__line terminal__line--${line.kind}`}
                data-open={line.id === openId}
                style={{ top: (first + index) * ROW, height: ROW }}
                onClick={() => line.kind !== 'skipped' && setOpenId(line.id === openId ? null : line.id)}
                disabled={line.kind === 'skipped'}
              >
                <span className="terminal__time">{clock(line.at)}</span>
                <span className="terminal__tag">{line.kind === 'skipped' ? '' : FEED_KIND_LABEL[line.kind]}</span>
                <span className="terminal__text">{line.summary}</span>
              </button>
            ))}
          </div>
        ) : (
          <Empty className="terminal__empty">
            {feed.lines.length ? 'Под фильтр ничего не подходит.' : 'Ждём событий соты. Живая сота присылает сигнальный вектор раз в 5 с.'}
          </Empty>
        )}
      </div>

      <p className="terminal__foot">
        {demo ? 'Демо: события сгенерированы сценарием, не настоящей сотой.' : `${feed.lines.length.toLocaleString('ru-RU')} в памяти, хранится последние 5 000.`}
      </p>

      {openEvent && (
        <div className="terminal__record">
          <div className="terminal__record-head">
            <span>{FEED_ORIGIN_LABEL[openEvent.origin]}</span>
            <button type="button" className="terminal__tool" onClick={() => setOpenId(null)}>
              Закрыть
            </button>
          </div>
          {openEvent.traceId && (
            <p className="terminal__meta">
              Трейс <code>{openEvent.traceId}</code>
            </p>
          )}
          {openEvent.cellIds?.length ? (
            <p className="terminal__meta">
              Упомянуты:{' '}
              {openEvent.cellIds.map((id) => (
                <button
                  key={id}
                  type="button"
                  className="terminal__cell"
                  onMouseEnter={() => hover(id)}
                  onMouseLeave={() => hover(null)}
                  onFocus={() => hover(id)}
                  onBlur={() => hover(null)}
                  onClick={() => select(id)}
                  disabled={!cells[id]}
                >
                  {cells[id]?.name ?? id}
                </button>
              ))}
            </p>
          ) : null}
          <pre className="terminal__json">{JSON.stringify(openEvent.envelope, null, 2)}</pre>
        </div>
      )}
    </section>
  )
}
