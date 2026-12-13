import type { Collection, Field, FieldType, ReadQuery, ScanResult, Source } from './model.ts'

/**
 * The backend plan a scan proposes, as lines of a diff a person reviews: `+` is something to create,
 * `?` is something the scan could not decide and a person must. Rights default to closed: when the code
 * does not show who may read or change a table, the plan closes it and asks.
 */

export type PlanLineKind = 'table' | 'index' | 'policy' | 'realtime' | 'auth' | 'bucket' | 'function' | 'check'

export type PlanLine = { sign: '+' | '?'; kind: PlanLineKind; text: string; why?: string; sources: Source[] }

export type Column = {
  name: string
  sql: string
  references?: string
  personal: boolean
  unique: boolean
  nullable: boolean
  /** The scan only saw the name (in a sort or a select), not a value. */
  guessed: boolean
}

export type BackendPlan = { summary: string; lines: PlanLine[]; tables: { name: string; columns: Column[] }[] }

const OWNER_REFERENCE = /^(user|author|owner|creator|created_by|createdBy)$/
const OWNER_FIELD = /^(userId|user_id|authorId|author_id|ownerId|owner_id|createdBy|created_by)$/
const MONEY = /price|total|amount|cost|sum|balance|fee|salary/i
const WHOLE = /minutes|seconds|hours|days|count|qty|quantity|position|servings|age|stock|rank|step/i
const PERSONAL = /email|phone|address|birth|passport|surname|first_?name|last_?name|^name$|full_?name|ip_?address/i
/** Values a browser must not decide: the server computes them or checks them. */
const SERVER_ONLY = /^(rating|score|price|total|amount|balance|discount|paid|is_?paid|role|is_?admin|admin|verified|is_?verified|credits)$/i

const idBase = (name: string) => {
  const match = /^(.+?)(Id|_id)$/.exec(name)
  return match ? match[1] : null
}

const singularMatches = (base: string, table: string) => {
  const lower = base.toLowerCase()
  return [lower, `${lower}s`, `${lower}es`, lower.replace(/y$/, 'ies')].includes(table.toLowerCase())
}

const pick = (fields: Field[]): FieldType => {
  // A declared type wins, then a written value, then a filter value; a sort or select gives only the name.
  for (const use of ['type', 'write', 'filter'] as const) {
    const found = fields.find((field) => field.use === use && field.type.kind !== 'unknown')
    if (found) return found.type
  }
  return { kind: 'unknown' }
}

/** One column from everything seen about a field. Names carry meaning a type alone does not. */
export const toColumn = (name: string, fields: Field[], tables: string[], hasUsers: boolean): Column => {
  const type = pick(fields)
  const guessed = type.kind === 'unknown'
  const declaredOptional = fields.some((field) => field.use === 'type' && field.type.optional)
  const column: Column = { name, sql: 'text', personal: PERSONAL.test(name), unique: false, nullable: declaredOptional, guessed }

  if (name === 'id') return { ...column, sql: 'uuid primary key', personal: false, guessed: false, nullable: false }
  const base = idBase(name)
  if (base) {
    const references = OWNER_REFERENCE.test(base) && hasUsers ? 'users' : tables.find((table) => singularMatches(base, table))
    return { ...column, sql: 'uuid', references, personal: false, guessed: false }
  }
  if (/At$|_at$|^date$|_date$|Date$/.test(name) || type.kind === 'date') return { ...column, sql: 'timestamptz', guessed: false }
  if (/email/i.test(name)) return { ...column, unique: true, guessed: false }

  switch (type.kind) {
    case 'number':
      return { ...column, sql: MONEY.test(name) ? 'numeric(12,2)' : WHOLE.test(name) ? 'integer' : 'numeric' }
    case 'boolean':
      return { ...column, sql: 'boolean' }
    case 'json':
      return { ...column, sql: 'jsonb' }
    case 'enum':
      return { ...column, sql: `text check (${(type.values ?? []).map((value) => `'${value}'`).join(', ')})` }
    default:
      return column
  }
}

const describeColumn = (column: Column) => {
  if (column.references) return `${column.name} → ${column.references}`
  const marks = [column.personal && 'перс. данные', column.unique && 'уникальное'].filter(Boolean)
  const type = column.sql === 'text' || column.sql === 'uuid primary key' ? '' : column.sql.startsWith('text check') ? column.sql.slice(5) : column.sql
  return [column.name, type, column.guessed ? '?' : '', marks.length ? `[${marks.join(', ')}]` : ''].filter(Boolean).join(' ')
}

const where = (source: Source) => `${source.file.split('/').pop()}:${source.line}`

/** Equality filters then the sort: the index a read needs. A lone primary key needs none. */
const indexFor = (read: ReadQuery) => {
  const columns = [...new Set([...read.filters.map((filter) => filter.field), ...(read.order ? [read.order.field] : [])])].filter((field) => field !== 'id')
  return columns
}

const plural = (count: number, [one, few, many]: [string, string, string]) => {
  const tens = count % 100
  const units = count % 10
  if (tens >= 11 && tens <= 14) return many
  if (units === 1) return one
  if (units >= 2 && units <= 4) return few
  return many
}

const tableLines = (table: Collection, columns: Column[]): PlanLine[] => {
  const lines: PlanLine[] = []
  const first = table.reads[0]?.source ?? table.writes[0]?.source ?? table.fields[0]?.source
  lines.push({ sign: '+', kind: 'table', text: `table ${table.name} (${columns.map(describeColumn).join(', ')})`, sources: first ? [first] : [] })

  // Indexes: a longer index whose start is a shorter one serves both.
  const wanted = new Map<string, { columns: string[]; read: ReadQuery }>()
  for (const read of table.reads) {
    const index = indexFor(read)
    if (index.length) wanted.set(index.join(','), { columns: index, read })
  }
  const all = [...wanted.values()]
  for (const { columns: index, read } of all) {
    const covered = all.some((other) => other.columns.length > index.length && index.every((column, i) => other.columns[i] === column))
    if (covered) continue
    const parts = [read.filters.length && 'where', read.order && 'orderBy'].filter(Boolean).join(' + ')
    lines.push({ sign: '+', kind: 'index', text: `index ${table.name}(${index.join(', ')})`, why: `${parts} в ${where(read.source)}`, sources: [read.source] })
  }

  // Rights: closed unless the code shows who owns a row.
  const ownerField =
    table.writes.flatMap((write) => write.owner)[0] ?? columns.find((column) => OWNER_FIELD.test(column.name))?.name
  const ownReads = table.reads.filter((read) => read.filters.some((filter) => filter.owner))
  const openReads = table.reads.filter((read) => !read.filters.some((filter) => filter.owner))
  const change = table.writes.length
    ? ownerField
      ? `менять — только владельцу (${ownerField})`
      : 'менять — закрыто, пока не решишь кто'
    : 'менять — никому из браузера'
  const read = !table.reads.length
    ? 'читать — закрыто'
    : !openReads.length && ownerField
      ? 'читать — только владельцу'
      : 'читать — закрыто, пока не подтвердишь'
  lines.push({ sign: '+', kind: 'policy', text: `policy ${table.name}: ${read}, ${change}`, sources: [...ownReads, ...table.writes].map((item) => item.source).slice(0, 3) })
  if (openReads.length && (ownerField || !ownReads.length)) {
    lines.push({
      sign: '?',
      kind: 'check',
      text: `проверь: ${table.name} читают без фильтра по владельцу — открыть чтение всем или только вошедшим?`,
      why: where(openReads[0].source),
      sources: openReads.map((item) => item.source),
    })
  }
  if (table.writes.length && !ownerField) {
    lines.push({ sign: '?', kind: 'check', text: `проверь: кто может менять ${table.name}? В коде не видно владельца строки`, why: where(table.writes[0].source), sources: table.writes.map((item) => item.source) })
  }

  const live = table.reads.filter((item) => item.live).map((item) => item.source)
  const subscriptions = [...live, ...table.channels]
  if (subscriptions.length) {
    lines.push({ sign: '+', kind: 'realtime', text: `realtime: ${table.name}`, why: `${live.length ? '.live()' : 'подписка'} в ${where(subscriptions[0])}`, sources: subscriptions })
  }
  return lines
}

/** The plan for a scan: tables with indexes, rights and realtime, then users, files, functions and what to check. */
export const buildPlan = (scan: ScanResult): BackendPlan => {
  const names = scan.collections.map((table) => table.name)
  const signsIn = scan.auth.length > 0
  const referencesUsers = scan.collections.some((table) => table.fields.some((field) => OWNER_REFERENCE.test(idBase(field.name) ?? '')))
  const hasUsers = signsIn || names.includes('users')

  const lines: PlanLine[] = []
  const tables: BackendPlan['tables'] = []
  const checks: PlanLine[] = []

  for (const table of scan.collections) {
    const byName = new Map<string, Field[]>()
    for (const field of table.fields) byName.set(field.name, [...(byName.get(field.name) ?? []), field])
    const columns = ['id', ...[...byName.keys()].filter((name) => name !== 'id')].map((name) => toColumn(name, byName.get(name) ?? [], names, hasUsers))
    tables.push({ name: table.name, columns })
    const own = tableLines(table, columns)
    lines.push(...own.filter((line) => line.sign === '+'))
    checks.push(...own.filter((line) => line.sign === '?'))

    for (const column of columns) {
      if (idBase(column.name) && !column.references) {
        checks.push({ sign: '?', kind: 'check', text: `проверь: ${table.name}.${column.name} — связь с какой таблицей?`, sources: byName.get(column.name)?.map((field) => field.source).slice(0, 1) ?? [] })
      }
    }
    // A value the browser writes but must not decide.
    const written = new Map<string, Source>()
    for (const write of table.writes) for (const field of write.fields) if (!written.has(field)) written.set(field, write.source)
    for (const [field, source] of written) {
      if (SERVER_ONLY.test(field)) {
        checks.push({ sign: '?', kind: 'check', text: `проверь: поле «${field}» в ${table.name} пишется с фронтенда — его нужно считать на сервере`, why: where(source), sources: [source] })
      }
    }
  }

  if (hasUsers && !names.includes('users')) {
    const extra = [...new Set(scan.auth.flatMap((use) => use.fields))].filter((field) => !/password|token|options|provider/i.test(field) && field !== 'email')
    const columns: Column[] = [
      { name: 'id', sql: 'uuid primary key', personal: false, unique: false, nullable: false, guessed: false },
      { name: 'email', sql: 'text', personal: true, unique: true, nullable: false, guessed: false },
      ...extra.map((name) => toColumn(name, [], names, true)),
    ]
    tables.push({ name: 'users', columns })
    lines.push({ sign: '+', kind: 'table', text: `table users (${columns.map(describeColumn).join(', ')})`, sources: scan.auth.slice(0, 1).map((use) => use.source) })
    lines.push({ sign: '+', kind: 'policy', text: 'policy users: читать и менять — только себя', sources: [] })
  } else if (referencesUsers && !hasUsers) {
    checks.push({ sign: '?', kind: 'check', text: 'проверь: таблицы ссылаются на пользователей, но вход в коде не найден', sources: [] })
  }

  if (signsIn) {
    const methods = [...new Set(scan.auth.map((use) => use.method))]
    const byPassword = scan.auth.some((use) => use.fields.includes('password'))
    lines.push({
      sign: '+',
      kind: 'auth',
      text: `auth: ${byPassword ? 'вход по email и паролю' : 'вход'} (${methods.join(', ')}); пароль хранится хешем, не колонкой`,
      why: where(scan.auth[0].source),
      sources: scan.auth.map((use) => use.source),
    })
  }

  for (const bucket of scan.buckets) {
    lines.push({ sign: '+', kind: 'bucket', text: `bucket ${bucket.name} (до 5 МБ${bucket.imagesOnly ? ', только изображения' : ''})`, why: `upload в ${where(bucket.source)}`, sources: [bucket.source] })
    if (!bucket.imagesOnly) checks.push({ sign: '?', kind: 'check', text: `проверь: какие файлы и какого размера принимает ${bucket.name}`, sources: [bucket.source] })
  }

  for (const call of scan.calls) {
    lines.push({
      sign: '+',
      kind: 'function',
      text: `function ${call.name}(${call.args.join(', ')}) — заготовка, правила пишет человек`,
      why: where(call.source),
      sources: [call.source],
    })
  }

  for (const endpoint of scan.endpoints) {
    checks.push({
      sign: '?',
      kind: 'check',
      text: `проверь: прямой запрос ${endpoint.method} ${endpoint.url.split('?')[0]} мимо SDK — сделать функцией или таблицей?`,
      why: where(endpoint.source),
      sources: [endpoint.source],
    })
  }

  const personal = tables.flatMap((table) => table.columns.filter((column) => column.personal).map((column) => `${table.name}.${column.name}`))
  if (personal.length) {
    checks.push({ sign: '?', kind: 'check', text: `проверь персональные данные: ${personal.join(', ')}. Скан мог пропустить поле или пометить лишнее`, sources: [] })
  }

  const live = scan.collections.reduce((sum, table) => sum + table.reads.filter((read) => read.live).length + table.channels.length, 0)
  const summary = [
    `${tables.length} ${plural(tables.length, ['таблица', 'таблицы', 'таблиц'])}`,
    live && `${live} ${plural(live, ['живой запрос', 'живых запроса', 'живых запросов'])}`,
    scan.buckets.length && `${scan.buckets.length} ${plural(scan.buckets.length, ['бакет', 'бакета', 'бакетов'])}`,
    signsIn && 'вход по email',
    scan.calls.length && `${scan.calls.length} ${plural(scan.calls.length, ['функция', 'функции', 'функций'])}`,
  ]
    .filter(Boolean)
    .join(' · ')

  return { summary: `Найдено: ${summary}`, lines: [...lines, ...checks], tables }
}

/** The plan as the terminal shows it: the diff, with where each line comes from. */
export const formatPlan = (plan: BackendPlan) => {
  const width = Math.min(64, Math.max(...plan.lines.filter((line) => line.why).map((line) => line.text.length + 2), 0))
  const rows = plan.lines.map((line) => {
    const text = `${line.sign} ${line.text}`
    return line.why ? `${text.padEnd(width + 2)}  ← ${line.why}` : text
  })
  return [plan.summary, '', ...rows].join('\n')
}
