/**
 * W3C Trace Context (traceparent), the format OpenTelemetry reads:
 * `00-<32 hex trace id>-<16 hex span id>-<2 hex flags>`. Every event carries one, so a chain of
 * decisions across cells shows as one trace: a reaction keeps the trace id and gets its own span id.
 */

export const TRACEPARENT = '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'

const randomHex = (bytes: number) =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('')

export const newSpanId = () => randomHex(8)

export const formatTraceparent = (traceId: string, spanId = newSpanId()) => `00-${traceId}-${spanId}-01`

export const parseTraceparent = (header: string | undefined) => {
  const match = header ? /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(header) : null
  if (!match || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return null
  return { traceId: match[1], spanId: match[2], sampled: (Number.parseInt(match[3], 16) & 1) === 1 }
}

/** A traceparent for an event caused by another: same trace, new span. Without a cause, a new trace. */
export const childTraceparent = (parent?: string) => {
  const parsed = parseTraceparent(parent)
  return formatTraceparent(parsed?.traceId ?? randomHex(16))
}

export const traceIdOf = (traceparent: string) => parseTraceparent(traceparent)?.traceId ?? null
