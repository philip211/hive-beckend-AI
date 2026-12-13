/**
 * Structured logs: one JSON object per line, with the cell name and, when there is one, the trace id,
 * so a log line found in an incident leads straight to its trace.
 *
 * No secret and no personal data reaches a log, whatever a cell passes: the lines go to files
 * (.hive/logs, kept three days) and to terminals. A field whose name says it holds a secret or a person's
 * contact (password, token, secret, authorization, cookie, api key, init data, email, phone…) is written
 * as «[скрыто]», at any depth. In every string, the message and an error's message and stack included,
 * a password in a URL, a Bearer token, a JWT and an e-mail address are masked. Identifiers (order ids,
 * trace ids) stay: an incident needs them, and they name no one by themselves.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogFields = Record<string, unknown>
export type Log = Record<LogLevel, (message: string, fields?: LogFields) => void> & { child: (fields: LogFields) => Log }

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export const HIDDEN = '[скрыто]'
const SECRET_FIELD = /pass(word|wd)?$|passphrase|secret|token|authori[sz]ation|cookie|api[-_]?key|private[-_]?key|init[-_]?data|credential|e-?mail|phone/i
const MASKS: [RegExp, string][] = [
  // scheme://user:password@host → scheme://user:***@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+):[^\s@/]+@/gi, '$1:***@'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer ***'],
  [/\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]+/g, '[jwt]'],
  [/[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}/gi, '[email]'],
]

/** A string with secrets and contacts masked. */
export const scrub = (text: string) => MASKS.reduce((masked, [pattern, mask]) => masked.replace(pattern, mask), text)

const MAX_DEPTH = 5
const clean = (value: unknown, depth = 0): unknown => {
  if (typeof value === 'string') return scrub(value)
  if (value instanceof Error) return { name: value.name, message: scrub(value.message), ...(value.stack ? { stack: scrub(value.stack) } : {}) }
  if (value === null || typeof value !== 'object') return value
  if (depth >= MAX_DEPTH) return '[…]'
  if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, SECRET_FIELD.test(key) ? HIDDEN : clean(item, depth + 1)]))
}

export const createLog = (
  base: LogFields,
  {
    level = (process.env.HIVE_LOG_LEVEL as LogLevel | undefined) ?? 'info',
    write = (line: string): unknown => process.stdout.write(`${line}\n`),
  }: { level?: LogLevel; write?: (line: string) => unknown } = {},
): Log => {
  const emit = (at: LogLevel, message: string, fields: LogFields = {}) => {
    if (ORDER[at] < ORDER[level]) return
    const entries = Object.entries({ ...base, ...fields }).map(([key, value]) => [key, SECRET_FIELD.test(key) ? HIDDEN : clean(value)])
    write(JSON.stringify({ time: new Date().toISOString(), level: at, message: scrub(message), ...Object.fromEntries(entries) }))
  }
  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    child: (fields) => createLog({ ...base, ...fields }, { level, write }),
  }
}
