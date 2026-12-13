import cluster from 'node:cluster'
import { existsSync, readFileSync, watchFile } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { configProblems, EntranceClientsReported, HiveConfig, parseDuration, QuotaUsageReported, type PollenSummary, type QuotaUsage } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { createPool, migrate, pollenSecret, publishEvent, publishPollen } from '@hive/cell-kit'
import { CENSUS_MIGRATIONS, createMemoryCensus, openCensus, type Census } from './census.ts'
import { openBusCalls } from './calls.ts'
import { createMemorySessions, openSessions, SESSION_MIGRATIONS, type Sessions } from './sessions.ts'
import { createS3 } from './s3.ts'
import { openDataStores } from './stores.ts'
import { createEntrance } from './entrance.ts'
import { createCellPath } from './cells.ts'
import { createQuota } from './quota.ts'
import { loadSigningKey } from './tokens.ts'
import { timed, watchEventLoop } from './stalls.ts'

/**
 * Starts the entrance from hive.config.yaml at the repository root.
 * - PORT: 8080 by default; HOST: 127.0.0.1 by default;
 * - HIVE_ENTRANCE_KEY: the Ed25519 signing key, PKCS#8 PEM; without it a fresh key per start (development);
 * - HIVE_DEV_ORIGINS: extra origins for local frontends, comma-separated, e.g. http://localhost:5173;
 * - HIVE_CONSOLE_ORIGINS: local consoles that may read /v1/census, comma-separated;
 * - HIVE_CENSUS: postgres (default) or memory. In Postgres the census outlives a restart and counts
 *   every entrance instance; if Postgres cannot be reached at start, the census is kept in memory;
 * - HIVE_CENSUS_URL: where it is read and written (through PgBouncer, 127.0.0.1:6432), and
 *   HIVE_CENSUS_MIGRATE_URL: where its table is created (Postgres directly, 127.0.0.1:5532). The
 *   sessions (resumeFrom) and the contract declarations by hash live next to it, and follow it into memory;
 * - every 10 s each app's clients go to hive.sys.entrance.clients.<app> over the same NATS connection
 *   as the server functions: hellos, resumes, refusals, live sessions, and the versions a change breaks;
 * - the bot tokens named by telegramBotTokenEnv in the config;
 * - HIVE_DATA: postgres (default) or off. Each app with collections is served from its own database
 *   with its data role: HIVE_DATA_URL (through PgBouncer) and HIVE_DATA_MIGRATE_URL (directly, for the
 *   tables and for LISTEN), templates with {app} and {role};
 * - HIVE_CALLS: nats (default) or off. Server functions go over NATS_URL as NATS_USER / NATS_PASSWORD
 *   (hive-entrance / hive-entrance-dev locally), which may publish only hive.call.>;
 * - HIVE_FILES: s3 (default) or off. Files go to HIVE_FILES_ENDPOINT (MinIO, http://127.0.0.1:9120),
 *   bucket HIVE_FILES_BUCKET (hive-files), as HIVE_FILES_ACCESS_KEY / HIVE_FILES_SECRET_KEY; without
 *   them in the environment, from infra/.env.files (written by `hive up`).
 */
/**
 * One of the entrance's processes (HIVE_ENTRANCE_WORKERS, main.ts), or null when it runs alone. A worker
 * keeps 1/N of each quota and sends its usage and pollen to the primary, which adds them up and hands the
 * sum to worker 1 to publish: the bus hears the entrance as one.
 */
const worker = cluster.isWorker ? { id: Number(process.env.HIVE_ENTRANCE_WORKER ?? cluster.worker?.id ?? 1), of: Number(process.env.HIVE_ENTRANCE_WORKERS ?? 1) } : null
const speaks = !worker || worker.id === 1
const log = (line: string) => console.log(`[entrance${worker ? `#${worker.id}` : ''}] ${new Date().toISOString().slice(11, 19)} ${line}`)

const path = process.env.HIVE_CONFIG ?? join(import.meta.dirname, '..', '..', '..', 'hive.config.yaml')
const checkConfig = compileCheck(HiveConfig, 'config')

/** The config if it is sound, or what is wrong with it. */
const readConfig = (): { config: HiveConfig } | { problems: string[] } => {
  try {
    const config = parse(readFileSync(path, 'utf8')) as HiveConfig
    const problem = checkConfig(config)
    const problems = problem ? [problem] : configProblems(config)
    return problems.length ? { problems } : { config }
  } catch (error) {
    return { problems: [(error as Error).message.split('\n')[0]] }
  }
}

const first = readConfig()
if ('problems' in first) {
  console.error(`hive.config.yaml is wrong:\n${first.problems.map((text) => `- ${text}`).join('\n')}`)
  process.exit(1)
}
let config = first.config

// A new app or key takes effect without a restart. A broken edit is not applied: the last sound config stays.
watchFile(path, { interval: 1_000 }, () => {
  const next = readConfig()
  if ('problems' in next) return log(`hive.config.yaml changed but is wrong, keeping the previous one: ${next.problems.join('; ')}`)
  config = next.config
  log(`hive.config.yaml reloaded: apps ${Object.keys(config.apps).join(', ')}`)
  void stores?.sync(config)
})

const CENSUS_URL = process.env.HIVE_CENSUS_URL ?? 'postgres://hive-entrance:hive-entrance-dev@127.0.0.1:6432/hive_system'
const CENSUS_MIGRATE_URL = process.env.HIVE_CENSUS_MIGRATE_URL ?? 'postgres://hive-entrance:hive-entrance-dev@127.0.0.1:5532/hive_system'

const openPostgresCensus = async () => {
  const direct = createPool(CENSUS_MIGRATE_URL, { max: 1, application: 'hive-entrance-migrate' })
  try {
    const applied = await migrate(direct, [...CENSUS_MIGRATIONS, ...SESSION_MIGRATIONS])
    if (applied.length) log(`census: created ${applied.join(', ')}`)
  } finally {
    await direct.end()
  }
  const pool = createPool(CENSUS_URL, { max: 2, application: 'hive-entrance' })
  try {
    const census = await openCensus({ db: pool, log })
    const lines = census.entries()
    log(`census in Postgres: ${lines.length} client versions, ${lines.reduce((sum, line) => sum + line.hellos, 0)} hellos`)
    const sessions = await openSessions({ db: pool, log })
    log('sessions in Postgres')
    return { census, sessions, pool }
  } catch (error) {
    await pool.end()
    throw error
  }
}

const opened =
  process.env.HIVE_CENSUS === 'memory'
    ? undefined
    : await openPostgresCensus().catch((error: Error) => {
        log(`census: Postgres is not reachable (${error.message}); the census stays in memory until the next start`)
        return undefined
      })
const census: Census = opened?.census ?? createMemoryCensus()
const sessions: Sessions = opened?.sessions ?? createMemorySessions()

const stores =
  process.env.HIVE_DATA === 'off'
    ? null
    : openDataStores({
        url: process.env.HIVE_DATA_URL ?? 'postgres://{role}:{role}-dev@127.0.0.1:6432/{app}',
        migrateUrl: process.env.HIVE_DATA_MIGRATE_URL ?? 'postgres://{role}:{role}-dev@127.0.0.1:5532/{app}',
        log,
      })
await stores?.sync(config)
const seconds = (duration: string) => Math.round(parseDuration(duration) / 1000)

const calls =
  process.env.HIVE_CALLS === 'off'
    ? null
    : openBusCalls({ servers: process.env.NATS_URL ?? '127.0.0.1:4222', user: process.env.NATS_USER ?? 'hive-entrance', pass: process.env.NATS_PASSWORD ?? 'hive-entrance-dev', log })

/** The files account: the environment first, then infra/.env.files; null if neither has it. */
const filesAccount = () => {
  const fromFile: Record<string, string> = {}
  const envFile = join(import.meta.dirname, '..', '..', '..', 'infra', '.env.files')
  if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
      const at = line.indexOf('=')
      if (at > 0 && !line.startsWith('#')) fromFile[line.slice(0, at)] = line.slice(at + 1)
    }
  }
  const accessKey = process.env.HIVE_FILES_ACCESS_KEY ?? fromFile.HIVE_FILES_ACCESS_KEY
  const secretKey = process.env.HIVE_FILES_SECRET_KEY ?? fromFile.HIVE_FILES_SECRET_KEY
  return accessKey && secretKey ? { accessKey, secretKey } : null
}

const account = process.env.HIVE_FILES === 'off' ? null : filesAccount()
if (process.env.HIVE_FILES !== 'off' && !account) log('files: no storage account (infra/.env.files, run npm run hive -- up); uploads are refused as unavailable')
const files = account
  ? createS3({ endpoint: process.env.HIVE_FILES_ENDPOINT ?? 'http://127.0.0.1:9120', region: process.env.HIVE_FILES_REGION ?? 'us-east-1', bucket: process.env.HIVE_FILES_BUCKET ?? 'hive-files', ...account })
  : null

// The single quota (ADR-0010): the entrance is the hive's only door from outside, so each app's rpsApp is one bucket here,
// for the direct path to cells and for /v1/data alike.
const quota = createQuota(undefined, worker ? 1 / worker.of : 1)
// The direct path to cells (ADR-0010): routing from the orchestrator, rules from the guard, pollen signed with the hive's secret.
const cells = calls
  ? createCellPath({ connection: calls.connection, config: () => config, secret: pollenSecret(), quota, log, ...(worker ? { publish: (summary: PollenSummary) => process.send?.({ hive: 'pollen', summary }) } : {}) })
  : null

const entrance = await createEntrance({
  port: Number(process.env.PORT ?? 8080),
  host: process.env.HOST ?? '127.0.0.1',
  config: () => config,
  key: loadSigningKey(process.env.HIVE_ENTRANCE_KEY),
  env: process.env,
  devOrigins: (process.env.HIVE_DEV_ORIGINS ?? '').split(',').filter(Boolean),
  consoleOrigins: (process.env.HIVE_CONSOLE_ORIGINS ?? '').split(',').filter(Boolean),
  census,
  sessions,
  ...(cells ? { cells } : {}),
  ...(stores
    ? {
        api: {
          store: stores.store,
          live: stores.live,
          quota,
          ...(calls ? { call: calls.call } : {}),
          files,
          auth: () => ({ accessTtlS: seconds(config.security.tokens.accessTtl), refreshTtlS: seconds(config.security.tokens.refreshTtl), rotateRefresh: config.security.tokens.rotateRefresh }),
        },
      }
    : {}),
  log,
})
// where the event loop goes: stalls and the periodic work over 10 ms, named in the log (stalls.ts)
const loop = watchEventLoop(log)
log(`listening on ${process.env.HOST ?? '127.0.0.1'}:${entrance.port}${worker ? ` (process ${worker.id} of ${worker.of}, the quota dealt by demand)` : ''}, apps ${Object.keys(config.apps).join(', ')}`)

// Who comes to each app, and which frontend versions the contract now breaks: for the console and the guardian.
const source = `cell://_system/entrance/${process.pid}`
const broken = new Map<string, string>()
const reportClients = async () => {
  const reports = await entrance.clients()
  for (const report of reports) {
    const breaks = report.versions.filter((version) => version.status === 'breaks').map((version) => `${version.platform} ${version.appVersion} (${version.sessions} сесс.)`).join(', ')
    if (breaks !== (broken.get(report.app) ?? '')) log(breaks ? `compatibility: ${report.app}: the contract now breaks ${breaks}` : `compatibility: ${report.app}: no frontend version is broken any more`)
    broken.set(report.app, breaks)
    const nc = calls?.connection()
    if (nc) await publishEvent(nc, EntranceClientsReported, EntranceClientsReported.create(report, { source, subject: `entrance:${report.app}` })).catch(() => undefined)
  }
}
// the census is shared in Postgres: one process of several says it for all
const clientsTimer = setInterval(timed('clients report', () => void (speaks ? reportClients() : Promise.resolve()).catch((error: Error) => log(`clients report failed: ${error.message}`))), 10_000)
clientsTimer.unref()

// Every 5 s each app's use of its quota (hive.sys.quota.usage.<app>): what the queen reads to see an app pressed
// against it, and the quorum to judge a quota plan. Refusals are said in the log once a minute.
const USAGE_EVERY_MS = 5_000
const refusedInMinute = new Map<string, number>()
const publishUsage = (reports: QuotaUsage[]) => {
  const nc = calls?.connection()
  for (const report of reports) {
    if (report.refused > 0) refusedInMinute.set(report.app, (refusedInMinute.get(report.app) ?? 0) + report.refused)
    if (nc) void publishEvent(nc, QuotaUsageReported, QuotaUsageReported.create(report, { source, subject: `quota:${report.app}` })).catch(() => undefined)
  }
}
const usageTimer = setInterval(timed('quota usage', () => {
  const reports = quota.report(Object.fromEntries(Object.entries(config.apps).map(([app, entry]) => [app, entry.quotas.rpsApp])))
  if (worker) process.send?.({ hive: 'usage', reports })
  else publishUsage(reports)
}), USAGE_EVERY_MS)
usageTimer.unref()
// one of several: the primary hears this process's demand each second and deals the quota's parts by it
const demandTimer = worker ? setInterval(timed('quota demand', () => process.send?.({ hive: 'demand', counts: quota.demand() })), 1_000) : null
demandTimer?.unref()
const refusalsTimer = setInterval(timed('quota refusals', () => {
  for (const [app, count] of refusedInMinute) log(`quota: ${app}: ${count} request(s) refused over rpsApp ${config.apps[app]?.quotas.rpsApp} in the last minute`)
  refusedInMinute.clear()
}), 60_000)
refusalsTimer.unref()

// The last counts go to Postgres before the process ends.
const stop = () =>
  void entrance
    .close()
    .then(() => [clientsTimer, usageTimer, refusalsTimer, demandTimer].forEach((timer) => timer && clearInterval(timer)))
    .then(() => loop.stop())
    .then(() => cells?.close())
    .then(() => census.close())
    .then(() => sessions.close())
    .then(() => stores?.close())
    .then(() => calls?.close())
    .then(() => opened?.pool.end())
    .finally(() => process.exit(0))
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
// from the primary: the sums of every process's usage and pollen to publish (worker 1), or the order to stop
process.on('message', (message: { hive?: string; usage?: QuotaUsage[]; pollen?: PollenSummary[]; shares?: Record<string, number> }) => {
  if (message?.hive === 'stop') return stop()
  if (message?.hive === 'shares') return quota.setShares(message.shares ?? {})
  if (message?.hive !== 'publish') return
  publishUsage(message.usage ?? [])
  for (const summary of message.pollen ?? []) publishPollen(calls?.connection() ?? null, summary, 'cell://_system/entrance/cells')
})
