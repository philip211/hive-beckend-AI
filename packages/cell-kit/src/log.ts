/**
 * Structured logs: one JSON object per line, with the cell name and, when there is one, the trace id,
 * so a log line found in an incident leads straight to its trace.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
export type LogFields = Record<string, unknown>
export type Log = Record<LogLevel, (message: string, fields?: LogFields) => void> & { child: (fields: LogFields) => Log }

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

const serialize = (value: unknown) => (value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value)

export const createLog = (
  base: LogFields,
  {
    level = (process.env.HIVE_LOG_LEVEL as LogLevel | undefined) ?? 'info',
    write = (line: string): unknown => process.stdout.write(`${line}\n`),
  }: { level?: LogLevel; write?: (line: string) => unknown } = {},
): Log => {
  const emit = (at: LogLevel, message: string, fields: LogFields = {}) => {
    if (ORDER[at] < ORDER[level]) return
    const entries = Object.entries({ ...base, ...fields }).map(([key, value]) => [key, serialize(value)])
    write(JSON.stringify({ time: new Date().toISOString(), level: at, message, ...Object.fromEntries(entries) }))
  }
  return {
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    child: (fields) => createLog({ ...base, ...fields }, { level, write }),
  }
}
