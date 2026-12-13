/**
 * The key an index is on (ADR-0009): one or two plain columns, or (1.13) one key inside a JSONB column
 * read as text. The rules, the quorum, the orchestrator and hive.stream all name and compare it the same way.
 */

/** A key inside JSONB an index may be on: plain letters, digits and _ only, so it goes into SQL and names as it is. */
export const JSON_KEY = /^[A-Za-z0-9_]{1,63}$/
/** A path deeper than this is a document nobody filters on for speed: not indexed. */
export const MAX_INDEX_PATH = 3

/**
 * The index a plan builds. `path` (1.13) makes it an index on one key inside the JSONB column
 * `columns[0]`, read as text: (columns[0]->'a'->>'b'), the expression the cell's read filters on.
 */
export type IndexChange = { app: string; schema: string; table: string; columns: string[]; name: string; path?: string[] }

/** The expression of a JSONB key read as text, unquoted: data->'a'->>'b'. */
export const jsonKeyExpression = (column: string, path: readonly string[]) =>
  `${column}${path.map((step, i) => `${i === path.length - 1 ? '->>' : '->'}'${step}'`).join('')}`

/** The index's key for a person and for comparing: customer_id, or details->>'promo'. */
export const indexKeyLabel = (change: Pick<IndexChange, 'columns' | 'path'>) =>
  change.path ? jsonKeyExpression(change.columns[0]!, change.path) : change.columns.join(', ')

/**
 * An index key as the catalog writes it (pg_get_indexdef: ((details ->> 'promo'::text))), brought to the
 * form indexKeyLabel writes: no spaces, brackets, quotes around names or ::text casts.
 */
export const normalizeIndexKey = (key: string) => key.replace(/::text\b/g, '').replace(/[\s()"]/g, '')

/** Whether an existing index (its key list, as the collector reads it) starts with the key this change would index. */
export const indexStartsWith = (columns: readonly string[], change: Pick<IndexChange, 'columns' | 'path'>) =>
  columns.length > 0 && normalizeIndexKey(columns[0]!) === normalizeIndexKey(change.path ? jsonKeyExpression(change.columns[0]!, change.path) : change.columns[0]!)
