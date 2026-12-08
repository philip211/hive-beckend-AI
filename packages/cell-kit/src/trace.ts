import { parseTraceparent } from '@hive/contracts'
import { context, SpanKind, SpanStatusCode, trace, TraceFlags, type Span } from '@opentelemetry/api'

/**
 * Spans that continue the trace carried by an event's traceparent (format and parsing live in
 * @hive/contracts). Only @opentelemetry/api is used: without an SDK registered the spans cost
 * nothing; an app that registers the OpenTelemetry SDK gets them exported with no change to the cells.
 */

const tracer = () => trace.getTracer('@hive/cell-kit')

/** Runs work inside a span that continues the given trace; with no parent the work starts its own. */
export const inSpan = async <Result>(
  name: string,
  options: { traceparent?: string; kind?: SpanKind; attributes?: Record<string, string | number> },
  work: (span: Span) => Promise<Result>,
): Promise<Result> => {
  const parent = parseTraceparent(options.traceparent)
  const parentContext = parent
    ? trace.setSpanContext(context.active(), {
        traceId: parent.traceId,
        spanId: parent.spanId,
        traceFlags: parent.sampled ? TraceFlags.SAMPLED : TraceFlags.NONE,
        isRemote: true,
      })
    : context.active()
  return tracer().startActiveSpan(name, { kind: options.kind ?? SpanKind.INTERNAL, attributes: options.attributes }, parentContext, async (span) => {
    try {
      return await work(span)
    } catch (error) {
      span.recordException(error as Error)
      span.setStatus({ code: SpanStatusCode.ERROR, message: (error as Error).message })
      throw error
    } finally {
      span.end()
    }
  })
}

export { SpanKind }
