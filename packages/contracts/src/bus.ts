import { Type, type Static, type TObject, type TSchema } from 'typebox'
import { childTraceparent, TRACEPARENT } from './trace.ts'

/**
 * Every event of the hive, business event or signal, travels in one envelope compatible with
 * CloudEvents 1.0. CloudEvents allows only lowercase letters and digits in attribute names, so the
 * spec's ttlMs is spelled `ttlms` on the wire.
 *
 * Topics come in three families:
 * - app.<app>.<cell>.<event>.v<N>   business events of applications, stored in JetStream
 * - hive.sig.<signal>.<app>.<cell>  self-regulation signals, not stored: they have a TTL and fade
 * - hive.sys.<area>.<event>         control events, stored and audited
 *
 * A cell may publish only topics with its own <app>.<cell>; NATS permissions generated from its
 * manifest enforce that, so no cell can forge another cell's events.
 */

const TOKEN = /^[a-z][a-z0-9_-]*$/
const APP = /^(_system|[a-z][a-z0-9_-]*)$/

const checkToken = (name: string, token: string, rule = TOKEN) => {
  if (!rule.test(token)) throw new Error(`${name} "${token}" must be lowercase letters, digits, dashes and underscores`)
}

export type EventName = { app: string; cell: string; event: string; version: number }

const checkName = ({ app, cell, event, version }: EventName) => {
  checkToken('app', app)
  checkToken('cell', cell)
  checkToken('event', event)
  if (!Number.isInteger(version) || version < 1) throw new Error(`version ${version} must be a positive integer`)
}

/** CloudEvents type of a business event: `letok.orders.created.v1`. */
export const eventType = (name: EventName) => (checkName(name), `${name.app}.${name.cell}.${name.event}.v${name.version}`)

/** NATS topic of a business event: `app.letok.orders.created.v1`. */
export const appTopic = (name: EventName) => `app.${eventType(name)}`

/** Schema registry reference: `letok.orders.created@1`. */
export const schemaRef = (name: EventName) => (checkName(name), `${name.app}.${name.cell}.${name.event}@${name.version}`)

/** Splits a business topic back into its parts, or null for a topic outside the rule. */
export const parseAppTopic = (topic: string): EventName | null => {
  const match = /^app\.([a-z][a-z0-9_-]*)\.([a-z][a-z0-9_-]*)\.([a-z][a-z0-9_-]*)\.v([1-9]\d*)$/.exec(topic)
  return match ? { app: match[1], cell: match[2], event: match[3], version: Number(match[4]) } : null
}

/** Topic of a signal from one cell: `hive.sig.tremble.letok.orders`. */
export const signalTopic = (signal: string, app: string, cell: string) => {
  checkToken('signal', signal)
  checkToken('app', app, APP)
  checkToken('cell', cell)
  return `hive.sig.${signal}.${app}.${cell}`
}

/**
 * Dead letters of a topic: events that failed every delivery attempt wait here for a person.
 * They live under their own root, so no stream of events and the dead-letter stream claim the same topic.
 */
export const deadLetterTopic = (topic: string) => `dlq.${topic}`

/** Identity of a cell instance, in the spirit of SPIFFE: `cell://letok/orders/7f3a`. */
export const cellSource = (app: string, cell: string, instance: string) => {
  checkToken('app', app, APP)
  checkToken('cell', cell)
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(instance)) throw new Error(`instance "${instance}" must be letters, digits, dashes and underscores`)
  return `cell://${app}/${cell}/${instance}`
}

export const parseCellSource = (source: string) => {
  const match = /^cell:\/\/(_system|[a-z][a-z0-9_-]*)\/([a-z][a-z0-9_-]*)\/([A-Za-z0-9_-]{1,64})$/.exec(source)
  return match ? { app: match[1], cell: match[2], instance: match[3] } : null
}

const UUID_V7 = '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
const ISO_TIME = '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?Z$'
const SOURCE = '^cell://(_system|[a-z][a-z0-9_-]*)/[a-z][a-z0-9_-]*/[A-Za-z0-9_-]{1,64}$'

/**
 * A UUIDv7: 48 bits of Unix milliseconds, then random bits. Ids sort by creation time, so a
 * primary key built from them keeps the index append-only instead of scattering writes like UUIDv4.
 */
export const newUuidV7 = (now = Date.now()) => {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  let time = now
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = time % 256
    time = Math.floor(time / 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const envelopeFields = {
  specversion: Type.Literal('1.0'),
  /** UUIDv7, the idempotency key: the bus deduplicates on it and consumers record it in processed_events. */
  id: Type.String({ pattern: UUID_V7 }),
  /** The cell instance that published the event. */
  source: Type.String({ pattern: SOURCE }),
  type: Type.String({ minLength: 1 }),
  /** When the fact happened, ISO-8601 in UTC. */
  time: Type.String({ pattern: ISO_TIME }),
  /** Id of the object the event is about, e.g. "order:42". Not the NATS topic. */
  subject: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  traceparent: Type.String({ pattern: TRACEPARENT }),
  /** Application the event belongs to; "_system" for the hive's own cells. */
  app: Type.String({ pattern: APP.source }),
  schemaref: Type.String({ minLength: 1 }),
  /** Signals only: lifetime in ms; after it the signal is dropped. */
  ttlms: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Signals only: strength from 0 to 1. */
  intensity: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
  /** Ed25519 signature, for critical event types. */
  sig: Type.Optional(Type.String({ minLength: 1 })),
}

/** Envelope fields of events that are not signals: no lifetime, no strength. */
const { ttlms: _ttlms, intensity: _intensity, ...lastingFields } = envelopeFields

export const HiveEvent = Type.Object({ ...envelopeFields, data: Type.Unknown() }, { additionalProperties: false, $id: 'hive.event@1' })
export type HiveEvent<Data = unknown> = Omit<Static<typeof HiveEvent>, 'data'> & { data: Data }

type CreateOptions = {
  source: string
  /** The event this one reacts to: the new event continues its trace. */
  causedBy?: { traceparent: string }
  subject?: string
  now?: number
}

/** What every definition shares: how to build, check and route events of one type. */
export type Definition<Data extends TObject> = {
  type: string
  schemaref: string
  data: Data
  /** The whole envelope with this data, for validation and the JSON Schema registry. */
  schema: TSchema
  /** The NATS topic an event of this type is published on. */
  topicOf: (event: HiveEvent) => string
}

const base = (source: string, { causedBy, subject, now = Date.now() }: Omit<CreateOptions, 'source'>) => {
  const identity = parseCellSource(source)
  if (!identity) throw new Error(`source "${source}" is not a cell identity`)
  return {
    identity,
    fields: {
      specversion: '1.0' as const,
      id: newUuidV7(now),
      source,
      time: new Date(now).toISOString(),
      ...(subject ? { subject } : {}),
      traceparent: childTraceparent(causedBy?.traceparent),
      app: identity.app,
    },
  }
}

export type EventDefinition<Data extends TObject> = Definition<Data> &
  EventName & {
    /** Fixed NATS topic: `app.<app>.<cell>.<event>.v<N>`. */
    topic: string
    create: (data: Static<Data>, options: CreateOptions) => HiveEvent<Static<Data>>
  }

/**
 * Declares a business event: its name and data schema. Only the cell named in it may publish it,
 * and the source of every event must be an instance of that cell.
 */
export const defineEvent = <Data extends TObject>(name: EventName, data: Data): EventDefinition<Data> => {
  const type = eventType(name)
  const ref = schemaRef(name)
  const topic = appTopic(name)
  return {
    ...name,
    type,
    schemaref: ref,
    topic,
    data,
    topicOf: () => topic,
    schema: Type.Object(
      { ...lastingFields, type: Type.Literal(type), app: Type.Literal(name.app), schemaref: Type.Literal(ref), data },
      { additionalProperties: false, $id: ref },
    ),
    create: (payload, { source, ...options }) => {
      const { identity, fields } = base(source, options)
      if (identity.app !== name.app || identity.cell !== name.cell) throw new Error(`${source} may not publish ${type}`)
      return { ...fields, type, schemaref: ref, data: payload }
    },
  }
}

export type SignalDefinition<Data extends TObject> = Definition<Data> & {
  signal: string
  ttlMs: number
  create: (data: Static<Data>, options: CreateOptions & { intensity: number }) => HiveEvent<Static<Data>>
}

/**
 * Declares a self-regulation signal. Signals are not stored: they fade (see signals.ts) and drop
 * out after their TTL, so the hive does not react to a problem that is gone.
 */
export const defineSignal = <Data extends TObject>(signal: string, ttlMs: number, data: Data): SignalDefinition<Data> => {
  checkToken('signal', signal)
  const type = `hive.sig.${signal}`
  const ref = `hive.sig.${signal}@1`
  return {
    signal,
    ttlMs,
    type,
    schemaref: ref,
    data,
    topicOf: (event) => {
      const identity = parseCellSource(event.source)
      if (!identity) throw new Error(`source "${event.source}" is not a cell identity`)
      return signalTopic(signal, identity.app, identity.cell)
    },
    schema: Type.Object(
      { ...lastingFields, ttlms: Type.Integer({ minimum: 1 }), intensity: Type.Number({ minimum: 0, maximum: 1 }), type: Type.Literal(type), schemaref: Type.Literal(ref), data },
      { additionalProperties: false, $id: ref },
    ),
    create: (payload, { source, intensity, ...options }) => {
      if (!(intensity >= 0 && intensity <= 1)) throw new Error(`intensity ${intensity} must be between 0 and 1`)
      const { fields } = base(source, options)
      return { ...fields, type, schemaref: ref, ttlms: ttlMs, intensity, data: payload }
    },
  }
}

export type SystemEventDefinition<Data extends TObject> = Definition<Data> & {
  create: (data: Static<Data>, options: CreateOptions) => HiveEvent<Static<Data>>
}

/**
 * Declares a control event `hive.sys.<area>.<event>`. The topic is fixed unless a keyed topic is
 * given, as for vitals: `hive.sys.cell.vitals.<cellId>`.
 */
export const defineSystemEvent = <Data extends TObject>(
  area: string,
  event: string,
  data: Data,
  keyedTopic?: (data: Static<Data>) => string,
): SystemEventDefinition<Data> => {
  checkToken('area', area)
  checkToken('event', event)
  const type = `hive.sys.${area}.${event}`
  const ref = `${type}@1`
  return {
    type,
    schemaref: ref,
    data,
    topicOf: (envelope) => (keyedTopic ? keyedTopic(envelope.data as Static<Data>) : type),
    schema: Type.Object(
      { ...lastingFields, type: Type.Literal(type), schemaref: Type.Literal(ref), data },
      { additionalProperties: false, $id: ref },
    ),
    create: (payload, { source, ...options }) => ({ ...base(source, options).fields, type, schemaref: ref, data: payload }),
  }
}
