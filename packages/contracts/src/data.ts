import { Type, type Static } from 'typebox'

/**
 * The data capability (slice 4): collections an app declares in hive.config.yaml and reaches from its
 * frontend through the SDK (`hive.data('recipes').where(...).live(...)`).
 *
 * The declaration is the contract. The entrance makes each collection a table in the app's own
 * database (schema `data`, role `<app>-data`, ADR-0004), adds columns and indexes as the declaration
 * grows and never drops anything. Who may read and write is declared per collection and enforced by
 * the entrance on every request; the owner field is filled from the signed-in person's token, never
 * from what the frontend sends.
 */

const closed = { additionalProperties: false } as const

export const COLLECTION_NAME = '^[a-z][a-z0-9_]{0,40}$'
export const FIELD_NAME = '^[a-z][A-Za-z0-9_]{0,40}$'
/** Every row has an id (uuid), made by the hive. */
export const ROW_ID = 'id'
/** Table names the hive keeps for itself in the app's data schema (people, sessions). */
export const RESERVED_PREFIX = 'hive_'

export const DATA_FIELD_TYPES = ['text', 'integer', 'number', 'boolean', 'timestamp', 'json', 'enum', 'uuid'] as const
export type DataFieldType = (typeof DATA_FIELD_TYPES)[number]

export const DataField = Type.Object(
  {
    type: Type.Enum([...DATA_FIELD_TYPES]),
    /** May be absent (null); every field is required otherwise. */
    optional: Type.Optional(Type.Boolean()),
    unique: Type.Optional(Type.Boolean()),
    /** For enum: the allowed values. */
    values: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { minItems: 1, maxItems: 100 })),
    /** For timestamp: the hive sets it when the row is inserted, whatever the frontend sends. */
    auto: Type.Optional(Type.Literal('now')),
    /** For text: the longest value accepted. */
    maxLength: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
  },
  closed,
)
export type DataField = Static<typeof DataField>

/**
 * - public: anyone with the app's key, signed in or not;
 * - signed-in: a person who signed in;
 * - owner: only rows whose owner field is the person's id (read), or that they own (write);
 * - nobody: no writes from frontends at all (a server function or a cell writes).
 */
export const READ_ACCESS = ['public', 'signed-in', 'owner'] as const
export const WRITE_ACCESS = ['signed-in', 'owner', 'nobody'] as const

export const DataCollection = Type.Object(
  {
    fields: Type.Record(Type.String({ pattern: FIELD_NAME }), DataField, { minProperties: 1 }),
    /** The field holding the id of the person a row belongs to (a uuid field). */
    owner: Type.Optional(Type.String({ pattern: FIELD_NAME })),
    read: Type.Enum([...READ_ACCESS]),
    write: Type.Enum([...WRITE_ACCESS]),
    /** Frontends may subscribe to it (`.live()`); every change re-sends the subscriber's query. */
    live: Type.Optional(Type.Boolean()),
    /** Indexes beyond the unique ones, as lists of fields, e.g. [[authorId, createdAt]]. */
    indexes: Type.Optional(Type.Array(Type.Array(Type.String({ pattern: FIELD_NAME }), { minItems: 1, maxItems: 4 }), { maxItems: 16 })),
  },
  closed,
)
export type DataCollection = Static<typeof DataCollection>

export const AppData = Type.Object(
  {
    collections: Type.Record(Type.String({ pattern: COLLECTION_NAME }), DataCollection, { minProperties: 1 }),
  },
  closed,
)
export type AppData = Static<typeof AppData>

/** Rules about a data declaration that the schema cannot check. */
export const dataProblems = (app: string, data: AppData) => {
  const problems: string[] = []
  for (const [name, collection] of Object.entries(data.collections)) {
    const at = `apps.${app}.data.collections.${name}`
    if (name.startsWith(RESERVED_PREFIX)) problems.push(`${at}: names starting with ${RESERVED_PREFIX} belong to the hive`)
    if (ROW_ID in collection.fields) problems.push(`${at}.fields.${ROW_ID}: every row has an id already, made by the hive`)
    for (const [field, spec] of Object.entries(collection.fields)) {
      if (spec.type === 'enum' && !spec.values) problems.push(`${at}.fields.${field}: an enum needs values`)
      if (spec.type !== 'enum' && spec.values) problems.push(`${at}.fields.${field}: values are only for an enum`)
      if (spec.auto && spec.type !== 'timestamp') problems.push(`${at}.fields.${field}: auto: now is only for a timestamp`)
      if (spec.maxLength && spec.type !== 'text') problems.push(`${at}.fields.${field}: maxLength is only for text`)
    }
    const needsOwner = collection.read === 'owner' || collection.write === 'owner'
    if (needsOwner && !collection.owner) problems.push(`${at}: read or write "owner" needs an owner field`)
    if (collection.owner) {
      const owner = collection.fields[collection.owner]
      if (!owner) problems.push(`${at}.owner: there is no field ${collection.owner}`)
      else if (owner.type !== 'uuid') problems.push(`${at}.owner: ${collection.owner} must be a uuid (the person's id)`)
    }
    for (const index of collection.indexes ?? []) {
      const unknown = index.filter((field) => field !== ROW_ID && !(field in collection.fields))
      if (unknown.length) problems.push(`${at}.indexes: no field ${unknown.join(', ')}`)
    }
  }
  return problems
}

/* ------------------------------------------- the wire ------------------------------------------- */

const Scalar = Type.Union([Type.String({ maxLength: 10_000 }), Type.Number(), Type.Boolean(), Type.Null()])

/** A condition on one field: a value means equality; otherwise one operator. */
export const DataCondition = Type.Union([
  Scalar,
  Type.Object({ eq: Scalar }, closed),
  Type.Object({ ne: Scalar }, closed),
  Type.Object({ gt: Scalar }, closed),
  Type.Object({ gte: Scalar }, closed),
  Type.Object({ lt: Scalar }, closed),
  Type.Object({ lte: Scalar }, closed),
  Type.Object({ in: Type.Array(Scalar, { minItems: 1, maxItems: 100 }) }, closed),
])
export type DataCondition = Static<typeof DataCondition>

export const DataWhere = Type.Record(Type.String({ pattern: FIELD_NAME }), DataCondition, { maxProperties: 8 })
export type DataWhere = Static<typeof DataWhere>

export const DATA_MAX_LIMIT = 500
export const DATA_DEFAULT_LIMIT = 100

export const DataQuery = Type.Object(
  {
    collection: Type.String({ pattern: COLLECTION_NAME }),
    where: Type.Optional(DataWhere),
    orderBy: Type.Optional(Type.Array(Type.Object({ field: Type.String({ pattern: FIELD_NAME }), desc: Type.Optional(Type.Boolean()) }, closed), { maxItems: 3 })),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: DATA_MAX_LIMIT })),
  },
  { ...closed, $id: 'hive.data/query@1' },
)
export type DataQuery = Static<typeof DataQuery>

const Row = Type.Record(Type.String({ pattern: FIELD_NAME }), Type.Unknown())

export const DataInsert = Type.Object(
  { collection: Type.String({ pattern: COLLECTION_NAME }), rows: Type.Array(Row, { minItems: 1, maxItems: 100 }) },
  { ...closed, $id: 'hive.data/insert@1' },
)
export type DataInsert = Static<typeof DataInsert>

/** An update or delete always says which rows: a request that would touch every row is refused. */
export const DataUpdate = Type.Object(
  { collection: Type.String({ pattern: COLLECTION_NAME }), where: DataWhere, set: Row },
  { ...closed, $id: 'hive.data/update@1' },
)
export type DataUpdate = Static<typeof DataUpdate>

export const DataDelete = Type.Object(
  { collection: Type.String({ pattern: COLLECTION_NAME }), where: DataWhere },
  { ...closed, $id: 'hive.data/delete@1' },
)
export type DataDelete = Static<typeof DataDelete>

export type DataRow = { id: string } & Record<string, unknown>
export type DataRows = { rows: DataRow[] }
export type DataCount = { count: number }

/* -------------------------------------------- auth -------------------------------------------- */

export const AuthCredentials = Type.Object(
  {
    email: Type.String({ pattern: '^[^@\\s]{1,64}@[^@\\s]{1,255}$', maxLength: 320 }),
    password: Type.String({ minLength: 8, maxLength: 200 }),
  },
  { ...closed, $id: 'hive.auth/credentials@1' },
)
export type AuthCredentials = Static<typeof AuthCredentials>

export const AuthRefresh = Type.Object({ refreshToken: Type.String({ minLength: 20, maxLength: 200 }) }, { ...closed, $id: 'hive.auth/refresh@1' })
export type AuthRefresh = Static<typeof AuthRefresh>

/** A signed-in person: the access token goes with every request, the refresh token only to /v1/auth/refresh. */
export type AuthSession = {
  user: { id: string; email: string }
  accessToken: string
  refreshToken: string
  /** When the access token expires, ms since the epoch. */
  expiresAt: number
}

/* ------------------------------------------- calls ------------------------------------------- */

export const CALL_NAME = '^[a-z][a-z0-9_-]{0,40}(\\.[a-z][a-zA-Z0-9_-]{0,40}){1,2}$'

/** What a server function receives from the bus: the arguments and who called. */
export type CallInvocation = { app: string; name: string; args: unknown; caller: { session: string; user: string | null } }
/** What it answers: a result, or an error in words for the frontend's developer. */
export type CallAnswer = { ok: true; result: unknown } | { ok: false; error: string }

/* -------------------------------------------- files -------------------------------------------- */

export const BUCKET_NAME = '^[a-z][a-z0-9-]{0,40}$'
/** A MIME type or a family of them: image/png, image/*, application/pdf. */
export const MIME_PATTERN = '^[a-z]+/([a-z0-9.+-]+|\\*)$'

/**
 * A bucket of an app's files (`hive.files.upload('review-photos', file)`). The bytes go to the hive's
 * object storage through the entrance; who uploaded what, its type and size go to the app's database.
 * - read public: anyone with the link; signed-in: a signed-in person; owner: only who uploaded it;
 * - write signed-in: any signed-in person uploads, and removes any file; owner: uploads, and removes
 *   only their own; nobody: no uploads from frontends.
 */
export const FileBucket = Type.Object(
  {
    maxMb: Type.Number({ exclusiveMinimum: 0, maximum: 100 }),
    types: Type.Array(Type.String({ pattern: MIME_PATTERN }), { minItems: 1, maxItems: 32 }),
    read: Type.Enum([...READ_ACCESS]),
    write: Type.Enum([...WRITE_ACCESS]),
  },
  closed,
)
export type FileBucket = Static<typeof FileBucket>

export const AppFiles = Type.Object({ buckets: Type.Record(Type.String({ pattern: BUCKET_NAME }), FileBucket, { minProperties: 1 }) }, closed)
export type AppFiles = Static<typeof AppFiles>

/** A stored file as the frontend sees it; `url` is where to read it from (with a token unless the bucket is public). */
export type FileRecord = { id: string; bucket: string; name: string; type: string; size: number; createdAt: string; url: string }
