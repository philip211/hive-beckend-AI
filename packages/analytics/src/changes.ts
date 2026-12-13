import type { BaselineKind, ChangeItem, ChangeMetric, ChangesReport, SignalKind } from '@hive/contracts'
import { NEEDS, normOf, type Norm } from './baseline.ts'
import { MINUTE, valueOf, type Recorder, type RecordedEvent, type RollupStore } from './rollup.ts'

/**
 * «Что изменилось» over a period: the anomalies (a measure out of its norm for at least three minutes)
 * and the events of the hive, one list, most important first. An empty list is the good news.
 */

/** A deviation shorter than this is noise, not a change. */
export const MIN_RUN_MINUTES = 3
/** Normal minutes inside a run that do not end it: a fever that dips for a minute is still one fever. */
const GAP_MINUTES = 2
const MAX_ITEMS = 30
/** Signals of one kind closer together than this are counted as one episode. */
const EPISODE_MS = 10_000

const METRICS: ChangeMetric[] = ['failing', 'offline', 'trembling', 'load', 'rps']

/** Counts only matter when they rise: fewer failing cells than usual is no news. */
const RISES_ONLY: Partial<Record<ChangeMetric, true>> = { failing: true, offline: true, trembling: true }

const WEIGHT: Record<ChangeMetric, number> = { failing: 3, offline: 2.5, trembling: 1.5, load: 1, rps: 1 }
const TONE: Record<ChangeMetric, ChangeItem['tone']> = { failing: 'ember', offline: 'ember', trembling: 'honey', load: 'glacier', rps: 'glacier' }

const NORM_WORDS: Record<BaselineKind, string> = {
  week: 'в этот час недели',
  day: 'в этот час по последним дням',
  hour: 'по последнему часу',
}

const cellsWord = (count: number) => {
  const n = Math.abs(count) % 100
  const last = n % 10
  if (n > 10 && n < 20) return 'сот'
  if (last === 1) return 'сота'
  if (last >= 2 && last <= 4) return 'соты'
  return 'сот'
}

/** After «у»: у одной соты, у трёх сот, у пяти сот. */
const cellsGenitive = (count: number) => (count % 10 === 1 && count % 100 !== 11 ? 'соты' : 'сот')

const percent = (share: number) => `${Math.round(share * 100)}%`
const round1 = (value: number) => (value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace('.0', '').replace('.', ','))

type Run = { start: number; last: number; peak: number; norm: Norm; direction: 'up' | 'down'; minutes: number }

/** How far a run went, in corridor widths beyond the median: 1 is the edge of the norm. */
const magnitude = (run: Run) => Math.abs(run.peak - run.norm.median) / Math.max(1e-9, run.norm.hi - run.norm.median)

/** The sentence of an anomaly, without clock times: the dashboard adds those in the viewer's time zone. */
const anomalyTitle = (group: string, metric: ChangeMetric, run: Run) => {
  const { median } = run.norm
  const up = run.direction === 'up'
  switch (metric) {
    case 'load':
      return median < 0.02
        ? `${group}: нагрузка ${percent(run.peak)} при обычных ${percent(median)}`
        : `${group}: нагрузка на ${percent(Math.abs(run.peak / median - 1))} ${up ? 'выше' : 'ниже'} обычного`
    case 'rps':
      return median < 1
        ? `${group}: ${Math.round(run.peak)} запросов в секунду при обычных ${Math.round(median)}`
        : `${group}: запросов на ${percent(Math.abs(run.peak / median - 1))} ${up ? 'больше' : 'меньше'}, чем обычно`
    default: {
      const peak = Math.max(1, Math.round(run.peak))
      const what = { failing: 'ошибки', offline: 'недоступны', trembling: 'тремор' }[metric]
      if (median >= 0.5) return `${group}: ${what} ×${round1(run.peak / median)} к норме`
      return metric === 'offline' ? `${group}: недоступны ${peak} ${cellsWord(peak)}, обычно ни одной` : `${group}: ${what} у ${peak} ${cellsGenitive(peak)}, обычно ни одной`
    }
  }
}

const number = (metric: ChangeMetric, value: number) => (metric === 'load' ? percent(value) : metric === 'rps' ? String(Math.round(value)) : round1(value))
const unit = (metric: ChangeMetric) => (metric === 'load' ? '' : metric === 'rps' ? ' запр/с' : ' сот')

const anomalyDetail = (metric: ChangeMetric, run: Run) =>
  `Норма ${NORM_WORDS[run.norm.kind]}: ${number(metric, run.norm.lo)}–${number(metric, run.norm.hi)}${unit(metric)}, на пике ${number(metric, run.peak)}; ${run.minutes} мин вне нормы.`

/** Runs of minutes out of the norm, one group and one measure at a time. */
export const findRuns = (store: RollupStore, group: string, metric: ChangeMetric, from: number, to: number): Run[] => {
  const runs: Run[] = []
  // The norm moves slowly: it is taken every five minutes, not every minute.
  const norms = new Map<number, Norm | null>()
  const normAt = (at: number) => {
    const key = at - (at % (5 * MINUTE))
    if (!norms.has(key)) norms.set(key, normOf(store, group, metric, key))
    return norms.get(key) ?? null
  }

  let run: Run | null = null
  let normalSince = 0
  const close = () => {
    if (run && run.minutes >= MIN_RUN_MINUTES) runs.push(run)
    run = null
  }

  for (let at = from - (from % MINUTE); at <= to; at += MINUTE) {
    const row = store.get(group, 'minute', at)
    const value = row ? valueOf(row, metric) : null
    const norm = value === null ? null : normAt(at)
    const direction = value === null || !norm ? null : value > norm.hi ? 'up' : value < norm.lo && !RISES_ONLY[metric] ? 'down' : null

    if (!direction || value === null || !norm) {
      // A missing minute (the stream was down) ends a run; a normal one ends it after the gap.
      if (run && (value === null || (normalSince += 1) > GAP_MINUTES)) close()
      continue
    }
    if (run && run.direction !== direction) close()
    normalSince = 0
    const current: Run = run ?? { start: at, last: at, peak: value, norm, direction, minutes: 0 }
    current.last = at
    current.minutes += 1
    if ((direction === 'up' && value > current.peak) || (direction === 'down' && value < current.peak)) {
      current.peak = value
      current.norm = norm
    }
    run = current
  }
  close()
  return runs
}

type EventRule = { weight: number; tone: ChangeItem['tone']; title: (event: RecordedEvent, count: number) => string; byGroup?: boolean }

const times = (count: number) => (count > 1 ? `, ${count} ${count % 10 >= 2 && count % 10 <= 4 && (count % 100 < 12 || count % 100 > 14) ? 'раза' : 'раз'}` : '')
const subject = (event: RecordedEvent) => event.group ?? 'сота'

const EVENT_RULES: Partial<Record<SignalKind, EventRule>> = {
  winter: { weight: 3, tone: 'dusk', title: (_, n) => `Зимний режим: мантия засыпала${times(n)}` },
  alarm: { weight: 2.5, tone: 'ember', title: (event, n) => `Тревога, угроза ${event.detail ?? ''}${times(n)}`.replace(' ,', ',') },
  'queen-silent': { weight: 2.5, tone: 'honey', title: (_, n) => `Матка замолкала${times(n)}` },
  'breaker-open': { weight: 2.5, tone: 'ember', title: (event, n) => `Предохранитель ${event.detail ?? ''} размыкался${times(n)}` },
  quarantine: { weight: 2, tone: 'ember', byGroup: true, title: (event, n) => `${subject(event)}: соты снимались на карантин${times(n)}` },
  'swarm-started': { weight: 2, tone: 'honey', title: (event, n) => `${event.detail ?? 'Приложение'} начинало роение${times(n)}` },
  'queen-elected': { weight: 2, tone: 'honey', title: (_, n) => `Выбирали новую матку${times(n)}` },
  'plan-rejected': { weight: 1.5, tone: 'frost', title: (_, n) => `Кворум отклонял планы${times(n)}` },
  'plan-approved': { weight: 1.2, tone: 'frost', title: (_, n) => `Кворум принимал планы${times(n)}` },
  'forecast-checked': { weight: 1, tone: 'frost', title: (_, n) => `Кворум проверял прогнозы матки${times(n)}` },
  'plan-reverted': { weight: 1.5, tone: 'ember', title: (_, n) => `Оркестратор откатывал изменения, не оправдавшие прогноз${times(n)}` },
  'swarm-settled': { weight: 1.2, tone: 'honey', title: (event, n) => `${event.detail ?? 'Приложение'} переезжало в свой улей${times(n)}` },
  spring: { weight: 1, tone: 'glacier', title: (_, n) => `Весна: мантия просыпалась${times(n)}` },
  respawn: { weight: 1, tone: 'glacier', byGroup: true, title: (event, n) => `${subject(event)}: соты пересоздавались из шаблона${times(n)}` },
  promoted: { weight: 1, tone: 'glacier', byGroup: true, title: (event, n) => `${subject(event)}: выкатка новой версии${times(n)}` },
  tremble: { weight: 0.8, tone: 'honey', byGroup: true, title: (event, n) => `${subject(event)}: тремор на передаче${times(n)}` },
}

/** Events of the period folded by kind (and group, where it matters): one line per story, with its count. */
export const foldEvents = (events: RecordedEvent[], from: number, to: number): ChangeItem[] => {
  const folds = new Map<string, { rule: EventRule; first: RecordedEvent; last: RecordedEvent; count: number }>()
  for (const event of events) {
    if (event.at < from || event.at > to) continue
    const rule = EVENT_RULES[event.kind]
    if (!rule) continue
    const key = rule.byGroup ? `${event.kind}|${event.group ?? ''}` : event.kind
    const fold = folds.get(key)
    if (fold) {
      // Signals moments apart are one episode: two cells trembling in the same second is one tremor.
      if (event.at - fold.last.at > EPISODE_MS) fold.count += 1
      fold.last = event
    } else folds.set(key, { rule, first: event, last: event, count: 1 })
  }
  const window = Math.max(MINUTE, to - from)
  return [...folds.entries()].map(([key, { rule, first, last, count }]) => ({
    id: `event:${key}`,
    kind: 'event' as const,
    title: rule.title(last, count),
    ...(last.cause ? { detail: count > 1 ? `Последний раз: ${last.cause}` : last.cause } : {}),
    ...(rule.byGroup && last.group ? { group: last.group } : {}),
    ...(count === 1 && last.cellId ? { cellId: last.cellId } : {}),
    startedAt: first.at,
    endedAt: last.at,
    count,
    // Newer stories matter more; a story that keeps repeating matters a little more, not ten times more.
    importance: rule.weight * (1 + Math.log10(count)) * (1 / (1 + (to - last.at) / (window / 2))),
    tone: rule.tone,
  }))
}

export const findAnomalies = (store: RollupStore, from: number, to: number): ChangeItem[] => {
  const items: ChangeItem[] = []
  const lastMinute = to - (to % MINUTE) - MINUTE
  for (const group of store.groups())
    for (const metric of METRICS)
      for (const run of findRuns(store, group, metric, from, lastMinute)) {
        const ongoing = run.last >= lastMinute - MINUTE
        items.push({
          id: `anomaly:${group}:${metric}:${run.start}`,
          kind: 'anomaly',
          title: anomalyTitle(group, metric, run),
          detail: anomalyDetail(metric, run),
          group,
          metric,
          direction: run.direction,
          startedAt: run.start,
          endedAt: ongoing ? null : run.last + MINUTE,
          count: 1,
          baseline: run.norm.kind,
          importance: WEIGHT[metric] * (1 + Math.min(magnitude(run), 4)) * (1 + Math.log2(run.minutes / MIN_RUN_MINUTES)) * (ongoing ? 2 : 1),
          tone: TONE[metric],
        })
      }
  return items
}

/** The best norm the history allows now, and when the hourly one will be ready if none is. */
const baselineState = (since: number | null, now: number): Pick<ChangesReport, 'baseline' | 'baselineReadyAt'> => {
  if (since === null) return { baseline: null }
  const age = now - since
  if (age >= NEEDS.week) return { baseline: 'week' }
  if (age >= NEEDS.day) return { baseline: 'day' }
  if (age >= NEEDS.hour) return { baseline: 'hour' }
  return { baseline: null, baselineReadyAt: since + NEEDS.hour }
}

export const buildReport = (recorder: Pick<Recorder, 'store' | 'events' | 'demo'>, windowMs: number, now = Date.now()): ChangesReport => {
  const from = now - windowMs
  const items = [...findAnomalies(recorder.store, from, now), ...foldEvents(recorder.events(), from, now)]
    .sort((a, b) => b.importance - a.importance)
    .slice(0, MAX_ITEMS)
  const since = recorder.store.oldest()
  return { generatedAt: now, windowMs, historySince: since, ...baselineState(since, now), demo: recorder.demo(), items }
}
