import type { HiveMessage } from '@hive/contracts'

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

const optionalString = (value: unknown) => value === undefined || typeof value === 'string'

const hasCellIds = (items: unknown) => Array.isArray(items) && items.every((item) => isObject(item) && typeof item.id === 'string')

/**
 * Reads one hive.stream frame. Anything that is not a well-formed message is dropped rather than
 * half-applied: a stream from another version of the backend should not break the dashboard.
 */
export const parseMessage = (data: unknown): HiveMessage | null => {
  if (typeof data !== 'string') return null
  let message: unknown
  try {
    message = JSON.parse(data)
  } catch {
    return null
  }
  if (!isObject(message)) return null

  switch (message.type) {
    case 'snapshot':
      return hasCellIds(message.cells) && (message.hive === undefined || isObject(message.hive)) && optionalString(message.protocol)
        ? (message as HiveMessage)
        : null
    case 'update':
      return hasCellIds(message.cells) ? (message as HiveMessage) : null
    case 'remove':
      return Array.isArray(message.ids) && message.ids.every((id) => typeof id === 'string') ? (message as HiveMessage) : null
    case 'hive':
      return isObject(message.state) ? (message as HiveMessage) : null
    case 'signal':
      return isObject(message.signal) &&
        typeof message.signal.kind === 'string' &&
        typeof message.signal.at === 'number' &&
        optionalString(message.signal.id) &&
        optionalString(message.signal.traceId) &&
        optionalString(message.signal.cause)
        ? (message as HiveMessage)
        : null
    case 'scenario':
      return isObject(message.scenario) &&
        typeof message.scenario.cycleSeconds === 'number' &&
        typeof message.scenario.second === 'number' &&
        Array.isArray(message.scenario.chapters)
        ? (message as HiveMessage)
        : null
    case 'cell-feed':
      return typeof message.cellId === 'string' &&
        Array.isArray(message.events) &&
        message.events.every(
          (event) => isObject(event) && typeof event.id === 'string' && typeof event.at === 'number' && typeof event.kind === 'string' && typeof event.summary === 'string',
        ) &&
        (message.skipped === undefined || typeof message.skipped === 'number')
        ? (message as HiveMessage)
        : null
    default:
      return null
  }
}

/**
 * Where the dashboard reads hive.stream from: VITE_HIVE_STREAM_URL, or during development
 * a `?stream=` parameter (`?stream=local` means the server from `npm run server`).
 * No address means the built-in simulation.
 */
export const streamUrl = (search: string, configured: string | undefined, dev: boolean) => {
  const requested = dev ? new URLSearchParams(search).get('stream') : null
  if (requested === 'local') return 'ws://127.0.0.1:8787/hive.stream'
  if (requested && /^wss?:\/\//.test(requested)) return requested
  return configured || undefined
}
