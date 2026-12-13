import {
  DATA_DEFAULT_LIMIT,
  ROW_ID,
  type AppData,
  type DataCollection,
  type DataCondition,
  type DataDelete,
  type DataField,
  type DataInsert,
  type DataQuery,
  type DataUpdate,
  type DataWhere,
  type EntranceErrorCode,
} from '@hive/contracts'
import { quote, table } from './schema.ts'

/**
 * A frontend's request, compiled into one parameterised SQL statement after the collection's rules
 * have been applied. Names in the SQL come only from the declaration (checked against its patterns);
 * every value goes as a parameter.
 *
 * The rules, per collection:
 * - read public: anyone; signed-in: a person who signed in; owner: their own rows only;
 * - write signed-in: any signed-in person, any row; owner: inserts get the person as owner, updates
 *   and deletes reach only their rows, the owner never changes; nobody: no frontend writes.
 */

export class DataRefusal extends Error {
  readonly code: EntranceErrorCode
  constructor(code: EntranceErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** Who asks: the session from the handshake, and the person if they signed in. */
export type Caller = { session: string; user: string | null }
export type Statement = { text: string; values: unknown[] }

const refuse = (code: EntranceErrorCode, message: string) => new DataRefusal(code, message)

export const collectionOf = (data: AppData | undefined, name: string): DataCollection => {
  const collection = data?.collections[name]
  if (!collection) throw refuse('not_found', `коллекции «${name}» нет у приложения`)
  return collection
}

const columnsOf = (collection: DataCollection) => [ROW_ID, ...Object.keys(collection.fields)]
const selectList = (collection: DataCollection) => columnsOf(collection).map(quote).join(', ')

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const INT4 = 2 ** 31

/** Whether a value fits a field; returns what is wrong, or null. Null itself is the caller's question. */
export const valueProblem = (field: string, spec: DataField | { type: 'uuid' }, value: unknown): string | null => {
  switch (spec.type) {
    case 'text':
      if (typeof value !== 'string') return `${field}: нужен текст`
      if ('maxLength' in spec && spec.maxLength && value.length > spec.maxLength) return `${field}: длиннее ${spec.maxLength} символов`
      return null
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value) && Math.abs(value) < INT4 ? null : `${field}: нужно целое число`
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) ? null : `${field}: нужно число`
    case 'boolean':
      return typeof value === 'boolean' ? null : `${field}: нужно true или false`
    case 'timestamp':
      return typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? null : `${field}: нужна дата ISO 8601`
    case 'json':
      return value === undefined ? `${field}: нужно значение` : null
    case 'enum':
      return typeof value === 'string' && 'values' in spec && spec.values?.includes(value) ? null : `${field}: одно из ${'values' in spec ? spec.values?.join(', ') : ''}`
    case 'uuid':
      return typeof value === 'string' && UUID.test(value) ? null : `${field}: нужен uuid`
  }
}

/** A value as Postgres takes it: JSON goes as text for jsonb, everything else as it is. */
const parameter = (spec: DataField | { type: 'uuid' }, value: unknown) => (spec.type === 'json' && value !== null ? JSON.stringify(value) : value)

const fieldSpec = (collection: DataCollection, field: string): DataField | { type: 'uuid' } => {
  if (field === ROW_ID) return { type: 'uuid' }
  const spec = collection.fields[field]
  if (!spec) throw refuse('bad_request', `у коллекции нет поля «${field}»`)
  return spec
}

const OPERATORS = { eq: '=', ne: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' } as const

/** WHERE conditions from the request, plus the owner's own if the rules ask for it. */
const whereSql = (collection: DataCollection, where: DataWhere | undefined, values: unknown[], ownerOnly: string | null) => {
  const parts: string[] = []
  const add = (value: unknown) => `$${values.push(value)}`
  for (const [field, condition] of Object.entries(where ?? {})) {
    const spec = fieldSpec(collection, field)
    if (spec.type === 'json') throw refuse('bad_request', `${field}: по JSON фильтровать нельзя, вынесите поле отдельно`)
    const column = quote(field)
    const [operator, operand] = splitCondition(condition)
    if (operator === 'in') {
      const list = operand as unknown[]
      for (const item of list) if (item !== null) assertValue(field, spec, item)
      parts.push(`${column} = ANY(${add(list.map((item) => parameter(spec, item)))})`)
      continue
    }
    if (operand === null) {
      if (operator !== 'eq' && operator !== 'ne') throw refuse('bad_request', `${field}: null сравнивается только на равенство`)
      parts.push(`${column} IS ${operator === 'eq' ? '' : 'NOT '}NULL`)
      continue
    }
    assertValue(field, spec, operand)
    parts.push(`${column} ${OPERATORS[operator]} ${add(parameter(spec, operand))}`)
  }
  if (ownerOnly) parts.push(`${quote(collection.owner!)} = ${add(ownerOnly)}`)
  return parts.length ? ` WHERE ${parts.join(' AND ')}` : ''
}

const splitCondition = (condition: DataCondition): ['eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in', unknown] => {
  if (condition === null || typeof condition !== 'object') return ['eq', condition]
  const [operator, operand] = Object.entries(condition)[0] as ['eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'in', unknown]
  return [operator, operand]
}

const assertValue = (field: string, spec: DataField | { type: 'uuid' }, value: unknown) => {
  const problem = valueProblem(field, spec, value)
  if (problem) throw refuse('bad_request', problem)
}

const signedIn = (caller: Caller, what: string) => {
  if (!caller.user) throw refuse('unauthorized', `${what}: нужно войти`)
  return caller.user
}

/** Who may read, and which rows: null means every row the query asks for, an id means only theirs. */
export const readScope = (collection: DataCollection, caller: Caller): string | null => {
  if (collection.read === 'public') return null
  if (collection.read === 'owner') return signedIn(caller, 'чтение своих строк')
  signedIn(caller, 'чтение')
  return null
}

export const selectSql = (data: AppData | undefined, query: DataQuery, caller: Caller): Statement => {
  const collection = collectionOf(data, query.collection)
  const values: unknown[] = []
  const where = whereSql(collection, query.where, values, readScope(collection, caller))
  const order = (query.orderBy ?? []).map(({ field, desc }) => {
    fieldSpec(collection, field)
    return `${quote(field)} ${desc ? 'DESC' : 'ASC'}`
  })
  const limit = query.limit ?? DATA_DEFAULT_LIMIT
  return {
    text: `SELECT ${selectList(collection)} FROM ${table(query.collection)}${where}${order.length ? ` ORDER BY ${order.join(', ')}` : ''} LIMIT ${limit}`,
    values,
  }
}

/** Who may write; the person's id when rows are theirs, null when any row is fair game. */
const writeScope = (collection: DataCollection, caller: Caller): string | null => {
  if (collection.write === 'nobody') throw refuse('forbidden', 'эту коллекцию фронтенд не меняет')
  const user = signedIn(caller, 'запись')
  return collection.write === 'owner' ? user : null
}

/** Fields the hive fills and nobody sends: the id, the owner, the auto timestamps. */
const isServerField = (collection: DataCollection, field: string) => field === ROW_ID || field === collection.owner || collection.fields[field]?.auto === 'now'

export const insertSql = (data: AppData | undefined, request: DataInsert, caller: Caller): Statement => {
  const collection = collectionOf(data, request.collection)
  writeScope(collection, caller)
  const fields = Object.keys(collection.fields)
  const values: unknown[] = []
  const tuples = request.rows.map((row) => {
    for (const key of Object.keys(row)) {
      if (!(key in collection.fields)) throw refuse('bad_request', key === ROW_ID ? 'id делает улей' : `у коллекции нет поля «${key}»`)
      if (key === collection.owner && row[key] !== caller.user) throw refuse('forbidden', `${key}: владелец — тот, кто вошёл, другого указать нельзя`)
    }
    return `(${fields
      .map((field) => {
        const spec = collection.fields[field]!
        if (spec.auto === 'now') return 'now()'
        const value = field === collection.owner ? caller.user : row[field]
        if (value === undefined || value === null) {
          if (!spec.optional) throw refuse('bad_request', `${field}: обязательное поле`)
          return 'NULL'
        }
        assertValue(field, spec, value)
        return `$${values.push(parameter(spec, value))}`
      })
      .join(', ')})`
  })
  return {
    text: `INSERT INTO ${table(request.collection)} (${fields.map(quote).join(', ')}) VALUES ${tuples.join(', ')} RETURNING ${selectList(collection)}`,
    values,
  }
}

const requireWhere = (where: DataWhere) => {
  if (!Object.keys(where).length) throw refuse('bad_request', 'нужно условие where: изменить или удалить все строки разом нельзя')
}

export const updateSql = (data: AppData | undefined, request: DataUpdate, caller: Caller): Statement => {
  const collection = collectionOf(data, request.collection)
  const owner = writeScope(collection, caller)
  requireWhere(request.where)
  const values: unknown[] = []
  const sets = Object.entries(request.set).map(([field, value]) => {
    const spec = fieldSpec(collection, field)
    if (isServerField(collection, field)) throw refuse('forbidden', `${field} меняет только улей`)
    if (value === null || value === undefined) {
      if (!('optional' in spec && spec.optional)) throw refuse('bad_request', `${field}: обязательное поле`)
      return `${quote(field)} = NULL`
    }
    assertValue(field, spec, value)
    return `${quote(field)} = $${values.push(parameter(spec, value))}`
  })
  if (!sets.length) throw refuse('bad_request', 'нечего менять: set пуст')
  const where = whereSql(collection, request.where, values, owner)
  return { text: `UPDATE ${table(request.collection)} SET ${sets.join(', ')}${where} RETURNING ${selectList(collection)}`, values }
}

export const deleteSql = (data: AppData | undefined, request: DataDelete, caller: Caller): Statement => {
  const collection = collectionOf(data, request.collection)
  const owner = writeScope(collection, caller)
  requireWhere(request.where)
  const values: unknown[] = []
  return { text: `DELETE FROM ${table(request.collection)}${whereSql(collection, request.where, values, owner)}`, values }
}

/** Postgres errors a frontend can act on, in its words; anything else is the store's problem. */
export const refusalOf = (error: { code?: string; message?: string; detail?: string }) => {
  if (error.code === '23505') return refuse('conflict', `такое значение уже есть${error.detail ? `: ${error.detail}` : ''}`)
  if (error.code === '22P02' || error.code === '22007' || error.code === '22008') return refuse('bad_request', `значение не подходит: ${error.message}`)
  if (error.code === '42P01' || error.code === '42703') return refuse('unavailable', 'хранилище ещё не готово к этой коллекции: таблицы создаются при старте летка')
  return null
}
