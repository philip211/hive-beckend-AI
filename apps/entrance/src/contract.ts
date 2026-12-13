import { createHash } from 'node:crypto'
import { CAPABILITIES, type Capability, type ContractDeclaration, type HiveConfig } from '@hive/contracts'
import { CATALOG, negotiate, type Release } from './catalog.ts'

/**
 * The contract of an app: the version of each capability it is enabled for, its collections as
 * declared (fields, types, rules) and its file buckets. Same for every client of the app. Codegen writes it into the
 * frontend (`npm run hive -- codegen <app>`); the handshake compares, so a frontend built against an
 * older declaration hears `compatible: false` and can ask the person to update.
 */

/** JSON with keys in order: the same declaration gives the same hash however the YAML was laid out. */
const stable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/** What the hash covers, kept by hash so the compatibility guard can tell what changed for an older frontend. */
export const contractDeclaration = (appId: string, app: HiveConfig['apps'][string], catalog: Record<Capability, Release[]> = CATALOG, now = Date.now()): ContractDeclaration => {
  const versions = CAPABILITIES.flatMap((capability): [Capability, string][] => {
    const range = app.capabilities[capability]
    const result = range ? negotiate(catalog[capability], range, range, now) : null
    return result?.kind === 'granted' ? [[capability, result.version]] : []
  })
  return { app: appId, versions, data: app.data ?? null, ...(app.files ? { files: app.files } : {}) }
}

export const hashDeclaration = (declaration: ContractDeclaration) => createHash('sha256').update(stable(declaration)).digest('hex')

export const contractHash = (appId: string, app: HiveConfig['apps'][string], catalog: Record<Capability, Release[]> = CATALOG, now = Date.now()) =>
  hashDeclaration(contractDeclaration(appId, app, catalog, now))
