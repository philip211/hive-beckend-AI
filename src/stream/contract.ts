/**
 * Versioning and identity rules of the hive.stream contract.
 *
 * The contract follows semver: a new optional field is a minor version, removing or retyping a field
 * is a major one. A field to be removed is first marked deprecated and kept for a whole major version,
 * so dashboards that were not updated keep working.
 *
 * History:
 * - 1.0.0: snapshot, update, remove, hive, signal, scenario.
 * - 1.1.0: snapshot carries `protocol`; a signal carries `id`, `traceId` and `cause`.
 */
export const PROTOCOL_VERSION = '1.1.0'

const majorOf = (version: string) => Number(version.split('.')[0])

/**
 * Whether this dashboard can read a stream of the given version: same major version. A stream that
 * does not say its version predates 1.1 and is read as 1.0.
 */
export const isCompatible = (version: string | undefined) => {
  if (version === undefined) return true
  if (!/^\d+\.\d+\.\d+$/.test(version)) return false
  return majorOf(version) === majorOf(PROTOCOL_VERSION)
}

const randomHex = (bytes: number) =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, '0')).join('')

/**
 * A trace id in the OpenTelemetry format: 32 hex digits. Every event of one chain of decisions
 * carries it, from the cause to the last reaction, so the chain can be followed across cells.
 */
export const newTraceId = () => randomHex(16)

/**
 * An event id. The bus delivers at least once, so the same event may arrive twice;
 * a consumer remembers the ids it has seen and ignores a repeat.
 */
export const newEventId = () => randomHex(8)
