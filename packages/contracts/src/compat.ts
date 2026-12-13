import type { AppData, AppFiles, DataCollection, DataField } from './data.ts'
import type { Capability, Platform } from './entrance.ts'

/**
 * The compatibility guard: which frontends a change of an app's contract breaks. A frontend is built
 * against one declaration (codegen writes its hash in); the entrance keeps every declaration by hash and
 * the sessions say which hashes still come in. A change that only adds (a collection, an optional field,
 * an index, a bucket, a minor version) breaks nobody: expand first, contract once no one uses the old.
 */

/** What the contract hash covers: the version of each capability, the collections and the buckets. */
export type ContractDeclaration = { app: string; versions: [Capability, string][]; data: AppData | null; files?: AppFiles }

/** breaks: a client built against `before` fails (a field it writes is gone); warns: it may be refused now (stricter rules). */
export type ContractChange = { severity: 'breaks' | 'warns'; path: string; text: string }

const READ_ORDER = ['public', 'signed-in', 'owner']
const WRITE_ORDER = ['signed-in', 'owner', 'nobody']
const major = (version: string) => version.split('.')[0]

/** A field old clients do not send but the store now requires: frontends write it and the hive does not fill it. */
const mustBeSent = (collection: DataCollection, field: DataField) => collection.write !== 'nobody' && !field.optional && !field.auto

const fieldChanges = (at: string, name: string, before: DataField, after: DataField | undefined, collection: DataCollection): ContractChange[] => {
  const path = `${at}.fields.${name}`
  if (!after) return [{ severity: 'breaks', path, text: `поле ${name} убрано: старые клиенты читают и пишут его` }]
  if (after.type !== before.type) return [{ severity: 'breaks', path, text: `тип поля ${name}: ${before.type} → ${after.type}` }]
  const changes: ContractChange[] = []
  const lost = (before.values ?? []).filter((value) => !(after.values ?? []).includes(value))
  if (lost.length) changes.push({ severity: 'breaks', path, text: `из ${name} убраны значения ${lost.join(', ')}` })
  if (before.optional && mustBeSent(collection, after)) changes.push({ severity: 'breaks', path, text: `поле ${name} стало обязательным: старые клиенты пишут без него` })
  if (after.maxLength && (!before.maxLength || after.maxLength < before.maxLength)) changes.push({ severity: 'warns', path, text: `${name} короче: не больше ${after.maxLength} символов` })
  if (after.unique && !before.unique) changes.push({ severity: 'warns', path, text: `${name} стало уникальным: повтор получит conflict` })
  return changes
}

const collectionChanges = (name: string, before: DataCollection, after: DataCollection | undefined): ContractChange[] => {
  const at = `data.collections.${name}`
  if (!after) return [{ severity: 'breaks', path: at, text: `коллекция ${name} убрана` }]
  const changes = Object.entries(before.fields).flatMap(([field, spec]) => fieldChanges(at, field, spec, after.fields[field], after))
  for (const [field, spec] of Object.entries(after.fields)) {
    if (!(field in before.fields) && mustBeSent(after, spec)) changes.push({ severity: 'breaks', path: `${at}.fields.${field}`, text: `новое обязательное поле ${field}: старые клиенты его не пишут` })
  }
  if (before.live && !after.live) changes.push({ severity: 'breaks', path: at, text: `${name} больше не живая: подписки старых клиентов получат отказ` })
  if (READ_ORDER.indexOf(after.read) > READ_ORDER.indexOf(before.read)) changes.push({ severity: 'warns', path: at, text: `читать ${name}: ${before.read} → ${after.read}` })
  if (WRITE_ORDER.indexOf(after.write) > WRITE_ORDER.indexOf(before.write)) changes.push({ severity: 'warns', path: at, text: `писать в ${name}: ${before.write} → ${after.write}` })
  if (before.owner && after.owner !== before.owner) changes.push({ severity: 'warns', path: at, text: `владелец строк ${name}: ${before.owner} → ${after.owner ?? 'нет'}` })
  return changes
}

/** What a client built against `before` meets in `after`. Indexes are not a change for clients. */
export const contractChanges = (before: ContractDeclaration, after: ContractDeclaration): ContractChange[] => {
  const changes: ContractChange[] = []
  const versions = new Map(after.versions)
  for (const [capability, version] of before.versions) {
    const now = versions.get(capability)
    if (!now) changes.push({ severity: 'breaks', path: `capabilities.${capability}`, text: `возможность ${capability} больше не включена` })
    else if (major(now) !== major(version)) changes.push({ severity: 'breaks', path: `capabilities.${capability}`, text: `${capability} ${version} → ${now}: другая старшая версия` })
  }
  for (const [name, collection] of Object.entries(before.data?.collections ?? {})) changes.push(...collectionChanges(name, collection, after.data?.collections[name]))
  for (const [name, bucket] of Object.entries(before.files?.buckets ?? {})) {
    const path = `files.buckets.${name}`
    const now = after.files?.buckets[name]
    if (!now) {
      changes.push({ severity: 'breaks', path, text: `бакет ${name} убран` })
      continue
    }
    const lost = bucket.types.filter((type) => !now.types.includes(type))
    if (lost.length) changes.push({ severity: 'warns', path, text: `в ${name} больше не принимаются ${lost.join(', ')}` })
    if (now.maxMb < bucket.maxMb) changes.push({ severity: 'warns', path, text: `в ${name} файлы не больше ${now.maxMb} МБ (было ${bucket.maxMb})` })
    if (READ_ORDER.indexOf(now.read) > READ_ORDER.indexOf(bucket.read)) changes.push({ severity: 'warns', path, text: `читать ${name}: ${bucket.read} → ${now.read}` })
    if (WRITE_ORDER.indexOf(now.write) > WRITE_ORDER.indexOf(bucket.write)) changes.push({ severity: 'warns', path, text: `писать в ${name}: ${bucket.write} → ${now.write}` })
  }
  return changes
}

/** One version of a frontend as the sessions know it. `contractHash` is empty when it was built without codegen. */
export type ClientVersion = { platform: Platform; sdkVersion: string; appVersion: string; contractHash: string; sessions: number; active: number; lastSeen: number }

/**
 * - current: built against the contract as it is;
 * - compatible: built against an older one, and nothing it uses changed;
 * - breaks: something it uses is gone or changed;
 * - unknown: built without codegen, or against a declaration the hive never kept.
 */
export type ClientStatus = 'current' | 'compatible' | 'breaks' | 'unknown'
export type ClientCompatibility = ClientVersion & { status: ClientStatus; changes: ContractChange[] }

export const clientStatus = (hash: string, current: { hash: string; declaration: ContractDeclaration }, declarationOf: (hash: string) => ContractDeclaration | undefined): { status: ClientStatus; changes: ContractChange[] } => {
  if (!hash) return { status: 'unknown', changes: [] }
  if (hash === current.hash) return { status: 'current', changes: [] }
  const before = declarationOf(hash)
  if (!before) return { status: 'unknown', changes: [] }
  const changes = contractChanges(before, current.declaration)
  return { status: changes.some((change) => change.severity === 'breaks') ? 'breaks' : 'compatible', changes }
}

/** Every version of an app's frontends against its contract now, the broken ones and the most used first. */
export const compatibilityReport = (versions: ClientVersion[], current: { hash: string; declaration: ContractDeclaration }, declarationOf: (hash: string) => ContractDeclaration | undefined): ClientCompatibility[] => {
  const rank: Record<ClientStatus, number> = { breaks: 0, unknown: 1, compatible: 2, current: 3 }
  return versions
    .map((version) => ({ ...version, ...clientStatus(version.contractHash, current, declarationOf) }))
    .sort((a, b) => rank[a.status] - rank[b.status] || b.sessions - a.sessions)
}

/** «telegram 1.3 (412 сессий): поле rating убрано» for a person to read. */
export const describeBreak = (client: ClientCompatibility) =>
  `${client.platform} ${client.appVersion} (${client.sessions} сесс.): ${client.changes.filter((change) => change.severity === 'breaks').map((change) => change.text).join('; ')}`
