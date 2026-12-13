/**
 * A load run on the orders cell with everything recorded, for measurements that can be compared:
 *
 *   node tools/loadtest/run.ts [--steps 50,100,200,400,700] [--step-s 120] [--warmup-s 20] [--after-s 180]
 *                              [--workers 4] [--seed 42] [--mix 75,15,10] [--hive-log path] [--out dir] [--force]
 *                              [--customers 200] [--attack 100 --attack-step 1 --attack-key thief] [--port 8080]
 *
 * Every user request carries its customer's key (x-hive-key, one of --customers, spread evenly), as a
 * frontend would: the doors count pollen by it (ADR-0010). --attack adds an attacker thread that, from
 * step --attack-step (0-based), walks random order ids that are not there under the key `thief`; its
 * requests are recorded apart, so the users' numbers stay theirs. Everything goes through the entrance's
 * direct path (127.0.0.1:8080/v1/cells/letok/orders): since the single quota it is the only way into a cell
 * (reports from before it also have runs on the orchestrator's front, `target: front`).
 *
 * Before: waits (up to 10 min) for a calm hive (ladder 0, no plan voting, one instance per letok cell),
 * so two runs start from the same state; --force starts anyway and notes it.
 * During: W generator threads send the steps back to back on one schedule (request i of a step due at
 * start + i/rps), the mix and values from the seed. Every request is kept with when it was due, sent and
 * done, so the wait a user would see is done − due even when the generator fell behind. Beside it the
 * recorders (recorders.ts) write the hive's events, processor time by process, Postgres and PgBouncer,
 * and the hive's log into one journal with the same clock.
 * After: the load stops at the first step that fails (errors over 5%, p95 over 2 s, or the generator
 * itself late), the recording goes on --after-s to see the hive come back, and report.ts writes report.md.
 *
 * Out (default .runs/loadtest-<time>): requests.csv, journal.jsonl, run.json, report.md.
 */
import { manifest as orders } from '@hive/cell-orders/manifest'
import { manifest as receipts } from '@hive/cell-receipts/manifest'
import { cellName } from '@hive/contracts'
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { cpus, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import pg from 'pg'
import WebSocket from 'ws'
import { journalTo, recordBus, recordCpu, recordDb, recordDocker, recordLog, topProcesses } from './recorders.ts'
import { writeReport } from './report.ts'
import { CSV_HEADER, outcomeOf, seeded, spread, toCsv, type RequestRecord, type UserRoute } from './stats.ts'
import type { StepOrder, WorkerMessage, WorkerOrder, WorkerSetup } from './worker.ts'

const root = join(import.meta.dirname, '..', '..')
const args = process.argv.slice(2)
const option = (name: string, fallback: string) => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && args[at + 1] ? args[at + 1]! : fallback
}
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
if (option('target', 'entrance') !== 'entrance') {
  console.error('--target front is gone: since the single quota a cell is reached only through the entrance')
  process.exit(1)
}
const target = 'entrance' as const
const config = {
  steps: option('steps', '50,100,200,400,700,1000').split(',').map(Number),
  stepS: Number(option('step-s', '120')),
  warmupS: Number(option('warmup-s', '20')),
  afterS: Number(option('after-s', '180')),
  workers: Number(option('workers', '4')),
  seed: Number(option('seed', '42')),
  mix: option('mix', '75,15,10').split(',').map(Number),
  host: '127.0.0.1',
  target,
  port: Number(option('port', '8080')),
  prefix: '/v1/cells/letok/orders',
  customers: Number(option('customers', '200')),
  attack: Number(option('attack', '0')),
  attackStep: Number(option('attack-step', '1')),
  /** A rule from an earlier run holds fifteen minutes: a run soon after takes another key. */
  attackKey: option('attack-key', 'thief'),
  sloMs: orders.slo.p95Ms,
  timeoutMs: 10_000,
  inflightLimit: 1_500,
  hiveLog: option('hive-log', ''),
  out: resolve(option('out', join(root, '.runs', `loadtest-${stamp}`))),
  force: args.includes('--force'),
}
const mixTotal = config.mix.reduce((sum, value) => sum + value, 0)
const mix: Record<UserRoute, number> = { byId: config.mix[0]! / mixTotal, byPromo: config.mix[1]! / mixTotal, create: config.mix[2]! / mixTotal }
if (config.steps.some((rps) => !(rps > 0)) || !(config.stepS > config.warmupS) || config.mix.length !== 3) {
  console.error('usage: node tools/loadtest/run.ts [--steps 50,100,200] [--step-s 120] [--warmup-s 20] [--mix 75,15,10] ...')
  process.exit(2)
}

const now = () => performance.timeOrigin + performance.now()
const clock = () => new Date().toISOString().slice(11, 23)
const say = (text: string) => console.log(`${clock()} ${text}`)
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

// --- the hive as the console sees it: cells by name, the ladder, the plan in the quorum
type StreamCell = { id: string; name?: string; app?: string; status?: string }
type StreamPlan = { id: string; title?: string; status?: string; checks?: { key: string; state: string }[] }
type HiveView = { cells: StreamCell[]; ladder: number | null; plan: StreamPlan | null }
const viewHive = () =>
  new Promise<HiveView>((done, fail) => {
    const ws = new WebSocket('ws://127.0.0.1:8787/hive.stream', { origin: 'http://localhost:5188' })
    const cells = new Map<string, StreamCell>()
    let hive: { ladder?: number; plan?: StreamPlan | null } = {}
    ws.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type: string; cells?: StreamCell[]; hive?: typeof hive; state?: typeof hive; ids?: string[] }
      if (message.type === 'snapshot') {
        for (const cell of message.cells ?? []) cells.set(cell.id, cell)
        hive = { ...hive, ...message.hive }
      } else if (message.type === 'update') for (const cell of message.cells ?? []) cells.set(cell.id, { ...cells.get(cell.id), ...cell })
      else if (message.type === 'remove') for (const id of message.ids ?? []) cells.delete(id)
      else if (message.type === 'hive') hive = { ...hive, ...message.state }
    })
    ws.on('error', fail)
    ws.on('open', () =>
      setTimeout(() => {
        ws.close()
        done({ cells: [...cells.values()].filter((cell) => cell.app === 'letok'), ladder: hive.ladder ?? null, plan: hive.plan ?? null })
      }, 2_500),
    )
  })
const instancesOf = (view: HiveView) => {
  const counts: Record<string, number> = {}
  // the console names an instance orders-06287a: the cell is the part before the instance
  for (const cell of view.cells) {
    if (cell.status === 'gone') continue
    const name = (cell.name ?? cell.id).replace(/-[0-9a-f]{6}$/, '')
    counts[name] = (counts[name] ?? 0) + 1
  }
  return counts
}
const unrest = (view: HiveView) => {
  const reasons: string[] = []
  if (view.ladder !== null && view.ladder > 0) reasons.push(`ступень лестницы ${view.ladder}`)
  const plan = view.plan
  if (plan?.status === 'voting' && !plan.checks?.some((check) => check.key === 'human' && check.state === 'running')) reasons.push(`кворум голосует: ${plan.title ?? plan.id}`)
  for (const [name, n] of Object.entries(instancesOf(view))) if (n > 1) reasons.push(`${name}: ${n} экземпляра`)
  return reasons
}

const request = (method: string, path: string, body?: unknown) =>
  new Promise<{ status: number; body: string }>((done) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request(
      {
        host: config.host,
        port: config.port,
        method,
        path: `${config.prefix}${path}`,
        timeout: config.timeoutMs,
        headers: { 'x-hive-key': 'loadtest-warmup', ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() }))
      },
    )
    req.on('timeout', () => req.destroy())
    req.on('error', () => done({ status: 0, body: '' }))
    if (payload) req.write(payload)
    req.end()
  })

const DB = { host: '127.0.0.1', port: 5532, bouncerPort: 6432, user: 'hive', password: 'hive-dev', database: 'letok' }
const tableState = async () => {
  const client = new pg.Client({ host: DB.host, port: DB.port, user: DB.user, password: DB.password, database: DB.database })
  await client.connect()
  try {
    const { rows } = await client.query<{ rows: string; size: string }>(`SELECT count(*) AS rows, pg_total_relation_size('orders.orders') AS size FROM orders.orders`)
    return { ordersRows: Number(rows[0]!.rows), ordersBytes: Number(rows[0]!.size) }
  } finally {
    await client.end()
  }
}

// --- before: a calm hive
mkdirSync(config.out, { recursive: true })
say(`запись в ${config.out}`)
let view = await viewHive()
const calmUntil = Date.now() + 10 * 60_000
while (unrest(view).length && !config.force && Date.now() < calmUntil) {
  say(`жду спокойного улья: ${unrest(view).join('; ')}`)
  await sleep(15_000)
  view = await viewHive()
}
const notCalm = unrest(view)
if (notCalm.length && !config.force) {
  say(`улей так и не успокоился за 10 мин (${notCalm.join('; ')}): перезапустите hive dev или запустите с --force`)
  process.exit(1)
}

const journalStream = createWriteStream(join(config.out, 'journal.jsonl'))
const write = journalTo(journalStream)
const heapRoles: Record<string, string> = {}
for (const manifest of [orders, receipts]) {
  const match = /^(\d+)(Mi|Gi)$/.exec(manifest.resources.memory)
  const mb = match ? Number(match[1]) * (match[2] === 'Gi' ? 1024 : 1) : 0
  heapRoles[String(Math.max(64, Math.floor(mb * 0.75)))] = cellName(manifest)!
}
// what else takes the processor before the load: the background the measurements share the machine with
const backgroundBefore = await topProcesses(heapRoles)
say(`фон машины до нагрузки: ${Math.round(backgroundBefore.machine * 100)}%; больше всех: ${backgroundBefore.top.slice(0, 5).map((p) => `${p.name} ${p.cores.toFixed(2)}`).join(', ')}`)
if (backgroundBefore.machine > 0.25) say('ВНИМАНИЕ: машина занята ещё до нагрузки, замеры будут ниже возможных. Закройте лишнее (консоль с 3D, окна Docker Desktop, браузеры) для точного прогона')
const stops = [await recordBus(write, process.env.NATS_URL ?? '127.0.0.1:4222'), await recordCpu(write, heapRoles), await recordDb(write, DB), recordDocker(write)]
if (config.hiveLog) stops.push(recordLog(write, config.hiveLog))

// ids to read by: orders made now, the same customers for the same seed
const random = seeded(config.seed)
const ids: string[] = []
say('прогрев: 300 заказов, чтобы было что читать по номеру')
for (let i = 0; i < 300; i++) {
  const answer = await request('POST', '/orders', {
    customerId: `customer-${1 + Math.floor(random() * 1000)}`,
    currency: 'RUB',
    items: [{ sku: 'honey-1', quantity: 1, priceMinor: 45_000 }],
    details: { promo: `PROMO-${1 + Math.floor(random() * 400)}`, channel: 'web' },
  })
  if (answer.status === 201) ids.push((JSON.parse(answer.body) as { orderId: string }).orderId)
}
if (ids.length < 100) {
  say(`прогрев не удался: создано ${ids.length} заказов из 300`)
  process.exit(1)
}
say('прогрев закончен, 15 с тишины')
await sleep(15_000)

const startView = await viewHive()
const run = {
  config: { ...config, mix },
  machine: { cores: cpus().length, model: cpus()[0]?.model ?? '', memoryGb: Math.round(totalmem() / 2 ** 30), node: process.version, platform: process.platform },
  background: { before: backgroundBefore, after: null as Awaited<ReturnType<typeof topProcesses>> | null },
  start: { at: now(), calm: unrest(startView).length === 0, unrest: unrest(startView), instances: instancesOf(startView), ladder: startView.ladder, ...(await tableState()) },
  steps: [] as { step: number; rps: number; startAt: number; endAt: number; aborted?: boolean; verdict?: string }[],
  end: {} as Record<string, unknown>,
}
write({ src: 'run', kind: 'start', instances: run.start.instances, ladder: run.start.ladder, ordersRows: run.start.ordersRows })

// --- during: the steps, back to back
const csv = createWriteStream(join(config.out, 'requests.csv'))
csv.write(`${CSV_HEADER}\n`)
const byStep = new Map<number, RequestRecord[]>()
// what finished in each second, written 3 s late: answers come back in batches and not in order
const seconds = new Map<number, RequestRecord[]>()
const loopDelays = new Map<number, { delayP99Ms: number; delayMaxMs: number; inflight: number }>()
const flushSeconds = (all = false) => {
  const before = Math.floor(now() / 1000) - 3
  for (const at of [...seconds.keys()].sort((a, b) => a - b)) {
    if (!all && at >= before) break
    const done = seconds.get(at)!
    seconds.delete(at)
    const ok = done.filter((r) => outcomeOf(r) === 'ok').map((r) => r.done - r.due)
    const count = (outcome: string) => done.filter((r) => outcomeOf(r) === outcome).length
    const loops = [...loopDelays.values()]
    const wait = spread(ok)
    write({
      src: 'gen',
      second: at,
      done: done.length,
      ok: ok.length,
      shed: count('shed'),
      refused: count('refused'),
      errors: count('error'),
      skipped: count('skipped'),
      p50: wait.p50,
      p95: wait.p95,
      p99: wait.p99,
      late99: spread(done.map((r) => r.sent - r.due)).p99,
      inflight: loops.reduce((sum, entry) => sum + entry.inflight, 0),
      loopMaxMs: Math.max(0, ...loops.map((entry) => entry.delayMaxMs)),
    })
  }
}
const secondsTimer = setInterval(() => flushSeconds(), 1_000)
const workers: Worker[] = []
const drained = new Map<number, number>()
// the users' threads, and the attacker's after them if there is one
for (let index = 0; index < config.workers + (config.attack > 0 ? 1 : 0); index++) {
  const attacker = index === config.workers
  const setup: WorkerSetup = {
    index,
    workers: config.workers,
    host: config.host,
    port: config.port,
    prefix: config.prefix,
    ids,
    seed: config.seed,
    mix,
    customers: config.customers,
    timeoutMs: config.timeoutMs,
    inflightLimit: Math.ceil(config.inflightLimit / config.workers),
    ...(attacker ? { attack: { rps: config.attack, fromStep: config.attackStep, key: config.attackKey } } : {}),
  }
  const worker = new Worker(new URL('./worker.ts', import.meta.url), { workerData: setup })
  worker.on('message', (message: WorkerMessage) => {
    if (message.kind === 'records') {
      for (const record of message.records) {
        csv.write(`${toCsv(record)}\n`)
        // the attacker's requests go to the file, not into what users got
        if (record.route === 'attack') continue
        const list = byStep.get(record.step) ?? []
        list.push(record)
        byStep.set(record.step, list)
        const at = Math.floor(record.done / 1000)
        const list2 = seconds.get(at) ?? []
        list2.push(record)
        seconds.set(at, list2)
      }
    } else if (message.kind === 'loop') loopDelays.set(message.index, message)
    else if (message.kind === 'drained') drained.set(message.index, message.unanswered)
  })
  workers.push(worker)
}
const order = (message: WorkerOrder) => workers.forEach((worker) => worker.postMessage(message))

/** A step's verdict from what came back by now: the steady part (after warm-up) of what was due. */
const judge = (step: number, startAt: number, endAt: number, rps: number) => {
  const steady = (byStep.get(step) ?? []).filter((r) => r.due >= startAt + config.warmupS * 1000)
  const expected = Math.floor((rps * (endAt - startAt - config.warmupS * 1000)) / 1000)
  // what is still on the way has waited at least until now: it counts as slow
  const missing = Math.max(0, expected - steady.length)
  const waits = steady.filter((r) => outcomeOf(r) === 'ok').map((r) => r.done - r.due)
  const slowFloor = now() - endAt
  for (let k = 0; k < missing; k++) waits.push(slowFloor)
  const errors = steady.filter((r) => outcomeOf(r) === 'error').length
  const skipped = steady.filter((r) => outcomeOf(r) === 'skipped').length
  const late = spread(steady.map((r) => r.sent - r.due)).p99 ?? 0
  const p95 = spread(waits).p95 ?? 0
  const reasons: string[] = []
  if (steady.length && errors / steady.length > 0.05) reasons.push(`ошибок ${((100 * errors) / steady.length).toFixed(1)}%`)
  if (p95 > 2_000) reasons.push(`p95 ожидания ${Math.round(p95)} мс`)
  if (skipped > expected * 0.01) reasons.push(`генератор не отправил ${skipped} запросов: упёрся в свой предел`)
  if (late > 50) reasons.push(`генератор опаздывал с отправкой (p99 ${Math.round(late)} мс): замер ступени недостоверен`)
  return reasons
}

let startAt = now() + 1_000
for (const [step, rps] of config.steps.entries()) {
  const endAt = startAt + config.stepS * 1000
  // the first step is ordered here, every next one by the step before it, before that one ends
  if (step === 0) order({ kind: 'step', step, rps, startAt, durationMs: config.stepS * 1000 } satisfies StepOrder)
  run.steps.push({ step, rps, startAt, endAt })
  await sleep(Math.max(0, startAt - now()))
  write({ src: 'run', kind: 'step', step, rps })
  say(`ступень ${step + 1}: ${rps} запросов/с на ${config.stepS} с`)
  await sleep(Math.max(0, endAt - now() - 1_000))
  // the next step is ordered before this one ends, so there is no gap between them
  const next = config.steps[step + 1]
  if (next !== undefined) order({ kind: 'step', step: step + 1, rps: next, startAt: endAt, durationMs: config.stepS * 1000 })
  await sleep(Math.max(0, endAt - now() + 2_000))
  const reasons = judge(step, startAt, endAt, rps)
  run.steps.at(-1)!.verdict = reasons.length ? `отказ: ${reasons.join('; ')}` : 'держит'
  write({ src: 'run', kind: 'verdict', step, rps, held: !reasons.length, reasons })
  say(`ступень ${step + 1} (${rps}/с): ${run.steps.at(-1)!.verdict}`)
  if (reasons.length) {
    if (next !== undefined) {
      order({ kind: 'abort' })
      run.steps.push({ step: step + 1, rps: next, startAt: endAt, endAt: now(), aborted: true })
      write({ src: 'run', kind: 'abort', step: step + 1 })
    }
    break
  }
  startAt = endAt
}
order({ kind: 'drain' })
while (drained.size < workers.length) await sleep(200)
clearInterval(secondsTimer)
flushSeconds(true)
const unanswered = [...drained.values()].reduce((sum, n) => sum + n, 0)
write({ src: 'run', kind: 'load-stopped', unanswered })
say(`нагрузка снята; без ответа осталось ${unanswered}. Пишу, как улей возвращается, ещё ${config.afterS} с`)
await Promise.all(workers.map((worker) => worker.terminate()))
await new Promise((done) => csv.end(done))

await sleep(config.afterS * 1000)
const endView = await viewHive()
run.end = { at: now(), instances: instancesOf(endView), ladder: endView.ladder, unanswered, ...(await tableState()) }
write({ src: 'run', kind: 'end', instances: run.end.instances, ladder: run.end.ladder })
for (const stop of stops) await stop()
run.background.after = await topProcesses(heapRoles)
await new Promise((done) => journalStream.end(done))
writeFileSync(join(config.out, 'run.json'), JSON.stringify(run, null, 2))
const report = await writeReport(config.out)
say(`готово: ${report}`)
process.exit(0)
