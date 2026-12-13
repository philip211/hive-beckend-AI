import type { CellEvent, HiveMessage } from '@hive/contracts'

/**
 * The event feed of the cell the inspector has open, as the cell terminal prints it. Kept outside React
 * state like the history: lines can arrive many times a second, and only the terminal reads them.
 */

/** Lines the terminal keeps; older ones fall off the top. */
export const FEED_LENGTH = 5000

/** A line the stream left out: the requests it sampled away under load. */
export type SkippedLine = { id: string; at: number; kind: 'skipped'; summary: string; count: number }
export type FeedLine = CellEvent | SkippedLine

type Feed = { cellId: string | null; lines: FeedLine[]; version: number }

let feed: Feed = { cellId: null, lines: [], version: 0 }
const listeners = new Set<() => void>()
let skippedKey = 0

const changed = (next: Omit<Feed, 'version'>) => {
  feed = { ...next, version: feed.version + 1 }
  listeners.forEach((listener) => listener())
}

/** Starts a new feed for a cell (or none); whatever was printed before is cleared. */
export const resetFeed = (cellId: string | null) => changed({ cellId, lines: [] })

const skippedSummary = (count: number) => {
  const tail = count % 10 === 1 && count % 100 !== 11 ? 'запрос' : [2, 3, 4].includes(count % 10) && ![12, 13, 14].includes(count % 100) ? 'запроса' : 'запросов'
  return `пропущено ${count.toLocaleString('ru-RU')} ${tail}: сота отвечает чаще, чем терминал успевает показать`
}

/** Takes a cell-feed message; lines of a cell that is not open any more are dropped. */
export const receiveFeed = (message: Extract<HiveMessage, { type: 'cell-feed' }>) => {
  if (message.cellId !== feed.cellId) return
  const known = new Set(feed.lines.slice(-500).map((line) => line.id))
  const fresh: FeedLine[] = message.events.filter((event) => !known.has(event.id))
  if (message.skipped) {
    const at = fresh.at(-1)?.at ?? Date.now()
    fresh.push({ id: `skipped-${(skippedKey += 1)}`, at, kind: 'skipped', summary: skippedSummary(message.skipped), count: message.skipped })
  }
  if (!fresh.length) return
  const lines = [...feed.lines, ...fresh]
  changed({ cellId: feed.cellId, lines: lines.length > FEED_LENGTH ? lines.slice(lines.length - FEED_LENGTH) : lines })
}

export const subscribeFeed = (listener: () => void) => {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export const getFeed = () => feed
