import { spawn } from 'node:child_process'
import { readFileSync, watchFile } from 'node:fs'
import { parse as parseYaml } from 'yaml'
import { join, resolve } from 'node:path'
import {
  PlanApplied,
  PlanApproved,
  PlanCanary,
  PlanCanaryStarted,
  PlanProposed,
  PlanRejected,
  PlanRevert,
  PlanReverted,
  PlanTrialed,
  quotaChangeOf,
  HomeostasisChanged,
  PollenReported,
  RoutingPublished,
  parseDuration,
  type HiveConfig,
  type HiveEvent,
  type IndexTrial,
  type Plan,
  type PlannerEstimate,
  type QuotaChange,
} from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { connectBus, createPool as createDatabasePool, follow, pollenSecret, publishEvent, recordStorageMigration, SYS_STREAM, type Pool, type StorageMigration } from '@hive/cell-kit'
import { cacheChangeOf, indexChangeOf, indexKeyLabel, liveRuleOf } from '@hive/storage'
import { findCells } from './catalog.ts'
import { watchCode } from './codeWatch.ts'
import { createDoor, type Door } from '@hive/door'
import { createPressure } from './pressure.ts'
import { createPool } from './pool.ts'
import { heapCeilingMb, readAppRates } from './quota.ts'
import { readQuota, writeQuota } from './quotaConfig.ts'
import { adoptRunning, processRunner } from './runner.ts'
import { createRegistry } from './registry.ts'
import { sweepLogs } from './logs.ts'
import { askPlanner, buildIndex, dropIndex, dropIndexMigration, indexMigration, trialIndex } from './storage.ts'

/**
 * The orchestrator on the live hive. It runs every cell under cells/: the cell's instances, minInstances
 * at start, and the cell's routing, which the entrance serves the cell's HTTP from (hive.sys.routing). It applies a plan only once the quorum
 * approved it (hive.sys.plan.approved from a cell://_system/quorum/ source), and reports each
 * attempt on hive.sys.plan.applied, rolled back or not.
 *
 * On start it replays the plan history: a plan applied before is not applied again, and an approved
 * plan never applied (the orchestrator stopped in between) is applied if it has not expired.
 *
 * A canary (hive.sys.plan.canary, from the quorum, classes B and C) tries the plan on part of the cell
 * and reports it on hive.sys.plan.canary-started. The canary holds until the verdict: an approval
 * promotes it, a rejection, or the plan expiring with no verdict, puts everything back.
 *
 * An index plan (kind storage, protocol 1.9) is carried out in the cell's own schema with the cell's own
 * role: its canary is a trial on a masked copy of the table (hive.sys.plan.trialed), asked of the planner
 * first (a hypothetical index), its application CREATE INDEX CONCURRENTLY (storage.ts). A built index is
 * written into the cell's storage.migrations.json too, so a fresh database gets it. When the quorum
 * finds the index did not do what it promised (hive.sys.plan.revert), its rollback drops it again and
 * hive.sys.plan.reverted says so; the migrations get a second entry that drops it.
 *
 * A cache plan (set-cache, 1.12) is carried out by the cell's door: its canary is the cache itself,
 * judged by the quorum against the cell's SLO, its rollback turns it off. Caches live in the doors'
 * memory, so on start the plan history turns back on every cache applied and not undone.
 *
 * --watch-cells: a change in a cell's code (or in cell-kit) rolls a new build through its instances.
 * NATS_URL (127.0.0.1:4222), NATS_USER / NATS_PASSWORD (hive-orchestrator / hive-orchestrator-dev locally).
 */

const root = resolve(import.meta.dirname, '..', '..', '..')
const source = 'cell://_system/orchestrator/main'
const QUORUM_SOURCE = 'cell://_system/quorum/'
const log = (line: string) => console.log(`[orchestrator] ${new Date().toISOString().slice(11, 19)} ${line}`)

const checkProposed = compileCheck(PlanProposed.schema, 'plan')
const checkApproved = compileCheck(PlanApproved.schema, 'approval')
const checkCanary = compileCheck(PlanCanary.schema, 'canary')
const checkRevert = compileCheck(PlanRevert.schema, 'revert request')
const checkHomeostasis = compileCheck(HomeostasisChanged.schema, 'homeostasis step')

const cells = await findCells(root)
// Pollen (ADR-0010): the instances, started from here, inherit the hive's secret and check the marker the entrance's doors sign with it.
process.env.HIVE_POLLEN_SECRET ??= pollenSecret()
const checkPollen = compileCheck(PollenReported.schema, 'pollen')
/**
 * Each cell's door (@hive/door), by `<app>.<cell>`: where its instances are, a canary's share, the routes
 * cached by a plan or by the pressure ladder. Since the single quota (ADR-0010) the door opens no port of
 * its own: the entrance serves every outside request from the routing it publishes, and keeps the quota,
 * the guard's rules and the fuse that keeps the SLO itself. Callers reach a cell only through the entrance.
 */
const doorsByCell = new Map<string, Door>()
const pools = new Map<string, ReturnType<typeof createPool>>()

// rpsApp lives in hive.config.yaml and is kept by the entrance; the orchestrator follows it only for the connection budget.
const configPath = join(root, 'hive.config.yaml')
let rates: Record<string, number> = readAppRates(configPath)
/** True if a known app's rpsApp moved since the last read. */
const applyRates = () => {
  const next = readAppRates(configPath)
  const moved = Object.entries(next).filter(([app, rate]) => app in rates && rates[app] !== rate)
  for (const [app, rate] of moved) log(`${app}: rpsApp is now ${rate}`)
  rates = next
  return moved.length > 0
}

/** The instances this machine's orchestrator runs (registry.ts): the next one adopts those still running. */
const registry = createRegistry(join(root, '.hive', 'instances'))
/** Each instance's log (logs.ts); the ones of instances long gone are removed. */
const logDir = join(root, '.hive', 'logs')
const swept = sweepLogs(logDir, new Set(cells.flatMap((cell) => registry.read(cell.manifest.id).flatMap((entry) => (entry.log ? [entry.log] : [])))))
if (swept) log(`removed ${swept} instance log(s) older than three days from ${logDir}`)

for (const cell of cells) {
  const app = cell.manifest.app
  const door = createDoor({ app, cell: cell.name, name: cell.name, from: 'orchestrator', sloMs: cell.manifest.slo.p95Ms })
  doorsByCell.set(`${app}.${cell.name}`, door)
  const heapMb = heapCeilingMb(cell.manifest.resources.memory)
  const pool = createPool({ name: cell.name, runner: processRunner({ ...cell, id: cell.manifest.id, heapMb }, registry, logDir), front: door, log })
  pools.set(cell.manifest.id, pool)
  // the instances the last orchestrator left serving go on serving: the entrance never loses its ports
  await pool.adopt(await adoptRunning({ id: cell.manifest.id, name: cell.name }, registry, log))
  const adopted = pool.count()
  const count = Math.max(1, cell.manifest.resources.minInstances)
  await pool.start(count)
  log(`${cell.name}: ${pool.count()} instance(s)${adopted ? ` (${adopted} adopted)` : ''}, heap up to ${heapMb} MB; served at the entrance /v1/cells/${app}/${cell.name}/, ${app} limited there to ${rates[app] ?? '∞'} rps`)
}

const nc = await connectBus({
  servers: process.env.NATS_URL ?? '127.0.0.1:4222',
  name: 'hive-orchestrator',
  user: process.env.NATS_USER ?? 'hive-orchestrator',
  pass: process.env.NATS_PASSWORD ?? 'hive-orchestrator-dev',
})
log('connected to NATS')

const appsWithCells = [...new Set(cells.map((cell) => cell.manifest.app))]

/**
 * What the entrance's doors answered from each cached route, by `<app>.<cell>` and route, summed from their
 * pollen since the start: a cache plan's canary reports what its trial served from the cache.
 */
const cacheCounts = new Map<string, { hits: number; misses: number }>()
const cacheCountOf = (cellId: string, route: string) => ({ ...(cacheCounts.get(`${cellId} ${route}`) ?? { hits: 0, misses: 0 }) })
const entrancePollen = nc.subscribe('hive.sys.pollen.>', {
  callback: (error, message) => {
    if (error) return
    try {
      const event = message.json() as { data: { app: string; cell: string; source: string; from: string; lines: { route: string; requests: number; cached: number }[] } }
      if (event.data?.from !== 'entrance' || event.data.source !== 'door' || checkPollen(event)) return
      const cellId = `${event.data.app}.${event.data.cell}`
      const door = doorsByCell.get(cellId)
      if (!door) return
      const cachedRoutes = new Set(door.caching().map((entry) => entry.route))
      for (const line of event.data.lines) {
        if (!cachedRoutes.has(line.route)) continue
        const count = cacheCounts.get(`${cellId} ${line.route}`) ?? { hits: 0, misses: 0 }
        count.hits += line.cached
        count.misses += line.requests - line.cached
        cacheCounts.set(`${cellId} ${line.route}`, count)
      }
    } catch {
      // statistics, not traffic
    }
  },
})

/**
 * Each cell's routing (1.17): the instances its door sends to, a canary, the routes cached, sent on
 * each change (checked every second) and every 5 s. The entrance serves a cell's HTTP directly from it.
 */
const routingSent = new Map<string, { at: number; text: string }>()
const routingTimer = setInterval(() => {
  const now = Date.now()
  for (const cell of cells) {
    const app = cell.manifest.app
    const door = doorsByCell.get(`${app}.${cell.name}`)
    if (!door) continue
    const { instances, canary } = door.targets()
    const table = { app, cell: cell.name, cellId: cell.manifest.id, sloMs: cell.manifest.slo.p95Ms, host: '127.0.0.1', instances, ...(canary ? { canary } : {}), cache: door.caching() }
    const text = JSON.stringify(table)
    const sent = routingSent.get(cell.manifest.id)
    if (sent && sent.text === text && now - sent.at < 5_000) continue
    routingSent.set(cell.manifest.id, { at: now, text })
    try {
      nc.publish(`hive.sys.routing.${app}.${cell.name}`, JSON.stringify(RoutingPublished.create({ ...table, ts: new Date(now).toISOString() }, { source })))
    } catch {
      // the entrance keeps the last table it had
    }
  }
}, 1_000)
routingTimer.unref()

const plans = new Map<string, Plan>()
const approved: string[] = []
const applied = new Set<string>()
const rejected = new Set<string>()
/** Applied plans whose change held (not rolled back as it was applied): the ones a revert can undo. */
const held = new Set<string>()
/** Plans whose rollback ran, or was refused, after they were applied: one answer per plan. */
const reverted = new Set<string>()
/** Revert requests read while the history was replayed: carried out once it is read, unless answered. */
const askedReverts = new Map<string, string>()
/** Canaries asked for while the history was replayed: started once it is read, if their plan is still open. */
const askedCanaries = new Map<string, number>()
/**
 * Running canaries by plan: how to keep the change and how to take it back. A capacity canary is an
 * instance in its pool; a quota canary is the new quota itself, tried on the whole app.
 */
type Canary = { instance: string | null; promote: () => Promise<{ applied: boolean; reason: string }>; abort: () => Promise<string>; expiry: NodeJS.Timeout }
const canaries = new Map<string, Canary>()
let ready = false
let queue = Promise.resolve()

const about = (planId: string) => ({ source, subject: `plan:${planId}` })

/** One connection per cell schema an index plan touched, with the cell's own role: opened on first use. */
const storagePools = new Map<string, Pool>()
/** The index a storage plan builds and the pool of the schema it builds it in, or why the orchestrator cannot. */
const storageOf = (plan: Plan) => {
  const change = indexChangeOf(plan)
  if ('problem' in change) return change
  const key = `${change.app}.${change.schema}`
  let pool = storagePools.get(key)
  if (!pool) {
    const cell = cells.find((entry) => entry.manifest.id.split('.')[0] === change.app && entry.name === change.schema)
    if (!cell?.databaseUrl) return { problem: `у соты ${key} нет адреса базы в .env.example` }
    pool = createDatabasePool(cell.databaseUrl, { max: 1, application: 'hive-orchestrator' })
    storagePools.set(key, pool)
  }
  const dir = cells.find((entry) => entry.manifest.id.split('.')[0] === change.app && entry.name === change.schema)!.dir
  return { change, pool, dir }
}

/** The route a cache plan caches and the door of its cell, or why the orchestrator cannot. */
const cacheOf = (plan: Plan) => {
  const change = cacheChangeOf(plan)
  if ('problem' in change) return change
  const front = doorsByCell.get(`${change.app}.${change.schema}`)
  if (!front) return { problem: `у улья нет соты ${change.app}.${change.schema}` }
  return { change, front }
}

/** The canary of a cache plan: the cache itself on the cell's door, until the verdict; the quorum judges the cell's SLO meanwhile. */
const startCacheTrial = async (plan: Plan, reportCanary: (started: boolean, reason: string, instance?: string) => Promise<void>) => {
  const target = cacheOf(plan)
  if ('problem' in target) return reportCanary(false, `${target.problem}: кэш не включал`)
  const { change, front } = target
  front.cache(change.route, change.ttlSeconds)
  const instance = `door:${change.app}.${change.schema}`
  const cellId = `${change.app}.${change.schema}`
  const before = cacheCountOf(cellId, change.route)
  const expiry = setTimeout(() => {
    queue = queue.then(() => abortCanary(plan.id, 'outlived its plan')).catch(() => undefined)
  }, Math.max(0, Date.parse(plan.expiresAt) - Date.now()) + 5_000)
  canaries.set(plan.id, {
    instance,
    promote: async () => {
      const after = cacheCountOf(cellId, change.route)
      const hits = after.hits - before.hits
      const misses = after.misses - before.misses
      return { applied: true, reason: `кэш ${change.route} на ${change.ttlSeconds} с остаётся: проба прошла${hits + misses > 0 ? ` (за пробу ${hits} ответов из кэша, ${misses} из соты)` : ''}` }
    },
    abort: async () => {
      front.cache(change.route, 0)
      return `кэш ${change.route} выключен`
    },
    expiry,
  })
  await reportCanary(true, `пробно включил кэш ${change.route} на ${change.ttlSeconds} с`, instance)
}

/** A storage change written into the cell's migrations; what to add to the report, said for a person. */
const remember = (dir: string, migration: StorageMigration) => {
  try {
    return recordStorageMigration(dir, migration) ? '; записан в storage.migrations.json соты' : '; в storage.migrations.json соты он уже был'
  } catch (error) {
    log(`writing ${migration.id} into the migrations of ${dir} failed: ${(error as Error).message}`)
    return `; в storage.migrations.json соты записать не удалось (${(error as Error).message})`
  }
}

/** The pool and the change of a plan the orchestrator can carry out, or why it cannot. */
const scalingOf = (plan: Plan) => {
  const [op] = plan.ops
  const pool = op && pools.get(op.target)
  if (!op || op.op !== 'scale-instances' || !pool) return { problem: `оркестратор не умеет применять ${op?.op ?? 'пустой план'} к ${op?.target ?? '—'}` }
  return { pool, from: op.params.from as number, to: op.params.to as number }
}

const apply = async (planId: string) => {
  if (applied.has(planId)) return
  applied.add(planId)
  const plan = plans.get(planId)
  if (!plan) return log(`approval for ${planId}, but its plan was never seen: nothing to apply`)
  const report = async (rolledBack: boolean, reason: string) => {
    await publishEvent(nc, PlanApplied, PlanApplied.create({ planId, rolledBack, reason }, about(planId)))
    log(`${rolledBack ? 'not applied' : 'applied'} ${planId}: ${reason}`)
  }
  const canary = canaries.get(planId)
  if (canary) {
    canaries.delete(planId)
    clearTimeout(canary.expiry)
    const outcome = await canary.promote()
    return report(!outcome.applied, outcome.reason)
  }
  if (Date.parse(plan.expiresAt) <= Date.now()) return report(true, 'план истёк до применения: ничего не менял')
  if (liveRuleOf(plan) === 'cache') {
    const target = cacheOf(plan)
    if ('problem' in target) return report(true, `${target.problem}: ничего не менял`)
    target.front.cache(target.change.route, target.change.ttlSeconds)
    return report(false, `кэш ${target.change.route} на ${target.change.ttlSeconds} с включён на двери ${target.change.app}.${target.change.schema}`)
  }
  if (plan.kind === 'storage') {
    const target = storageOf(plan)
    if ('problem' in target) return report(true, `${target.problem}: ничего не менял`)
    const outcome = await buildIndex(target.pool, target.change)
    if (!outcome.applied) return report(true, outcome.reason)
    return report(false, `${outcome.reason}${remember(target.dir, indexMigration(planId, target.change, Date.now()))}`)
  }
  if (plan.kind === 'thresholds') {
    const quota = quotaChangeOf(plan)
    if ('problem' in quota) return report(true, `${quota.problem}: ничего не менял`)
    const outcome = await setQuota(quota, quota.from, quota.to)
    return report(!outcome.applied, outcome.reason)
  }
  const change = scalingOf(plan)
  if ('problem' in change) return report(true, `${change.problem}: ничего не менял`)
  const outcome = await change.pool.scale(change.from, change.to)
  await report(!outcome.applied, outcome.reason)
}

const abortCanary = async (planId: string, why: string) => {
  const canary = canaries.get(planId)
  if (!canary) return
  canaries.delete(planId)
  clearTimeout(canary.expiry)
  log(`canary of ${planId} ${why}: ${await canary.abort()}`)
}

/**
 * The canary of an index plan: the planner asked about a hypothetical index first, then the index tried
 * on a masked copy of the table, and what it changed. An index the planner would not take is not copied for.
 */
const trial = async (plan: Plan) => {
  const report = async (ran: boolean, reason: string, measured?: IndexTrial, planner?: PlannerEstimate) => {
    await publishEvent(nc, PlanTrialed, PlanTrialed.create({ planId: plan.id, ran, reason, ...(measured ? { measured } : {}), ...(planner ? { planner } : {}) }, about(plan.id)))
    log(`trial of ${plan.id}: ${reason}`)
  }
  if (Date.parse(plan.expiresAt) <= Date.now()) return report(false, 'план истёк: копию не делал')
  const target = storageOf(plan)
  if ('problem' in target) return report(false, `${target.problem}: копию не делал`)
  const cost = (value: number) => Math.round(value).toLocaleString('ru-RU')
  const planner = await askPlanner(target.pool, target.change).catch((error: Error) => {
    log(`the planner of ${plan.id} could not be asked: ${error.message}; going straight to the copy`)
    return null
  })
  if (planner && !planner.used) {
    return report(false, `планировщик не взял бы индекс по ${indexKeyLabel(target.change)}: стоимость ${cost(planner.costBefore)} → ${cost(planner.costAfter)}; копию не делал`, undefined, planner)
  }
  const asked = planner ? `планировщик: стоимость ${cost(planner.costBefore)} → ${cost(planner.costAfter)}; ` : ''
  try {
    const measured = await trialIndex(target.pool, target.change)
    const read = (ms: number) => `${Math.round(ms * 10) / 10} мс`
    return report(true, `${asked}копия ${target.change.table}: ${measured.copiedRows} строк, чтение ${read(measured.beforeMs)} → ${read(measured.afterMs)}`, measured, planner ?? undefined)
  } catch (error) {
    return report(false, `${asked}копию сделать или замерить не удалось: ${(error as Error).message}`, undefined, planner ?? undefined)
  }
}

/**
 * The quorum found an applied index did not do what it promised: the plan's rollback drops it, and the
 * cell's migrations get the drop too. Answered once per plan, on hive.sys.plan.reverted.
 */
const revert = async (planId: string, why: string) => {
  if (reverted.has(planId)) return
  reverted.add(planId)
  const report = async (done: boolean, reason: string) => {
    await publishEvent(nc, PlanReverted, PlanReverted.create({ planId, reverted: done, reason }, about(planId)))
    log(`${done ? 'reverted' : 'did not revert'} ${planId} (${why}): ${reason}`)
  }
  const plan = plans.get(planId)
  if (!plan) return report(false, 'плана нет в истории: откатывать нечего')
  if (!held.has(planId)) return report(false, 'план не применялся или не удержался: откатывать нечего')
  if (plan.kind !== 'storage') return report(false, `откат после применения умеют только планы хранилища, а это «${plan.kind}»`)
  if (liveRuleOf(plan) === 'cache') {
    const cached = cacheOf(plan)
    if ('problem' in cached) return report(false, `${cached.problem}: ничего не менял`)
    cached.front.cache(cached.change.route, 0)
    return report(true, `кэш ${cached.change.route} выключен на двери ${cached.change.app}.${cached.change.schema}: запросы снова идут в соту`)
  }
  const target = storageOf(plan)
  if ('problem' in target) return report(false, `${target.problem}: ничего не менял`)
  const outcome = await dropIndex(target.pool, target.change)
  if (!outcome.reverted) return report(false, outcome.reason)
  return report(true, `${outcome.reason}${remember(target.dir, dropIndexMigration(planId, target.change, Date.now())).replace('записан', 'удаление записано').replace('он уже был', 'удаление уже было')}`)
}

/**
 * After a quota moved: the connection budget is split by rpsApp, so the generated PgBouncer files are
 * written again (npm run hive -- infra-config), and PgBouncer rereads them only if they changed.
 */
const PGBOUNCER_INI = join(root, 'infra', 'pgbouncer', 'pgbouncer.ini')
const afterQuotaChange = () =>
  new Promise<void>((resolve) => {
    const before = readFileSync(PGBOUNCER_INI, 'utf8')
    const regenerate = spawn(process.execPath, [join(root, 'tools', 'hive.ts'), 'infra-config'], { cwd: root, stdio: 'ignore' })
    regenerate.on('exit', (code) => {
      if (code !== 0) {
        log(`after the quota change infra-config failed (${code}): run npm run hive -- infra-config`)
        return resolve()
      }
      if (readFileSync(PGBOUNCER_INI, 'utf8') === before) return resolve()
      const hup = spawn('docker', ['compose', '-f', join(root, 'infra', 'docker-compose.yml'), 'kill', '-s', 'HUP', 'pgbouncer'], { cwd: root, stdio: 'ignore' })
      hup.on('exit', (status) => {
        log(status === 0 ? 'the connection budget moved with the quota: PgBouncer reread its files' : 'the connection budget moved, but PgBouncer was not told: run npm run hive -- up')
        resolve()
      })
    })
  })

/** Budget rewrites run one after another, behind the quota: regenerating takes seconds and must not delay a trial's start. */
let budget = Promise.resolve()

/** A quota moved, by a plan or by a person's hand in the file: the entrance follows it at once (it rereads the file), the connection budget soon after. */
const followConfig = () => {
  if (applyRates()) budget = budget.then(afterQuotaChange)
}
watchFile(configPath, { interval: 2_000 }, followConfig).unref()
// the file may have changed while the orchestrator was down: the budget is rewritten once at start, PgBouncer told only if it moved
budget = budget.then(afterQuotaChange)

/** Sets a quota in hive.config.yaml (compare-and-set): the entrance follows it at once, the connection budget soon after. */
const setQuota = async (change: QuotaChange, from: number, to: number) => {
  const outcome = writeQuota(configPath, change, from, to)
  if (outcome.applied) followConfig()
  return outcome
}

/**
 * The canary of a quota plan is the new quota itself, tried on the whole app for the canary window:
 * a quota cannot be raised for a part of an app's requests without splitting its bucket. An approval
 * keeps it, a rejection or the plan expiring puts the old one back.
 */
const startQuotaTrial = async (plan: Plan, reportCanary: (started: boolean, reason: string, instance?: string) => Promise<void>) => {
  const change = quotaChangeOf(plan)
  if ('problem' in change) return reportCanary(false, `${change.problem}: квоту не трогал`)
  const outcome = await setQuota(change, change.from, change.to)
  if (!outcome.applied) return reportCanary(false, outcome.reason)
  const instance = `config:${change.path}`
  const expiry = setTimeout(() => {
    queue = queue.then(() => abortCanary(plan.id, 'outlived its plan')).catch(() => undefined)
  }, Math.max(0, Date.parse(plan.expiresAt) - Date.now()) + 5_000)
  canaries.set(plan.id, {
    instance,
    promote: async () => {
      // a person may have set the quota by hand while the plan waited: the trial's value is not claimed then
      const now = readQuota(configPath, change)
      return now === change.to
        ? { applied: true, reason: `${change.path} остаётся ${change.to}: проба прошла` }
        : { applied: false, reason: `${change.path} уже ${now ?? 'нет'}, а не ${change.to} пробы: файл меняли, ничего не трогал` }
    },
    abort: async () => {
      const back = await setQuota(change, change.to, change.from)
      return back.applied ? `вернул ${change.path} = ${change.from}` : `не вернул: ${back.reason}`
    },
    expiry,
  })
  await reportCanary(true, `пробно ${outcome.reason}`, instance)
}

const startCanary = async (planId: string, share: number) => {
  const reportCanary = async (started: boolean, reason: string, instance?: string) => {
    await publishEvent(nc, PlanCanaryStarted, PlanCanaryStarted.create({ planId, started, reason, ...(instance ? { instance } : {}) }, about(planId)))
    log(`canary of ${planId}: ${started ? `running on ${instance}` : 'not started'}, ${reason}`)
  }
  const running = canaries.get(planId)
  // The quorum asks again after a restart: the canary that runs is the answer.
  if (running) return reportCanary(true, 'канарейка уже идёт', running.instance ?? undefined)
  const plan = plans.get(planId)
  if (!plan) return reportCanary(false, 'план не найден: канарейку не запускал')
  if (applied.has(planId) || rejected.has(planId)) return
  if (liveRuleOf(plan) === 'index') return trial(plan)
  if (Date.parse(plan.expiresAt) <= Date.now()) return reportCanary(false, 'план истёк: канарейку не запускал')
  if (liveRuleOf(plan) === 'cache') return startCacheTrial(plan, reportCanary)
  if (plan.kind === 'thresholds') return startQuotaTrial(plan, reportCanary)
  const change = scalingOf(plan)
  if ('problem' in change) return reportCanary(false, `${change.problem}: канарейку не запускал`)
  const outcome = await change.pool.canary(change.from, change.to, share)
  if (!outcome.applied || !outcome.instance) return reportCanary(false, outcome.reason)
  // No verdict by the time the plan expires: nobody will decide any more, so it goes back.
  const expiry = setTimeout(() => {
    queue = queue.then(() => abortCanary(planId, 'outlived its plan')).catch(() => undefined)
  }, Math.max(0, Date.parse(plan.expiresAt) - Date.now()) + 5_000)
  canaries.set(planId, { instance: outcome.instance, promote: () => change.pool.promote(), abort: () => change.pool.abort(), expiry })
  await reportCanary(true, outcome.reason, outcome.instance)
}

const run = (what: string, work: () => Promise<unknown>) => {
  queue = queue.then(work).then(() => undefined, (error: Error) => log(`${what} failed: ${error.message}`))
}
const enqueue = (planId: string) => run(`applying ${planId}`, () => apply(planId))

const skipped = (subject: string, problem: string) => log(`skipped a message on ${subject}: ${problem}`)
const plansFeed = await follow(nc, SYS_STREAM, [PlanProposed.type, PlanApproved.type, PlanApplied.type, PlanCanary.type, PlanRejected.type, PlanRevert.type, PlanReverted.type], (event, subject) => {
  if (subject === PlanProposed.type) {
    if (checkProposed(event)) return
    const { plan } = (event as HiveEvent<{ plan: Plan }>).data
    plans.set(plan.id, plan)
    return
  }
  const { planId } = (event as HiveEvent<{ planId: string }>).data ?? {}
  if (typeof planId !== 'string') return
  if (subject === PlanApplied.type) {
    applied.add(planId)
    // a plan that did not hold left nothing behind to revert
    if (!(event as HiveEvent<{ rolledBack?: boolean }>).data.rolledBack) held.add(planId)
    return
  }
  if (subject === PlanReverted.type) {
    reverted.add(planId)
    askedReverts.delete(planId)
    return
  }
  if (subject === PlanRevert.type) {
    const problem = checkRevert(event)
    if (problem) return log(`skipped a revert request that breaks its contract: ${problem}`)
    if (!(event as HiveEvent<unknown>).source.startsWith(QUORUM_SOURCE)) return log(`skipped a revert request for ${planId} from ${(event as HiveEvent<unknown>).source}`)
    const { reason } = (event as HiveEvent<{ reason: string }>).data
    if (ready) run(`reverting ${planId}`, () => revert(planId, reason))
    else askedReverts.set(planId, reason)
    return
  }
  if (subject === PlanRejected.type) {
    rejected.add(planId)
    askedCanaries.delete(planId)
    if (ready) run(`aborting the canary of ${planId}`, () => abortCanary(planId, 'rejected'))
    return
  }
  if (subject === PlanCanary.type) {
    const problem = checkCanary(event)
    if (problem) return log(`skipped a canary request that breaks its contract: ${problem}`)
    if (!(event as HiveEvent<unknown>).source.startsWith(QUORUM_SOURCE)) return log(`skipped a canary request for ${planId} from ${(event as HiveEvent<unknown>).source}`)
    const { share } = (event as HiveEvent<{ share: number }>).data
    if (ready) run(`the canary of ${planId}`, () => startCanary(planId, share))
    else askedCanaries.set(planId, share)
    return
  }
  const problem = checkApproved(event)
  if (problem) return log(`skipped an approval that breaks its contract: ${problem}`)
  // NATS already lets only the quorum publish approvals; the source is checked as well.
  if (!(event as HiveEvent<unknown>).source.startsWith(QUORUM_SOURCE)) return log(`skipped an approval of ${planId} from ${(event as HiveEvent<unknown>).source}`)
  if (ready) enqueue(planId)
  else approved.push(planId)
}, skipped)

await plansFeed.caughtUp
ready = true
const unapplied = approved.filter((planId) => !applied.has(planId))
if (unapplied.length > 0) log(`${unapplied.length} approved plan(s) were never applied; applying the ones that have not expired`)
unapplied.forEach(enqueue)
// A canary asked for before a restart is gone with the old instances; the quorum asks again when it
// votes again, so only the plans still open matter here.
for (const [planId, share] of askedCanaries) {
  if (!applied.has(planId) && !rejected.has(planId) && !approved.includes(planId)) run(`the canary of ${planId}`, () => startCanary(planId, share))
}
// caches live in the doors' memory: every one applied and not undone is turned on again, in the order applied
for (const planId of held) {
  const plan = plans.get(planId)
  if (!plan || reverted.has(planId) || liveRuleOf(plan) !== 'cache') continue
  const target = cacheOf(plan)
  if ('problem' in target) continue
  target.front.cache(target.change.route, target.change.ttlSeconds)
  log(`cache of ${target.change.route} on ${target.change.app}.${target.change.schema} is on again (${target.change.ttlSeconds} s, plan ${planId})`)
}
// a revert asked for before a restart and never answered is carried out now
for (const [planId, reason] of askedReverts) run(`reverting ${planId}`, () => revert(planId, reason))
log('caught up; waiting for approved plans')

// The homeostasis ladder (1.14): on its cache step a project's doors (at the entrance) answer the GET routes its cells
// named in pressure.cache from a cache; they stop once the project has been calm for the cooldown.
const regulation = (() => {
  try {
    return (parseYaml(readFileSync(configPath, 'utf8')) as HiveConfig).regulation
  } catch {
    return undefined
  }
})()
const cacheStep = regulation?.homeostasis.enabled ? regulation.homeostasis.ladder.indexOf('cache') + 1 : 0
const pressure = createPressure({
  cacheStep,
  cooldownMs: regulation ? parseDuration(regulation.hysteresis.cooldown) : 120_000,
  routesOf: (app) =>
    cells
      .filter((cell) => cell.manifest.app === app && cell.manifest.pressure?.cache.length)
      .map((cell) => ({ front: doorsByCell.get(`${app}.${cell.name}`)!, name: cell.name, routes: cell.manifest.pressure!.cache })),
  log,
})
const ladderFeed = await follow(
  nc,
  SYS_STREAM,
  HomeostasisChanged.type,
  (event) => {
    if (checkHomeostasis(event)) return
    const { data, time } = event as HiveEvent<{ step: number; app?: string; apps?: Record<string, number> }>
    for (const app of appsWithCells) {
      // a queen from before per-project ladders gave one step for the whole hive
      const step = data.apps ? (data.apps[app] ?? 0) : data.step
      pressure.step(app, step, Date.parse(time), `ступень ${step}${data.app === app ? '' : ' (улья)'}`)
    }
  },
  skipped,
)
await ladderFeed.caughtUp
pressure.ready()
if (cacheStep === 0) log('homeostasis: the ladder has no cache step in hive.config.yaml; pressed cells are not cached')

const watchers =
  process.argv.includes('--watch-cells')
    ? cells.map((cell) => {
        let timer: NodeJS.Timeout | null = null
        const restart = () => {
          if (timer) clearTimeout(timer)
          timer = setTimeout(() => {
            log(`${cell.name}: code changed, rolling the new build through`)
            void pools.get(cell.manifest.id)?.restart()
          }, 500)
        }
        return [watchCode(join(cell.dir, 'src'), restart), watchCode(join(root, 'packages', 'cell-kit', 'src'), restart)]
      })
    : []
if (watchers.length > 0) log('watching cell code: a change rolls a new build through')

let stopping = false
const stop = async () => {
  if (stopping) return
  stopping = true
  log('stopping: draining every instance')
  watchers.flat().forEach((watcher) => watcher.close())
  plansFeed.stop()
  ladderFeed.stop()
  entrancePollen.unsubscribe()
  clearInterval(routingTimer)
  pressure.stop()
  await Promise.all([...pools.values()].map((pool) => pool.stop()))
  await Promise.all([...storagePools.values()].map((pool) => pool.end()))
  await nc.drain()
  log('stopped')
  process.exit(0)
}
process.on('SIGINT', () => void stop())
process.on('SIGTERM', () => void stop())
