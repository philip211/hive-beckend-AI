import { readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import ts from 'typescript'
import type { Client, Collection, Field, FieldType, FieldUse, Filter, ReadQuery, ScanResult, Source, WriteQuery } from './model.ts'

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'coverage', '.git', '.next', '.turbo', '.vite'])
const CODE = /\.(tsx?|jsx?|mts|cts)$/
const NOT_APP_CODE = /\.(d\.ts|test\.\w+|spec\.\w+|stories\.\w+)$/

/** Every source file of the app: tests, stories and declarations say nothing about what the app needs. */
export const listSources = (root: string): string[] => {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIP_DIRS.has(name)) continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      else if (CODE.test(name) && !NOT_APP_CODE.test(name)) found.push(path)
    }
  }
  walk(root)
  return found.sort()
}

/** Filters supabase-js chains use; the hive SDK filters with where({ ... }). */
const COLUMN_FILTERS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'ilike', 'in', 'is', 'contains', 'match'])
const SUPABASE_METHODS = new Set([...COLUMN_FILTERS, 'select', 'insert', 'update', 'upsert', 'delete', 'order', 'range', 'single', 'maybeSingle'])
const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])

/**
 * Whether an expression is the signed-in user's id: `user.id`, `session.user.id`, `user!.id`, `me.id`, `auth.uid()`.
 * A plain identifier such as `authorId` is a parameter, not the current user.
 */
const isCurrentUser = (text: string) => /\b(user|session|me|viewer|currentUser|profile|account)\b[\w.!?]*\.id\b|\bauth\.uid\(\)/.test(text)

const IMAGE_NAME = /photo|image|img|avatar|picture|cover|thumbnail/i

type Step = { method: string; call: ts.CallExpression }

/** The calls chained after a root call: hive.data('x').where(...).orderBy(...).get(). */
const chainAfter = (root: ts.CallExpression): Step[] => {
  const steps: Step[] = []
  let current: ts.Expression = root
  while (ts.isPropertyAccessExpression(current.parent) && current.parent.expression === current && ts.isCallExpression(current.parent.parent)) {
    steps.push({ method: current.parent.name.text, call: current.parent.parent })
    current = current.parent.parent
  }
  return steps
}

const stringValue = (node: ts.Node | undefined): string | undefined => {
  if (!node) return undefined
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((span) => `{${span.expression.getText()}}${span.literal.text}`).join('')
  return undefined
}

const propertyName = (name: ts.PropertyName) => (ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : name.getText())

/** The properties of an object literal (or the first one of an array of them), with their value expressions. */
const objectEntries = (node: ts.Expression | undefined): { name: string; value: ts.Expression; at: ts.Node }[] => {
  if (!node) return []
  const object = ts.isArrayLiteralExpression(node) ? node.elements[0] : node
  if (!object || !ts.isObjectLiteralExpression(object)) return []
  return object.properties.flatMap((property): { name: string; value: ts.Expression; at: ts.Node }[] => {
    if (ts.isPropertyAssignment(property)) return [{ name: propertyName(property.name), value: property.initializer, at: property }]
    if (ts.isShorthandPropertyAssignment(property)) return [{ name: property.name.text, value: property.name, at: property }]
    return []
  })
}

/**
 * Reads a frontend and reports every data access it can see (`hive scan`, slice 2 of the plan).
 * It uses the TypeScript compiler itself: the syntax tree for the calls and the type checker for the
 * types of fields. Chains split over variables (`const q = hive.data('x'); q.where(...)`) are not followed.
 */
export const scanProject = (root: string): ScanResult => {
  const files = listSources(root)
  const program = ts.createProgram(files, {
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    types: [],
  })
  const checker = program.getTypeChecker()
  const normalize = (path: string) => path.replaceAll('\\', '/').toLowerCase()
  const ownFiles = new Set(files.map(normalize))

  const collections = new Map<string, Collection>()
  const result: ScanResult = { files: files.length, collections: [], buckets: [], auth: [], calls: [], endpoints: [] }

  const collection = (name: string, client: Client) => {
    let found = collections.get(name)
    if (!found) {
      found = { name, clients: [], fields: [], reads: [], writes: [], channels: [] }
      collections.set(name, found)
    }
    if (!found.clients.includes(client)) found.clients.push(client)
    return found
  }

  const classify = (type: ts.Type): FieldType => {
    if (type.isUnion()) {
      const present = type.types.filter((part) => !(part.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null | ts.TypeFlags.Void)))
      const optional = present.length < type.types.length
      if (present.length && present.every((part) => part.isStringLiteral())) {
        return { kind: 'enum', values: present.map((part) => (part as ts.StringLiteralType).value), optional }
      }
      if (present.length && present.every((part) => part.flags & ts.TypeFlags.BooleanLiteral)) return { kind: 'boolean', optional }
      if (present.length === 1) return { ...classify(present[0]), optional }
      return { kind: 'unknown', optional }
    }
    if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.TemplateLiteral)) return { kind: 'text' }
    if (type.flags & (ts.TypeFlags.Number | ts.TypeFlags.NumberLiteral)) return { kind: 'number' }
    if (type.flags & (ts.TypeFlags.Boolean | ts.TypeFlags.BooleanLiteral)) return { kind: 'boolean' }
    if (checker.isArrayType(type) || checker.isTupleType(type)) return { kind: 'json' }
    if (type.getSymbol()?.getName() === 'Date') return { kind: 'date' }
    if (type.flags & ts.TypeFlags.Object) return { kind: 'json' }
    return { kind: 'unknown' }
  }

  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || !ownFiles.has(normalize(file.fileName))) continue
    const sourceOf = (node: ts.Node): Source => ({
      file: relative(root, file.fileName).replaceAll('\\', '/'),
      line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
    })
    const acceptsImages = /accept=["']image\//.test(file.text)

    const fieldsFromObject = (node: ts.Expression | undefined, use: FieldUse): Field[] =>
      objectEntries(node).map(({ name, value, at }) => ({ name, type: classify(checker.getTypeAtLocation(value)), use, source: sourceOf(at) }))

    const fieldsFromTypeArgument = (call: ts.CallExpression): Field[] => {
      const typeNode = call.typeArguments?.[0]
      if (!typeNode) return []
      const type = checker.getTypeFromTypeNode(typeNode)
      return type.getProperties().map((property) => {
        const declared = classify(checker.getTypeOfSymbolAtLocation(property, call))
        const optional = declared.optional || !!(property.flags & ts.SymbolFlags.Optional)
        return { name: property.getName(), type: { ...declared, optional }, use: 'type' as const, source: sourceOf(property.declarations?.[0] ?? typeNode) }
      })
    }

    /** One query chain on a table, from either client. */
    const readChain = (root: ts.CallExpression, name: string, client: Client) => {
      const target = collection(name, client)
      target.fields.push(...fieldsFromTypeArgument(root))
      const steps = chainAfter(root)
      const filters: Filter[] = []
      let order: ReadQuery['order']
      let live = false
      let write: WriteQuery | null = null

      for (const { method, call } of steps) {
        const [first, second] = call.arguments
        if (method === 'where') {
          for (const { name: field, value, at } of objectEntries(first)) {
            filters.push({ field, owner: isCurrentUser(value.getText()) })
            target.fields.push({ name: field, type: classify(checker.getTypeAtLocation(value)), use: 'filter', source: sourceOf(at) })
          }
        } else if (COLUMN_FILTERS.has(method)) {
          const field = stringValue(first)
          if (field) {
            filters.push({ field, owner: !!second && isCurrentUser(second.getText()) })
            target.fields.push({ name: field, type: second ? classify(checker.getTypeAtLocation(second)) : { kind: 'unknown' }, use: 'filter', source: sourceOf(call) })
          }
        } else if (method === 'orderBy' || method === 'order') {
          const field = stringValue(first)
          if (field) {
            const descending = stringValue(second) === 'desc' || objectEntries(second).some((entry) => entry.name === 'ascending' && entry.value.getText() === 'false')
            order = { field, descending }
            target.fields.push({ name: field, type: { kind: 'unknown' }, use: 'order', source: sourceOf(call) })
          }
        } else if (method === 'select') {
          for (const column of (stringValue(first) ?? '').split(',').map((part) => part.trim())) {
            if (/^[a-z_][\w]*$/i.test(column)) target.fields.push({ name: column, type: { kind: 'unknown' }, use: 'select', source: sourceOf(call) })
          }
        } else if (method === 'live') {
          live = true
        } else if (WRITES.has(method)) {
          const entries = objectEntries(first)
          target.fields.push(...fieldsFromObject(first, 'write'))
          write = {
            kind: method as WriteQuery['kind'],
            fields: entries.map((entry) => entry.name),
            owner: entries.filter((entry) => isCurrentUser(entry.value.getText())).map((entry) => entry.name),
            source: sourceOf(call),
          }
        }
      }

      if (write) target.writes.push(write)
      else target.reads.push({ filters, order, live, source: sourceOf(root) })
    }

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) inspect(node)
      ts.forEachChild(node, visit)
    }

    const inspect = (call: ts.CallExpression) => {
      const callee = call.expression
      const [first, second] = call.arguments

      if (ts.isIdentifier(callee) && callee.text === 'fetch') {
        const url = stringValue(first)
        if (!url) return
        const init = objectEntries(second)
        const method = stringValue(init.find((entry) => entry.name === 'method')?.value) ?? 'GET'
        const body = init.find((entry) => entry.name === 'body')?.value
        const payload = body && ts.isCallExpression(body) && body.expression.getText() === 'JSON.stringify' ? body.arguments[0] : undefined
        result.endpoints.push({ method: method.toUpperCase(), url, fields: objectEntries(payload).map((entry) => entry.name), source: sourceOf(call) })
        return
      }
      if (!ts.isPropertyAccessExpression(callee)) return
      const method = callee.name.text
      const receiver = callee.expression
      const receiverName = ts.isPropertyAccessExpression(receiver) ? receiver.name.text : ts.isIdentifier(receiver) ? receiver.text : ''

      if (receiverName === 'axios' && ['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
        const url = stringValue(first)
        if (url) result.endpoints.push({ method: method.toUpperCase(), url, fields: objectEntries(second).map((entry) => entry.name), source: sourceOf(call) })
        return
      }

      const name = stringValue(first)
      if (method === 'data' && name) return readChain(call, name, 'hive')

      if (method === 'from' && name) {
        if (receiverName === 'storage') {
          if (chainAfter(call).some((step) => step.method === 'upload')) {
            result.buckets.push({ name, imagesOnly: IMAGE_NAME.test(name) || acceptsImages, source: sourceOf(call) })
          }
          return
        }
        // Array.from('x') and the like: only a chain with a query method is a table.
        if (receiverName !== 'Array' && chainAfter(call).some((step) => SUPABASE_METHODS.has(step.method))) return readChain(call, name, 'supabase')
        return
      }

      if (method === 'upload' && receiverName === 'files' && name) {
        result.buckets.push({ name, imagesOnly: IMAGE_NAME.test(name) || acceptsImages, source: sourceOf(call) })
        return
      }

      if (receiverName === 'auth' && /^sign(In|Up)/.test(method)) {
        result.auth.push({ method, fields: objectEntries(first).map((entry) => entry.name), source: sourceOf(call) })
        return
      }

      if (method === 'call' && name && /^[\w-]+(\.[\w-]+)+$/.test(name)) {
        result.calls.push({ name, args: objectEntries(second).map((entry) => entry.name), source: sourceOf(call) })
        return
      }

      // Supabase realtime: .on('postgres_changes', { table: 'orders' }, ...)
      if (method === 'on' && name === 'postgres_changes') {
        const table = stringValue(objectEntries(second).find((entry) => entry.name === 'table')?.value)
        if (table) collection(table, 'supabase').channels.push(sourceOf(call))
      }
    }

    visit(file)
  }

  result.collections = [...collections.values()].sort((a, b) => a.name.localeCompare(b.name))
  return result
}

