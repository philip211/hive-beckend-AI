import { createHash } from 'node:crypto'
import type { AppData, DataCollection, DataField } from '@hive/contracts'
import { FILES_SQL } from './files.ts'

/**
 * The tables of an app's collections, in its own database under schema `data` (ADR-0004: the
 * app's database, the role `<app>-data` owns the schema). Every statement can run again and change
 * nothing: the entrance runs them at start and whenever hive.config.yaml changes.
 *
 * The declaration only grows the store: a new collection is a new table, a new field a new column,
 * a new index an index. A field or collection taken out of the declaration stays in the database
 * and simply stops being served; dropping data is a person's decision, never a config edit's.
 *
 * Columns are nullable in the database because a column added to a table that has rows cannot be
 * NOT NULL. Required fields, enums and lengths are checked by the entrance on every write
 * (rows.ts), from the same declaration.
 */

export const DATA_SCHEMA = 'data'
export const NOTIFY_CHANNEL = 'hive_data'

export const quote = (name: string) => `"${name.replaceAll('"', '""')}"`
export const table = (collection: string) => `${DATA_SCHEMA}.${quote(collection)}`

const SQL_TYPES: Record<DataField['type'], string> = {
  text: 'text',
  integer: 'integer',
  number: 'double precision',
  boolean: 'boolean',
  timestamp: 'timestamptz',
  json: 'jsonb',
  enum: 'text',
  uuid: 'uuid',
}

/** Index names are limited to 63 bytes; a long one keeps its start and gets a hash for the rest. */
export const indexName = (collection: string, fields: string[], unique = false) => {
  const name = `${collection}__${fields.join('_')}${unique ? '__unique' : ''}`
  return name.length <= 63 ? name : `${name.slice(0, 50)}_${createHash('sha256').update(name).digest('hex').slice(0, 12)}`
}

/** The indexes a collection gets: its unique fields, its owner (owner reads filter by it), and the declared ones. */
export const indexesOf = (name: string, collection: DataCollection) => {
  const indexes: { name: string; fields: string[]; unique: boolean }[] = []
  for (const [field, spec] of Object.entries(collection.fields)) if (spec.unique) indexes.push({ name: indexName(name, [field], true), fields: [field], unique: true })
  const declared = collection.indexes ?? []
  if (collection.owner && !declared.some((fields) => fields[0] === collection.owner)) indexes.push({ name: indexName(name, [collection.owner]), fields: [collection.owner], unique: false })
  for (const fields of declared) indexes.push({ name: indexName(name, fields), fields, unique: false })
  return indexes
}

/** The people of the app and their sessions: written only by the entrance's sign-up and sign-in. */
export const AUTH_SQL = [
  `CREATE TABLE IF NOT EXISTS ${DATA_SCHEMA}.hive_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS hive_users__email ON ${DATA_SCHEMA}.hive_users (lower(email))`,
  `CREATE TABLE IF NOT EXISTS ${DATA_SCHEMA}.hive_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES ${DATA_SCHEMA}.hive_users (id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`,
  `CREATE INDEX IF NOT EXISTS hive_sessions__user ON ${DATA_SCHEMA}.hive_sessions (user_id)`,
]

/** One notification per changed statement, carrying the table: live subscribers of it re-run their queries. */
const NOTIFY_FUNCTION = `CREATE OR REPLACE FUNCTION ${DATA_SCHEMA}.hive_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('${NOTIFY_CHANNEL}', TG_TABLE_NAME);
  RETURN NULL;
END
$$`

export const collectionSql = (name: string, collection: DataCollection) => {
  const statements = [`CREATE TABLE IF NOT EXISTS ${table(name)} (id uuid PRIMARY KEY DEFAULT gen_random_uuid())`]
  for (const [field, spec] of Object.entries(collection.fields)) statements.push(`ALTER TABLE ${table(name)} ADD COLUMN IF NOT EXISTS ${quote(field)} ${SQL_TYPES[spec.type]}`)
  for (const index of indexesOf(name, collection)) {
    statements.push(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${quote(index.name)} ON ${table(name)} (${index.fields.map(quote).join(', ')})`)
  }
  if (collection.live) {
    statements.push(`CREATE OR REPLACE TRIGGER hive_live AFTER INSERT OR UPDATE OR DELETE ON ${table(name)} FOR EACH STATEMENT EXECUTE FUNCTION ${DATA_SCHEMA}.hive_notify()`)
  } else {
    statements.push(`DROP TRIGGER IF EXISTS hive_live ON ${table(name)}`)
  }
  return statements
}

/** Everything the app's declaration needs, in order. */
export const schemaSql = (data: AppData | undefined) => [
  ...AUTH_SQL,
  ...FILES_SQL,
  NOTIFY_FUNCTION,
  ...Object.entries(data?.collections ?? {}).flatMap(([name, collection]) => collectionSql(name, collection)),
]
