import {
  AUDITED_SYSTEM_TOPICS,
  deadLetterTopic,
  LATEST_ONLY_SYSTEM_TOPICS,
  type CellManifest,
  type Definition,
  type EventDefinition,
  type HiveEvent,
  type SignalDefinition,
} from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { AckPolicy, DeliverPolicy, jetstream, jetstreamManager, RetentionPolicy, StorageType, type JsMsg, type StreamConfig } from '@nats-io/jetstream'
import { connect, headers, nanos, type NatsConnection } from '@nats-io/transport-node'
import type { Static, TObject } from 'typebox'
import type { Log } from './log.ts'
import type { Metrics } from './metrics.ts'
import { APP_STREAM, durableName } from './permissions.ts'
import { inSpan, SpanKind } from './trace.ts'
import type { Vitals } from './vitals.ts'

/**
 * The bus: NATS with JetStream. Four streams, one per kind of traffic:
 * - HIVE_APP     app.>                 business events, a week, deduplicated by event id
 * - HIVE_SYS     hive.sys.(audited)    registrations, threat, winter, plans: a year, for the audit
 * - HIVE_VITALS  vitals and heartbeat  only the latest message per topic, a minute, in memory
 * - HIVE_DLQ     dlq.>                 dead letters, a month, for a person
 * Signals (hive.sig.>) are not stored at all: they fade, and a late one is worth nothing.
 */

export { APP_STREAM }
export const SYS_STREAM = 'HIVE_SYS'
export const VITALS_STREAM = 'HIVE_VITALS'
export const DEAD_LETTER_STREAM = 'HIVE_DLQ'

export type BusOptions = { servers: string; name: string; user?: string; pass?: string }

/** Connects to NATS; reconnects forever with jitter, so a restart of NATS does not take the cell down. */
export const connectBus = ({ servers, name, user, pass }: BusOptions) =>
  connect({ servers: servers.split(','), name, user, pass, maxReconnectAttempts: -1, reconnectTimeWait: 1_000, reconnectJitter: 500 })

const DAY = 24 * 60 * 60 * 1000

export const STREAMS: Partial<StreamConfig>[] = [
  { name: APP_STREAM, subjects: ['app.>'], max_age: nanos(7 * DAY), duplicate_window: nanos(2 * 60 * 1000), storage: StorageType.File },
  { name: SYS_STREAM, subjects: AUDITED_SYSTEM_TOPICS, max_age: nanos(365 * DAY), duplicate_window: nanos(2 * 60 * 1000), storage: StorageType.File },
  { name: VITALS_STREAM, subjects: LATEST_ONLY_SYSTEM_TOPICS, max_age: nanos(60 * 1000), max_msgs_per_subject: 1, storage: StorageType.Memory },
  { name: DEAD_LETTER_STREAM, subjects: ['dlq.>'], max_age: nanos(30 * DAY), storage: StorageType.File },
]

/** Creates or updates the streams. The admin does this (npm run hive -- up), not the cells. */
export const ensureStreams = async (nc: NatsConnection) => {
  const jsm = await jetstreamManager(nc)
  for (const stream of STREAMS) {
    const config = { ...stream, retention: RetentionPolicy.Limits } as StreamConfig
    try {
      await jsm.streams.info(config.name)
      await jsm.streams.update(config.name, config)
    } catch {
      await jsm.streams.add(config)
    }
  }
}

const envelopeHeaders = (event: HiveEvent) => {
  const header = headers()
  header.set('traceparent', event.traceparent)
  header.set('ce-type', event.type)
  header.set('Content-Type', 'application/cloudevents+json')
  return header
}

/** Publishes a stored event to a topic in JetStream, deduplicated by its id. The outbox relay uses this. */
export const publishTo = async (nc: NatsConnection, topic: string, event: HiveEvent) => {
  const ack = await jetstream(nc).publish(topic, JSON.stringify(event), { msgID: event.id, headers: envelopeHeaders(event) })
  return { duplicate: ack.duplicate, seq: ack.seq }
}

/** Publishes a stored event (business or control) on its definition's topic. */
export const publishEvent = <Data extends TObject>(nc: NatsConnection, definition: Definition<Data>, event: HiveEvent<Static<Data>>) =>
  publishTo(nc, definition.topicOf(event), event)

/** Publishes a signal on core NATS: no storage, no acknowledgement; whoever listens now hears it. */
export const publishSignal = <Data extends TObject>(nc: NatsConnection, definition: SignalDefinition<Data>, signal: HiveEvent<Static<Data>>) => {
  nc.publish(definition.topicOf(signal), JSON.stringify(signal), { headers: envelopeHeaders(signal) })
}

/** Listens to signals of one type from every cell, dropping any that does not match its contract. */
export const listenSignals = <Data extends TObject>(
  nc: NatsConnection,
  definition: SignalDefinition<Data>,
  onSignal: (signal: HiveEvent<Static<Data>>) => void,
  log: Log,
) => {
  const check = compileCheck(definition.schema, 'signal')
  const subscription = nc.subscribe(`${definition.type}.>`, {
    callback: (error, message) => {
      if (error) return log.warn('signal subscription failed', { error, type: definition.type })
      let signal: unknown
      try {
        signal = message.json()
      } catch {
        return log.warn('signal is not JSON', { subject: message.subject })
      }
      const problem = check(signal)
      if (problem) return log.warn('signal does not match its contract', { subject: message.subject, problem })
      onSignal(signal as HiveEvent<Static<Data>>)
    },
  })
  return { stop: () => subscription.unsubscribe() }
}

export type Decision = { action: 'ack' } | { action: 'retry'; delayMs: number } | { action: 'dead'; reason: string }

/**
 * What to do with a delivery. A malformed event never gets better, so it goes to dead letters at
 * once; a failed handler is retried with growing pauses until max_deliver, then goes to dead letters
 * too, instead of blocking the consumer forever.
 */
export const decide = ({
  outcome,
  deliveryCount,
  maxDeliver,
  backoffMs,
}: {
  outcome: { ok: true } | { ok: false; invalid: boolean; reason: string }
  deliveryCount: number
  maxDeliver: number
  backoffMs: number[]
}): Decision => {
  if (outcome.ok) return { action: 'ack' }
  if (outcome.invalid) return { action: 'dead', reason: `invalid: ${outcome.reason}` }
  if (deliveryCount >= maxDeliver) return { action: 'dead', reason: `failed ${deliveryCount} times: ${outcome.reason}` }
  return { action: 'retry', delayMs: backoffMs[Math.min(deliveryCount - 1, backoffMs.length - 1)] ?? 1_000 }
}

export type ConsumeOptions<Data extends TObject> = {
  nc: NatsConnection
  /** The consuming cell; the durable name and the right to read come from its manifest. */
  manifest: CellManifest
  definition: EventDefinition<Data>
  handle: (event: HiveEvent<Static<Data>>, context: { log: Log; deliveryCount: number }) => Promise<void>
  log: Log
  metrics?: Metrics
  vitals?: Vitals
  maxDeliver?: number
  /** How long a delivery may stay unacknowledged before JetStream sends it again. */
  ackWaitMs?: number
  backoffMs?: number[]
}

/**
 * Reads one business event type through a durable consumer, checks every event against its
 * contract and runs the handler inside a span that continues the producer's trace.
 */
export const consume = async <Data extends TObject>({
  nc,
  manifest,
  definition,
  handle,
  log,
  metrics,
  vitals,
  maxDeliver = 5,
  ackWaitMs = 30_000,
  backoffMs = [1_000, 5_000, 15_000, 60_000],
}: ConsumeOptions<Data>) => {
  if (!manifest.consumes.some((entry) => entry.subject === definition.topic)) {
    throw new Error(`${manifest.id} does not declare ${definition.topic} in consumes`)
  }
  const durable = durableName(manifest, definition.topic)
  const jsm = await jetstreamManager(nc)
  const config = {
    durable_name: durable,
    filter_subject: definition.topic,
    ack_policy: AckPolicy.Explicit,
    deliver_policy: DeliverPolicy.All,
    ack_wait: nanos(ackWaitMs),
    max_deliver: maxDeliver,
    max_ack_pending: 100,
  }
  try {
    await jsm.consumers.info(APP_STREAM, durable)
    await jsm.consumers.update(APP_STREAM, durable, config)
  } catch {
    await jsm.consumers.add(APP_STREAM, config)
  }

  const js = jetstream(nc)
  const check = compileCheck(definition.schema, 'event')
  const handled = metrics?.counter('bus_events_total', 'Events consumed, by result')
  const consumer = await js.consumers.get(APP_STREAM, durable)
  const messages = await consumer.consume({ max_messages: 50 })

  const deadLetter = async (message: JsMsg, reason: string) => {
    const header = headers()
    for (const [key, values] of message.headers ?? []) for (const value of values) header.append(key, value)
    header.set('Hive-Dead-Reason', reason.slice(0, 500))
    header.set('Hive-Deliveries', String(message.info.deliveryCount))
    await js.publish(deadLetterTopic(message.subject), message.data, { headers: header })
  }

  const handleMessage = async (message: JsMsg) => {
    const traceparent = message.headers?.get('traceparent') || undefined
    await inSpan(`consume ${definition.type}`, { traceparent, kind: SpanKind.CONSUMER, attributes: { 'messaging.destination': message.subject } }, async () => {
      let event: unknown
      try {
        event = message.json()
      } catch {
        event = undefined
      }
      const problem = event === undefined ? 'not JSON' : check(event)
      const envelope = event as HiveEvent<Static<Data>>
      const eventLog = log.child({ topic: message.subject, eventId: envelope?.id, traceparent: envelope?.traceparent })
      let outcome: Parameters<typeof decide>[0]['outcome'] = { ok: true }
      if (problem) {
        outcome = { ok: false, invalid: true, reason: problem }
      } else {
        const done = vitals?.begin()
        try {
          await handle(envelope, { log: eventLog, deliveryCount: message.info.deliveryCount })
          done?.(true)
        } catch (error) {
          done?.(false)
          outcome = { ok: false, invalid: false, reason: (error as Error).message }
        }
      }
      const decision = decide({ outcome, deliveryCount: message.info.deliveryCount, maxDeliver, backoffMs })
      if (decision.action === 'ack') {
        message.ack()
      } else if (decision.action === 'retry') {
        eventLog.warn('handler failed, will retry', { delayMs: decision.delayMs, deliveryCount: message.info.deliveryCount, reason: (outcome as { reason: string }).reason })
        message.nak(decision.delayMs)
      } else {
        try {
          await deadLetter(message, decision.reason)
          message.term(decision.reason)
          eventLog.error('event moved to dead letters', { reason: decision.reason })
        } catch (error) {
          // never drop an event: if the dead-letter stream is unreachable, ask for it again later
          eventLog.error('dead-letter publish failed, will retry', { error })
          message.nak(backoffMs.at(-1))
        }
      }
      handled?.inc({ consumer: durable, result: decision.action })
    })
  }

  const loop = (async () => {
    for await (const message of messages) await handleMessage(message)
  })()

  return {
    durable,
    stop: async () => {
      await messages.close()
      await loop
    },
  }
}
