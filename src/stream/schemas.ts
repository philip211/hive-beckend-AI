import { PROTOCOL_VERSION } from './contract.ts'

/**
 * The schema registry of hive.stream: one JSON Schema (draft-07) per message type, for the version
 * in PROTOCOL_VERSION. The server checks every message against it before sending (server/validate.ts),
 * so a field nobody described cannot slip into the stream. A new field goes here and into types.ts
 * in the same change, with a minor version bump in contract.ts.
 *
 * Plain data: it can be read anywhere, while the validator that compiles it stays on the server.
 */

type Schema = Record<string, unknown>

const string: Schema = { type: 'string' }
const nonEmpty: Schema = { type: 'string', minLength: 1 }
const integer: Schema = { type: 'integer' }
const share: Schema = { type: 'number', minimum: 0, maximum: 1 }
const count: Schema = { type: 'integer', minimum: 0 }
const timestamp: Schema = { type: 'number', minimum: 0 }
const boolean: Schema = { type: 'boolean' }
const oneOf = (...values: (string | number)[]): Schema => ({ enum: values })

const object = (properties: Record<string, Schema>, required: string[] = Object.keys(properties)): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const arrayOf = (items: Schema): Schema => ({ type: 'array', items })

const nullable = (schema: Schema): Schema => ({ anyOf: [schema, { type: 'null' }] })

export const SIGNAL_KINDS = [
  'tremble',
  'alarm',
  'quarantine',
  'respawn',
  'promoted',
  'queen-heartbeat',
  'queen-silent',
  'queen-elected',
  'winter',
  'spring',
  'plan-proposed',
  'plan-approved',
  'plan-rejected',
  'stop-signal',
  'dance',
  'breaker-open',
  'breaker-closed',
  'swarm-started',
  'swarm-settled',
] as const

const cellFields: Record<string, Schema> = {
  id: nonEmpty,
  name: string,
  group: string,
  status: oneOf('idle', 'active', 'error', 'offline', 'quarantine', 'asleep'),
  load: share,
  tier: oneOf('core', 'mantle'),
  brood: boolean,
  app: string,
  rps: { type: 'number', minimum: 0 },
  threshold: share,
  queueDepth: share,
  handoffWaitMs: { type: 'number', minimum: 0 },
  trembling: boolean,
  version: string,
  stage: oneOf('canary', 'partial', 'full'),
  respawnedAt: timestamp,
  updatedAt: timestamp,
}

const cell = object(cellFields, ['id', 'name', 'group', 'status', 'load', 'tier', 'brood', 'updatedAt'])
const cellUpdate = object(cellFields, ['id'])

const queen = object(
  {
    state: oneOf('alive', 'silent', 'electing'),
    leader: string,
    candidates: arrayOf(string),
    lastHeartbeatAt: timestamp,
  },
  ['state', 'leader', 'lastHeartbeatAt'],
)

const plan = object(
  {
    id: nonEmpty,
    title: nonEmpty,
    reason: string,
    checks: arrayOf(
      object({
        key: oneOf('policy', 'dry-run', 'reviewer', 'canary'),
        state: oneOf('pending', 'running', 'passed', 'failed'),
      }),
    ),
    status: oneOf('voting', 'approved', 'rejected'),
    proposedAt: timestamp,
    rival: object({ title: nonEmpty, state: oneOf('voting', 'stopped') }),
  },
  ['id', 'title', 'checks', 'status', 'proposedAt'],
)

const hiveFields: Record<string, Schema> = {
  mode: oneOf('summer', 'winter'),
  threat: oneOf(0, 1, 2, 3),
  ladder: oneOf(0, 1, 2, 3, 4),
  queen,
  plan: nullable(plan),
  apps: arrayOf(object({ name: nonEmpty, instances: count, dance: share, ownHive: boolean }, ['name', 'instances', 'dance'])),
  breakers: arrayOf(object({ name: nonEmpty, state: oneOf('closed', 'open', 'half-open'), fallback: string })),
  swarm: nullable(object({ app: nonEmpty, stage: oneOf('migrating', 'settled'), progress: share, cells: count })),
}

const signal = object(
  {
    id: { type: 'string', pattern: '^[0-9a-f]{16}$' },
    traceId: { type: 'string', pattern: '^[0-9a-f]{32}$' },
    kind: oneOf(...SIGNAL_KINDS),
    cellId: nonEmpty,
    cellIds: arrayOf(nonEmpty),
    at: timestamp,
    detail: string,
    cause: nonEmpty,
  },
  ['id', 'traceId', 'kind', 'at'],
)

const message = (type: string, fields: Record<string, Schema>, required = Object.keys(fields)): Schema => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: `hive.stream/${type}@${PROTOCOL_VERSION}`,
  ...object({ type: { const: type }, ...fields }, ['type', ...required]),
})

export const MESSAGE_SCHEMAS: Record<string, Schema> = {
  snapshot: message('snapshot', { cells: arrayOf(cell), hive: object(hiveFields), protocol: { const: PROTOCOL_VERSION } }, ['cells', 'protocol']),
  update: message('update', { cells: arrayOf(cellUpdate) }),
  remove: message('remove', { ids: arrayOf(nonEmpty) }),
  hive: message('hive', { state: object(hiveFields, []) }),
  signal: message('signal', { signal }),
  scenario: message('scenario', {
    scenario: object({
      cycleSeconds: { type: 'number', exclusiveMinimum: 0 },
      second: { type: 'number', minimum: 0 },
      chapters: arrayOf(object({ at: { type: 'number', minimum: 0 }, mechanisms: arrayOf({ ...integer, minimum: 1, maximum: 12 }), title: nonEmpty })),
      controllable: boolean,
    }),
  }),
}
