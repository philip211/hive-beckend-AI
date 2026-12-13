/**
 * report.md of a load run, from its run.json, requests.csv and journal.jsonl:
 *
 *   node tools/loadtest/report.ts <run dir>
 *
 * - steps: the steady part of each step (after its warm-up), what was asked, sent and answered, the wait
 *   a user saw (done − due), by route, and what the machine, the database and the hive were doing;
 * - reaction: from the first refusal to the instance that took load, each delay in seconds;
 * - timeline: every event of the hive, the hive's log and the run on one clock, with the load every 10 s.
 * Numbers only: what they mean is for the reader.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { LOG_LINE } from './recorders.ts'
import { fromCsv, outcomeOf, ROUTES, spread, type Spread, type UserRoute } from './stats.ts'

type JournalLine = { t: number; src: string; [key: string]: unknown }
/** A CloudEvent of the hive: subject is plan:<id> for a plan's events. */
type BusEvent = { type?: string; time?: string; subject?: string; data?: Record<string, unknown> }
type CpuLine = JournalLine & { machine: number; cores: number; roles: Record<string, { cores: number; mb: number; n: number }> }
type DbLine = JournalLine & { sessions?: { user: string; state: string; wait: string; n: number; oldestMs: number }[]; pools?: { user: string; clActive: number; clWaiting: number; svActive: number; maxwaitMs: number }[] }
type DockerLine = JournalLine & { containers: Record<string, { cores: number; mb: number }> }
type Background = { machine: number; top: { name: string; pid: number; cores: number }[] }
type GenLine = JournalLine & { second: number; done: number; ok: number; shed: number; errors: number; skipped: number; p95: number | null; inflight: number; loopMaxMs: number }
type RunFile = {
  config: {
    steps: number[]
    stepS: number
    warmupS: number
    afterS: number
    workers: number
    seed: number
    mix: Record<UserRoute, number>
    sloMs: number
    port: number
    target?: 'front' | 'entrance'
    customers?: number
    attack?: number
    attackStep?: number
    attackKey?: string
  }
  machine: { cores: number; model: string; memoryGb: number; node: string; platform: string }
  background?: { before: Background; after: Background | null }
  start: { at: number; calm: boolean; unrest: string[]; instances: Record<string, number>; ladder: number | null; ordersRows: number; ordersBytes: number }
  steps: { step: number; rps: number; startAt: number; endAt: number; aborted?: boolean; verdict?: string }[]
  end: { at?: number; instances?: Record<string, number>; ladder?: number | null; unanswered?: number; ordersRows?: number }
}

const ms = (value: number | null | undefined) => (value === null || value === undefined ? '—' : value >= 100 ? String(Math.round(value)) : value.toFixed(1))
const pct = (part: number, whole: number) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : '—')
const num = (value: number, digits = 0) => value.toFixed(digits)
const avg = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0)
const max = (values: number[]) => (values.length ? Math.max(...values) : 0)
const triple = (s: Spread) => `${ms(s.p50)} / ${ms(s.p95)} / ${ms(s.p99)}`

export const writeReport = async (dir: string) => {
  const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as RunFile
  const journal = readFileSync(join(dir, 'journal.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as JournalLine)
  const all = readFileSync(join(dir, 'requests.csv'), 'utf8').split('\n').slice(1).filter(Boolean).map(fromCsv)
  // the users' requests; the attacker's (--attack) are judged apart, in their own section
  const records = all.filter((r) => r.route !== 'attack')
  const attack = all.filter((r) => r.route === 'attack')
  const zero = run.steps[0]?.startAt ?? run.start.at
  const rel = (t: number) => {
    const s = (t - zero) / 1000
    const sign = s < 0 ? '−' : '+'
    const abs = Math.abs(s)
    return `T${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${(abs % 60).toFixed(1).padStart(4, '0')}`
  }
  const wall = (t: number) => new Date(t).toLocaleTimeString('ru-RU', { hour12: false })
  const cpu = journal.filter((line): line is CpuLine => line.src === 'cpu')
  const db = journal.filter((line): line is DbLine => line.src === 'db' && !line.error)
  const gen = journal.filter((line): line is GenLine => line.src === 'gen')
  const docker = journal.filter((line): line is DockerLine => line.src === 'docker')
  const container = (lines: DockerLine[], name: string) => lines.map((entry) => entry.containers[name]?.cores ?? 0)
  const bus = journal.filter((line) => line.src === 'bus') as (JournalLine & { subject: string; event: BusEvent })[]
  // lines the recorder could not split (a run before it knew `hive dev --no-watch`) are split here
  const logs = (journal.filter((line) => line.src === 'log') as (JournalLine & { service: string; line: string })[]).map((entry) => {
    const match = entry.service ? null : LOG_LINE.exec(entry.line)
    return match ? { ...entry, service: match[1]!, line: match[2]! } : entry
  })
  const within = <T extends { t: number }>(lines: T[], from: number, to: number) => lines.filter((line) => line.t >= from && line.t < to)
  const vitals = bus.filter((line) => line.subject.startsWith('hive.sys.cell.vitals.'))
  const cellOf = (subject: string) => subject.split('.')[5] ?? '?'
  const admission = logs
    .map((line) => ({ t: line.t, match: /^(?:cells: [\w-]+\.)?([\w-]+): (\d+) request\(s\) answered 503 in \d+ s[^:]*: (\d+) at once/.exec(line.line) }))
    .filter((entry) => entry.match)
    .map((entry) => ({ t: entry.t, cell: entry.match![1]!, shed: Number(entry.match![2]), limit: Number(entry.match![3]) }))

  const out: string[] = []
  const line = (text = '') => out.push(text)
  const c = run.config
  line(`# Нагрузочный прогон соты orders — ${new Date(run.start.at).toLocaleString('ru-RU')}`)
  line()
  line(`Ступени ${c.steps.join(' → ')} запросов/с по ${c.stepS} с, встык; в итог ступени идут её последние ${c.stepS - c.warmupS} с (первые ${c.warmupS} с — переход). Смесь: чтение по номеру ${num(c.mix.byId * 100)}%, по промокоду ${num(c.mix.byPromo * 100)}%, создание ${num(c.mix.create * 100)}%. ${c.workers} потока генератора, зерно ${c.seed}. SLO соты: p95 ≤ ${c.sloMs} мс.`)
  line()
  line(`Цель: ${c.target === 'entrance' ? 'прямой путь через вход (127.0.0.1:8080/v1/cells/letok/orders)' : `фронт соты в оркестраторе (127.0.0.1:${c.port})`}. Ключей покупателей: ${c.customers ?? 'не было (до пыльцы)'}${c.attack ? `; атакующий: ${c.attack} запросов/с со ступени ${(c.attackStep ?? 1) + 1}, ключ ${c.attackKey ?? 'thief'}, перебор несуществующих номеров` : ''}.`)
  line()
  line(`Машина: ${run.machine.cores} логических ядер (${run.machine.model.trim()}), ${run.machine.memoryGb} ГБ, Node ${run.machine.node}. Генератор работает на той же машине: его опоздание с отправкой измерено и показано.`)
  line()
  const background = (b: Background | null | undefined) => (b ? `${Math.round(b.machine * 100)}% машины; больше всех: ${b.top.slice(0, 6).map((p) => `${p.name} ${p.cores.toFixed(2)} ядра`).join(', ')}` : '—')
  line(`**Фон машины до нагрузки:** ${background(run.background?.before)}${(run.background?.before.machine ?? 0) > 0.25 ? ' — **машина была занята ещё до нагрузки: потолок ниже, чем на свободной**' : ''}.`)
  line(`**Фон после:** ${background(run.background?.after)}.`)
  line()
  line(`**Начало:** ${run.start.calm ? 'улей спокоен' : `улей НЕ был спокоен (${run.start.unrest.join('; ')})`}; экземпляры ${Object.entries(run.start.instances).map(([name, n]) => `${name} ${n}`).join(', ')}; лестница ${run.start.ladder ?? '?'}; в orders ${run.start.ordersRows.toLocaleString('ru-RU')} строк (${(run.start.ordersBytes / 2 ** 20).toFixed(0)} МБ).`)
  line(`**Конец** (через ${c.afterS} с после нагрузки): экземпляры ${Object.entries(run.end.instances ?? {}).map(([name, n]) => `${name} ${n}`).join(', ')}; лестница ${run.end.ladder ?? '?'}; без ответа осталось ${run.end.unanswered ?? 0}.`)
  line()

  // --- steps
  type StepFacts = ReturnType<typeof factsOf>
  const factsOf = (step: RunFile['steps'][number]) => {
    const from = step.startAt + c.warmupS * 1000
    const to = step.endAt
    const seconds = Math.max(1, (to - from) / 1000)
    const steady = records.filter((r) => r.step === step.step && r.due >= from && r.due < to)
    const of = (outcome: string) => steady.filter((r) => outcomeOf(r) === outcome)
    const ok = of('ok')
    const sent = steady.filter((r) => outcomeOf(r) !== 'skipped')
    const cpuIn = within(cpu, from, to)
    const role = (name: string) => cpuIn.map((entry) => Object.entries(entry.roles).filter(([key]) => key === name || key.startsWith(`${name}:`)).reduce((sum, [, value]) => sum + value.cores, 0))
    const dbIn = within(db, from, to)
    const instances = new Map<string, Set<string>>()
    for (const v of within(vitals, step.startAt, to)) {
      const set = instances.get(cellOf(v.subject)) ?? new Set<string>()
      set.add(String(v.event.data?.instance ?? '?'))
      instances.set(cellOf(v.subject), set)
    }
    const limits = within(admission, from, to).filter((entry) => entry.cell === 'orders').map((entry) => entry.limit)
    return {
      step,
      seconds,
      asked: steady.length / seconds,
      sent: sent.length / seconds,
      okRate: ok.length / seconds,
      ok: ok.length,
      shed: of('shed').length,
      errors: of('error').length,
      refused: of('refused').length,
      skipped: of('skipped').length,
      total: steady.length,
      wait: spread(ok.map((r) => r.done - r.due)),
      service: spread(ok.map((r) => r.done - r.sent)),
      shedWait: spread(of('shed').map((r) => r.done - r.due)),
      late: spread(steady.map((r) => r.sent - r.due)),
      loopMax: max(within(gen, from, to).map((entry) => entry.loopMaxMs)),
      route: Object.fromEntries(ROUTES.map((route) => [route, spread(ok.filter((r) => r.route === route).map((r) => r.done - r.due))])) as Record<UserRoute, Spread>,
      /** Users turned away by a targeted rule: 403, or 429 marked by a rule; should be none. */
      ruled: steady.filter((r) => r.status === 403).length,
      cacheHits: ok.filter((r) => r.route === 'byId' && r.cache === 'hit').length,
      byIdOk: ok.filter((r) => r.route === 'byId').length,
      cpu: {
        machine: cpuIn.map((entry) => entry.machine),
        orchestrator: role('orchestrator'),
        entrance: role('entrance'),
        orders: role('cell:orders'),
        receipts: role('cell:receipts'),
        services: role('services'),
        postgres: container(within(docker, from, to), 'postgres'),
        pgbouncer: container(within(docker, from, to), 'pgbouncer'),
        nats: container(within(docker, from, to), 'nats'),
        generator: role('generator'),
      },
      waiting: dbIn.map((entry) => (entry.pools ?? []).reduce((sum, pool) => sum + pool.clWaiting, 0)),
      maxwait: dbIn.map((entry) => max((entry.pools ?? []).map((pool) => pool.maxwaitMs))),
      idleInTx: dbIn.map((entry) => (entry.sessions ?? []).filter((s) => s.state === 'idle in transaction').reduce((sum, s) => sum + s.n, 0)),
      active: dbIn.map((entry) => (entry.sessions ?? []).filter((s) => s.state === 'active').reduce((sum, s) => sum + s.n, 0)),
      instances,
      limits,
    }
  }
  const facts: StepFacts[] = run.steps.map(factsOf)
  const label = (f: StepFacts) => `${f.step.rps}/с${f.step.aborted ? ' (прервана)' : ''}`
  line('## Ступени: что получил пользователь')
  line()
  line('Ожидание — от момента, когда запрос должен был уйти по расписанию, до полного ответа: столько ждал бы человек, даже если генератор сам опоздал. Обслуживание — от фактической отправки.')
  line()
  line('| Ступень | Задано/с | Ушло/с | Успешно/с | 503 (отказ фронта) | Ошибки | Ожидание p50 / p95 / p99, мс | Макс, мс | Обслуживание p95 | 503 приходил за p95 | Итог |')
  line('|---|---|---|---|---|---|---|---|---|---|---|')
  for (const f of facts) {
    line(`| ${label(f)} | ${num(f.asked)} | ${num(f.sent)} | ${num(f.okRate)} | ${f.shed} (${pct(f.shed, f.total)}) | ${f.errors + f.refused}${f.skipped ? ` + ${f.skipped} не ушло` : ''} | ${triple(f.wait)} | ${ms(f.wait.max)} | ${ms(f.service.p95)} | ${ms(f.shedWait.p95)} | ${f.step.verdict ?? ''} |`)
  }
  line()
  line('### По маршрутам (успешные, ожидание p50 / p95 / p99, мс)')
  line()
  line('| Ступень | По номеру | Из кэша фронта | По промокоду | Создание |')
  line('|---|---|---|---|---|')
  for (const f of facts) line(`| ${label(f)} | ${triple(f.route.byId)} | ${pct(f.cacheHits, f.byIdOk)} | ${triple(f.route.byPromo)} | ${triple(f.route.create)} |`)
  line()
  line('## Ступени: где было узкое место')
  line()
  line('Процессор — в ядрах, среднее / максимум за секунду. 1.0 ядра у одного процесса Node — потолок его JavaScript (он однопоточный). Postgres, PgBouncer и NATS — из docker stats, раз в ~4 с.')
  line()
  line('| Ступень | Машина, % | Оркестратор (фронты) | Вход | Соты orders | Соты receipts | Матка+кворум+сборщик+хранитель+стража | Postgres | PgBouncer | NATS | Генератор | Генератор опаздывал p99, мс | Пауза цикла генератора макс, мс |')
  line('|---|---|---|---|---|---|---|---|---|---|---|---|---|')
  const pair = (values: number[]) => `${avg(values).toFixed(2)} / ${max(values).toFixed(2)}`
  for (const f of facts) {
    line(`| ${label(f)} | ${num(avg(f.cpu.machine) * 100)} / ${num(max(f.cpu.machine) * 100)} | ${pair(f.cpu.orchestrator)} | ${pair(f.cpu.entrance)} | ${pair(f.cpu.orders)} | ${pair(f.cpu.receipts)} | ${pair(f.cpu.services)} | ${pair(f.cpu.postgres)} | ${pair(f.cpu.pgbouncer)} | ${pair(f.cpu.nats)} | ${pair(f.cpu.generator)} | ${ms(f.late.p99)} | ${ms(f.loopMax)} |`)
  }
  line()
  line('| Ступень | Экземпляры за ступень | Предел фронта orders (запросов одновременно) | Очередь к пулу PgBouncer, макс | Дольше всех ждал соединения, мс | Сессий Postgres активно, макс | Сессий «в транзакции, но простаивает», макс |')
  line('|---|---|---|---|---|---|---|')
  for (const f of facts) {
    const inst = [...f.instances].map(([cell, set]) => `${cell} ${set.size}`).join(', ')
    const limits = f.limits.length ? `${Math.min(...f.limits)}…${Math.max(...f.limits)}` : '—'
    line(`| ${label(f)} | ${inst || '—'} | ${limits} | ${max(f.waiting)} | ${max(f.maxwait)} | ${max(f.active)} | ${max(f.idleInTx)} |`)
  }
  line()

  // --- reaction
  const describe = (subject: string, event: BusEvent) => {
    const data = event.data ?? {}
    const kind = subject.replace(/^hive\.sys\./, '')
    const text = (key: string) => (typeof data[key] === 'string' || typeof data[key] === 'number' || typeof data[key] === 'boolean' ? data[key] : undefined)
    if (kind.startsWith('homeostasis')) {
      const apps = Object.entries((data.apps ?? {}) as Record<string, number>).map(([app, step]) => `${app} ${step}`).join(', ')
      return `лестница → улей ${text('step') ?? '?'}${apps ? `, ${apps}` : ''}: ${text('reason') ?? ''}`
    }
    const plan = event.subject?.startsWith('plan:') ? ` [${event.subject.slice(5, 13)}]` : ''
    if (kind === 'plan.approved') return `кворум одобрил${plan}`
    if (kind === 'plan.rejected') return `кворум отклонил${plan}: ${text('reason') ?? ''}`
    if (kind === 'plan.applied') return `оркестратор применил${plan}${text('detail') ? `: ${text('detail')}` : ''}`
    if (kind === 'plan.voted') return `кворум${plan}, ${text('check')}: ${text('passed') ? 'да' : 'нет'} — ${text('reason') ?? ''}`
    if (kind === 'plan.proposed') {
      const proposal = (data.plan ?? data) as Record<string, unknown>
      return `матка предлагает${plan}: ${String(proposal.explanation ?? proposal.title ?? '')}`
    }
    if (kind === 'guard.anomaly') return `стража видит ${text('kind')}: ${text('explanation') ?? ''}${text('rule') ? ` → правило ${text('rule')}` : ''}`
    if (kind === 'guard.rule-set') return `стража ставит правило ${text('id')}: ${text('action') === 'block' ? 'блок' : `лимит ${text('perSecond')}/с`} для ${text('key')} до ${String(text('until') ?? '').slice(11, 19)}`
    if (kind === 'guard.rule-cleared') return `правило ${text('id')} снято: ${text('reason') ?? ''}`
    if (kind === 'cell.register') return `регистрация экземпляра ${text('cellId') ?? ''} ${text('instance') ?? ''}`
    const parts = ['title', 'explanation', 'reason', 'detail', 'status', 'state', 'instance', 'level', 'from', 'to'].flatMap((key) => (text(key) === undefined ? [] : [`${key === 'title' || key === 'explanation' || key === 'reason' || key === 'detail' ? '' : `${key}=`}${text(key)}`]))
    return `${kind}${plan}${parts.length ? `: ${parts.join(' · ')}` : ''}`
  }
  const quiet = (subject: string) => /^hive\.sys\.(cell\.vitals|quota\.usage|queen\.heartbeat|queen\.lease|storage\.snapshot|entrance\.clients|pollen|rules|routing)/.test(subject)
  const firstShed = records.filter((r) => outcomeOf(r) === 'shed').reduce((first, r) => Math.min(first, r.done), Infinity)
  const firstOver = gen.find((entry) => entry.p95 !== null && entry.p95 > c.sloMs && entry.t >= zero)
  const ladderUp = bus.find((entry) => entry.subject.startsWith('hive.sys.homeostasis') && entry.t >= zero && Number(entry.event.data?.step ?? 0) > 0)
  const planOf = (event: BusEvent) => String(event.subject ?? '').replace(/^plan:/, '')
  // the orders cell's own capacity plans: the first one proposed, the first one approved
  const explanationOf = (event: BusEvent) => String(((event.data?.plan ?? event.data ?? {}) as Record<string, unknown>).explanation ?? '')
  const ordersPlans = new Set(bus.filter((entry) => entry.subject === 'hive.sys.plan.proposed' && /^orders/.test(explanationOf(entry.event)) && /добавить экземпляр/.test(explanationOf(entry.event))).map((entry) => planOf(entry.event)))
  const proposed = bus.find((entry) => entry.subject === 'hive.sys.plan.proposed' && entry.t >= zero && ordersPlans.has(planOf(entry.event)))
  const approved = bus.find((entry) => entry.subject === 'hive.sys.plan.approved' && entry.t >= zero && ordersPlans.has(planOf(entry.event)))
  const rejectedCount = bus.filter((entry) => entry.subject === 'hive.sys.plan.rejected' && entry.t >= zero && ordersPlans.has(planOf(entry.event))).length
  const knownInstances = new Set(within(vitals, run.start.at - 60_000, zero).map((v) => `${cellOf(v.subject)}/${v.event.data?.instance}`))
  const newInstance = vitals.find((v) => v.t >= zero && cellOf(v.subject) === 'orders' && !knownInstances.has(`${cellOf(v.subject)}/${v.event.data?.instance}`))
  line('## Реакция улья')
  line()
  const after = (from: number | undefined, to: number | undefined) => (from === undefined || to === undefined || !Number.isFinite(from) || !Number.isFinite(to) ? '—' : `${((to - from) / 1000).toFixed(1)} с`)
  line('| Событие | Когда | После первой перегрузки |')
  line('|---|---|---|')
  const startOfTrouble = Math.min(firstShed, firstOver?.t ?? Infinity)
  const row = (name: string, t: number | undefined) => line(`| ${name} | ${t === undefined || !Number.isFinite(t) ? 'не было' : `${rel(t)} (${wall(t)})`} | ${after(startOfTrouble, t)} |`)
  row(`первая секунда с p95 выше ${c.sloMs} мс`, firstOver?.t)
  row('первый отказ фронта (503)', firstShed)
  row('матка подняла лестницу', ladderUp?.t)
  row('матка предложила добавить экземпляр orders', proposed?.t)
  row(`кворум одобрил такой план (до этого отклонил ${rejectedCount})`, approved?.t)
  row('новый экземпляр orders прислал первый замер', newInstance?.t)
  const restarts = logs.filter((entry) => /Restarting 'src\/main\.ts'/.test(entry.line) && entry.t >= zero)
  line()
  line(`Перезапусков служб улья (node --watch) за прогон: ${restarts.length}${restarts.length ? ` — ${[...new Set(restarts.map((entry) => /@hive\/([\w-]+)/.exec(entry.line)?.[1] ?? '?'))].join(', ')}` : ''}.`)
  line()

  // --- pollen and the guard (ADR-0010)
  const pollen = bus.filter((entry) => entry.subject.startsWith('hive.sys.pollen.'))
  if (pollen.length) {
    const span = Math.max(1, (Math.max(...pollen.map((p) => p.t)) - Math.min(...pollen.map((p) => p.t))) / 1000)
    const bytes = pollen.reduce((sum, p) => sum + JSON.stringify(p.event).length, 0)
    const fromDoor = pollen.filter((p) => p.event.data?.source === 'door').length
    const unsigned = pollen.reduce((sum, p) => sum + Number(p.event.data?.unsigned ?? 0), 0)
    const anomalies = bus.filter((entry) => entry.subject === 'hive.sys.guard.anomaly' && entry.t >= run.start.at)
    const rules = bus.filter((entry) => entry.subject === 'hive.sys.guard.rule-set' && entry.t >= run.start.at)
    const byKind = new Map<string, number>()
    for (const a of anomalies) byKind.set(String(a.event.data?.kind), (byKind.get(String(a.event.data?.kind)) ?? 0) + 1)
    const honest = rules.filter((r) => String(r.event.data?.key ?? '').startsWith('cust-'))
    line('## Пыльца и стража')
    line()
    line(`Сводок пыльцы: ${pollen.length} за ${num(span)} с (${(pollen.length / span).toFixed(1)} в с, от дверей ${fromDoor}, от экземпляров ${pollen.length - fromDoor}), в среднем ${num(bytes / pollen.length / 1024, 1)} КБ, всего ${num(bytes / 1024)} КБ — ${num(bytes / span / 1024, 1)} КБ/с по шине. Запросов без подписи двери у экземпляров: ${unsigned}.`)
    line()
    line(`Аномалий: ${anomalies.length}${byKind.size ? ` (${[...byKind].map(([kind, n]) => `${kind} ${n}`).join(', ')})` : ''}. Правил поставлено: ${rules.length}${rules.length ? ` — ${rules.map((r) => `${r.event.data?.action} ${r.event.data?.key}`).join(', ')}` : ''}. **Правил против честных покупателей (ключи cust-*): ${honest.length}.**`)
    line()
  }
  if (attack.length) {
    const from = attack.reduce((first, r) => Math.min(first, r.due), Infinity)
    const blocked = attack.filter((r) => r.status === 403 || r.status === 429)
    const firstBlock = blocked.reduce((first, r) => Math.min(first, r.done), Infinity)
    const thief = c.attackKey ?? 'thief'
    const ruleSet = bus.find((entry) => entry.subject === 'hive.sys.guard.rule-set' && entry.event.data?.key === thief && entry.t >= from)
    line('## Атака')
    line()
    line(`Атакующий (ключ ${thief}) перебирал несуществующие номера заказов с ${rel(from)}. Стража поставила правило ${ruleSet ? `в ${rel(ruleSet.t)}, через ${((ruleSet.t - from) / 1000).toFixed(1)} с` : '— не поставила'}; первый отказ атакующему на двери — ${Number.isFinite(firstBlock) ? `через ${((firstBlock - from) / 1000).toFixed(1)} с` : 'не было'}.`)
    line()
    line('| Ступень | Атака, в с | Прошло к соте (404) | Блок 403 | 429 | 503 | Покупателям отказано правилом (403) |')
    line('|---|---|---|---|---|---|---|')
    for (const f of facts) {
      const mine = attack.filter((r) => r.step === f.step.step)
      if (!mine.length) continue
      const span = Math.max(1, (f.step.endAt - f.step.startAt) / 1000)
      const count = (status: number) => mine.filter((r) => r.status === status).length
      line(`| ${label(f)} | ${num(mine.length / span)} | ${count(404)} | ${count(403)} | ${count(429)} | ${count(503)} | ${f.ruled} |`)
    }
    line()
  }

  // --- timeline
  line('## Хронология')
  line()
  line(`Время — от начала первой ступени (T+мм:сс), в скобках — часы. Каждые 10 с строка «нагрузка»: успешно / 503 / ошибки в секунду, p95 ожидания, одновременно в полёте, процессор машины, оркестратора и Postgres, очередь к пулу.`)
  line()
  type Entry = { t: number; text: string }
  const entries: Entry[] = []
  for (const entry of journal.filter((l) => l.src === 'run')) {
    const kind = String(entry.kind)
    const text =
      kind === 'step' ? `**▶ ступень ${Number(entry.step) + 1}: ${entry.rps} запросов/с**`
      : kind === 'verdict' ? `**■ итог ступени ${entry.rps}/с: ${entry.held ? 'держит' : `отказ — ${(entry.reasons as string[]).join('; ')}`}**`
      : kind === 'abort' ? '**■ ступень прервана**'
      : kind === 'load-stopped' ? `**■ нагрузка снята** (без ответа ${entry.unanswered})`
      : kind === 'start' ? 'запись началась'
      : kind === 'end' ? `запись закончена: экземпляры ${JSON.stringify(entry.instances)}, лестница ${entry.ladder}`
      : kind
    entries.push({ t: entry.t, text })
  }
  for (const entry of bus) if (!quiet(entry.subject)) entries.push({ t: entry.t, text: `шина · ${describe(entry.subject, entry.event)}` })
  // node --watch restarting a hive service: it says so in the log without the [service] prefix
  for (const entry of logs) {
    const restart = /^@hive\/([\w-]+):(?:dev|start): (Restarting|Change detected in) '?(.*?)'?$/.exec(entry.line)
    if (!restart) continue
    entries.push({ t: entry.t, text: restart[2] === 'Restarting' ? `**⟳ ${restart[1]} перезапускается (node --watch)**` : `${restart[1]} · node --watch увидел «изменение» ${restart[3]!.replace(/^.*hive beckend\\+/, '')}` })
  }
  for (const entry of logs) {
    if (!['orchestrator', 'collector', 'keeper', 'entrance'].includes(entry.service)) continue
    if (/answered 503 (in|by)/.test(entry.line)) continue
    entries.push({ t: entry.t, text: `${entry.service} · ${entry.line}` })
  }
  const slowSeen = new Set<string>()
  for (const entry of db) {
    for (const running of (entry as DbLine & { running?: { user: string; ms: number; query: string }[] }).running ?? []) {
      if (running.ms < 500 || slowSeen.has(running.query)) continue
      slowSeen.add(running.query)
      entries.push({ t: entry.t, text: `postgres · ${running.user} выполняет уже ${running.ms} мс: \`${running.query.replace(/`/g, "'")}\`` })
    }
  }
  const seen = new Set<string>()
  for (const v of vitals) {
    const key = `${cellOf(v.subject)}/${v.event.data?.instance}`
    if (seen.has(key)) continue
    seen.add(key)
    if (v.t > run.start.at + 5_000) entries.push({ t: v.t, text: `шина · первый замер экземпляра ${key}` })
  }
  const lastT = Math.max(...journal.map((l) => l.t))
  for (let t = Math.ceil(run.start.at / 10_000) * 10_000; t < lastT; t += 10_000) {
    const g = within(gen, t - 10_000, t)
    const okPerS = g.reduce((sum, e) => sum + e.ok, 0) / 10
    const shedPerS = g.reduce((sum, e) => sum + e.shed, 0) / 10
    const errPerS = g.reduce((sum, e) => sum + e.errors, 0) / 10
    const p95 = max(g.map((e) => e.p95 ?? 0))
    const k = within(cpu, t - 10_000, t)
    const orch = max(k.map((e) => Object.entries(e.roles).filter(([key]) => key === 'orchestrator').reduce((sum, [, value]) => sum + value.cores, 0)))
    const waiting = max(within(db, t - 10_000, t).map((e) => (e.pools ?? []).reduce((sum, pool) => sum + pool.clWaiting, 0)))
    const postgres = max(container(within(docker, t - 10_000, t), 'postgres'))
    if (!g.length && !okPerS) {
      entries.push({ t, text: `· покой: машина ${num(avg(k.map((e) => e.machine)) * 100)}%, оркестратор ${orch.toFixed(2)} ядра` })
      continue
    }
    entries.push({ t, text: `· нагрузка: ${num(okPerS)} / ${num(shedPerS)} / ${num(errPerS)} в с, p95 до ${ms(p95)} мс, в полёте ${max(g.map((e) => e.inflight))}, машина ${num(max(k.map((e) => e.machine)) * 100)}%, оркестратор до ${orch.toFixed(2)} ядра, Postgres до ${postgres.toFixed(2)}, очередь к пулу ${waiting}` })
  }
  entries.sort((a, b) => a.t - b.t)
  for (const entry of entries) line(`- \`${rel(entry.t)}\` (${wall(entry.t)}) ${entry.text}`)
  line()
  line(`Файлы: requests.csv — каждый запрос (${records.length.toLocaleString('ru-RU')}); journal.jsonl — все события, процессор, база и журнал улья (${journal.length.toLocaleString('ru-RU')} строк).`)
  const path = join(dir, 'report.md')
  writeFileSync(path, `${out.join('\n')}\n`)
  return path
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const dir = process.argv[2]
  if (!dir) {
    console.error('usage: node tools/loadtest/report.ts <run dir>')
    process.exit(2)
  }
  console.log(await writeReport(dir))
}

