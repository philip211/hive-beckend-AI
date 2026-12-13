/**
 * What `hive scan` found in a frontend, before any of it becomes a plan. Every finding keeps the place in
 * the code it came from, so the plan can say not only what but why.
 */

/** A place in the scanned project: path relative to its root, 1-based line. */
export type Source = { file: string; line: number }

export type FieldKind = 'text' | 'number' | 'boolean' | 'date' | 'json' | 'enum' | 'unknown'

export type FieldType = { kind: FieldKind; values?: string[]; optional?: boolean }

/** How a field was seen: declared in a type, written, filtered on, sorted by or selected. */
export type FieldUse = 'type' | 'write' | 'filter' | 'order' | 'select'

export type Field = { name: string; type: FieldType; use: FieldUse; source: Source }

/** A filter on a field; `owner` when the value is the signed-in user's id. */
export type Filter = { field: string; owner: boolean }

export type ReadQuery = {
  filters: Filter[]
  order?: { field: string; descending: boolean }
  live: boolean
  source: Source
}

export type WriteQuery = {
  kind: 'insert' | 'update' | 'upsert' | 'delete'
  fields: string[]
  /** Fields the write sets to the signed-in user's id. */
  owner: string[]
  source: Source
}

/** `hive` is the hive SDK (`hive.data('x')`), `supabase` is supabase-js (`supabase.from('x')`). */
export type Client = 'hive' | 'supabase'

export type Collection = {
  name: string
  clients: Client[]
  fields: Field[]
  reads: ReadQuery[]
  writes: WriteQuery[]
  /** Realtime subscriptions that are not a live query, such as a Supabase channel. */
  channels: Source[]
}

export type Bucket = { name: string; imagesOnly: boolean; source: Source }

export type AuthUse = { method: string; fields: string[]; source: Source }

export type ServerCall = { name: string; args: string[]; source: Source }

/** A request that bypasses the SDK: fetch or axios. Less precise: the shape comes only from the call. */
export type Endpoint = { method: string; url: string; fields: string[]; source: Source }

export type ScanResult = {
  files: number
  collections: Collection[]
  buckets: Bucket[]
  auth: AuthUse[]
  calls: ServerCall[]
  endpoints: Endpoint[]
}
