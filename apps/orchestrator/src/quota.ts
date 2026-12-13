import { readFileSync } from 'node:fs'
import type { HiveConfig } from '@hive/contracts'
import { parse } from 'yaml'

/**
 * Quotas in action on the orchestrator's side (hive.config.yaml, apps.*.quotas):
 * - rpsApp: kept by the entrance, the hive's only door from outside (apps/entrance/src/quota.ts); the
 *   orchestrator reads it only to split the database connection budget by it.
 * - resources.memory of the manifest: the ceiling of each instance's V8 heap. An instance that grows
 *   past it ends with an out-of-memory error and the pool starts a replacement, instead of the
 *   process eating the server's memory and its neighbours' with it.
 */

/** Mebibytes in a Kubernetes-style quantity: 256Mi, 1Gi, 0.5Gi, or bytes. */
export const memoryMb = (quantity: string) => {
  const match = /^(\d+(?:\.\d+)?)(m|Mi|Gi)?$/.exec(quantity)
  if (!match) throw new Error(`${quantity} is not a quantity`)
  const value = Number(match[1])
  if (match[2] === 'Gi') return value * 1024
  if (match[2] === 'Mi') return value
  return value / (match[2] === 'm' ? 1000 : 1) / (1024 * 1024)
}

/** Part of the instance's memory the V8 heap may take; the rest is the runtime, buffers and native code. */
const HEAP_SHARE = 0.75
const MIN_HEAP_MB = 64

/** node --max-old-space-size for an instance of a cell with this resources.memory. */
export const heapCeilingMb = (quantity: string) => Math.max(MIN_HEAP_MB, Math.floor(memoryMb(quantity) * HEAP_SHARE))

/** rpsApp of every app in hive.config.yaml; an unreadable file gives none. */
export const readAppRates = (path: string): Record<string, number> => {
  try {
    const config = parse(readFileSync(path, 'utf8')) as HiveConfig
    return Object.fromEntries(Object.entries(config.apps ?? {}).flatMap(([name, app]) => (app?.quotas?.rpsApp ? [[name, app.quotas.rpsApp]] : [])))
  } catch {
    return {}
  }
}
