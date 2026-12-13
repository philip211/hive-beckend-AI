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
 * - 1.2.0: the `cell-feed` message and the `watch` command: the event feed of one cell.
 * - 1.3.0: the `human` quorum check (a class C plan waits for a person) and the queen's `mind`
 *   (model or plan library).
 * - 1.4.0: `storage` in the hive state: storage evolution (ADR-0009), each change with its checks,
 *   forecast and measured effect.
 * - 1.5.0: the `decide` command: a person approves or rejects a plan or a storage change that waits for one.
 * - 1.6.0: the `plan-applied` signal: the orchestrator applied an approved plan (or rolled it back).
 * - 1.7.0: the `forecast-checked` signal: the quorum measured whether a plan's forecast came true.
 * - 1.8.0: storage status `advised`: the live hive measured the change and advises it, nothing runs its checks.
 * - 1.9.0: index plans run live: hive.sys.plan.trialed (the masked-copy canary of a storage plan) and forecast source `copy`.
 * - 1.10.0: `backups` in the hive state (slice 3) and the `backup` command: back up now, drill a restore,
 *   restore a point-in-time copy or remove it.
 * - 1.11.0: storage plans undo themselves: hive.sys.plan.revert (the quorum) and hive.sys.plan.reverted
 *   (the orchestrator), the `plan-reverted` signal and storage status `rolled-back`; the trial asks the planner first (HypoPG, `planner`
 *   in hive.sys.plan.trialed), and a storage change shows the hypothetical-index and auto-rollback checks;
 *   `clients` in the hive state: the entrance's sessions and the compatibility of each client version.
 * - 1.12.0: cache plans run live: set-cache on a GET route, kept by the cell's front; its canary is the
 *   cache itself (hive.sys.plan.canary-started with instance `front:<app>.<cell>`), its forecast
 *   `route_db_reads_per_s`, and a storage change of rule `cache` with the auto-rollback check.
 * - 1.13.0: an index on a key inside JSONB: a storage filter carries `asText` (the key read with ->>),
 *   and add-index / drop-index take `path` next to the one JSONB column, for an index on the expression
 *   (col->'a'->>'b') that speeds the read up with no change to the cell's code.
 * - 1.14.0: a cell's front holds its SLO under overload: it lets in only as many requests at once as
 *   keep the cell's p95, and answers the rest at once with 503 (`shed` in hive.sys.quota.usage); a
 *   manifest's `pressure.cache` names the GET routes the front may answer from a cache while the
 *   project is on the homeostasis ladder's cache step or higher.
 * - 1.15.0: pollen (ADR-0010): a door stamps every request with a signed marker (x-hive-pollen, traceparent),
 *   the door and each instance send summaries by route and key (hive.sys.pollen.<app>.<cell>), and the
 *   guard raises anomalies (hive.sys.guard.anomaly) and an `anomaly` signal on the stream.
 * - 1.16.0: targeted rules: the guard limits or blocks one key (hive.sys.guard.rule-set, rule-cleared) and
 *   sends each app's table to the doors (hive.sys.rules.<app>); the door answers that key 403 or 429, and
 *   nobody else. A light rule (a limit, or a block of at most fifteen minutes) needs no person.
 * - 1.17.0: the direct path: the orchestrator publishes each cell's routing (hive.sys.routing.<app>.<cell>)
 *   and the entrance serves the cell's HTTP at /v1/cells/<app>/<cell>/ from it, with its own door (fuse,
 *   cache, rules, quota, pollen); its refusals count as the cell's pressure (`shed` in pollen).
 * - 1.18.0: one door: the orchestrator's fronts no longer listen, the entrance is the only way into a cell
 *   and keeps each app's one quota (hive.sys.quota.usage.<app> now comes from the entrance). An instance
 *   outlives its orchestrator and is adopted by the next one over its supervisor paths (POST /_hive/supervise,
 *   /_hive/shutdown with x-hive-supervisor), which no door passes on.
 */
export const PROTOCOL_VERSION = '1.18.0'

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
