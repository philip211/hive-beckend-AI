import { createHash } from 'node:crypto'
import { RULE_LIGHT_SECONDS, type AnomalyKind, type GuardAnomaly, type GuardRule, type PollenLine, type PollenSummary } from '@hive/contracts'

/**
 * The guard's judgement (ADR-0010), with no bus in it: it reads pollen summaries and answers with
 * anomalies, and, when it may act, with targeted rules. The bus side is main.ts.
 *
 * What it learns, per app, cell and route, from the doors' summaries: requests a second, the share of
 * errors, the p95; from the instances': rows per request. A route's usual is an average over windows
 * that raised nothing, after WARM_WINDOWS of them; an anomaly is judged against it.
 *
 * What it sees:
 * - enumeration: one key walks ids that are not there (404 on a route with :id), many and mostly;
 *   it blocks the key for RULE_LIGHT_SECONDS;
 * - flood: one key asks a route far more than the usual key does, and holds a big share of it;
 *   it limits the key to a few times the usual key's rate for RULE_LIGHT_SECONDS;
 * - error-spike: a route answers 5xx far more than usual; that is the hive's, not a caller's, so no rule;
 * - slowdown: a route's p95 well above its usual; for the queen, no rule;
 * - heavy-read: one key takes far more rows a request than the route usually gives; reported only.
 *
 * An address is not a person (ADR-0010): behind a mobile operator's CGNAT or an office's NAT one address
 * is thousands of people. So a caller known only by its address (key ip:<address>) is never limited for a
 * flood (reported only), and blocked only on strong evidence (IP_ENUM_MIN_404 not-found answers, IP_ENUM_SHARE
 * of its requests) and for IP_BLOCK_SECONDS. The weapon is the key a frontend states.
 *
 * Every anomaly is said once a REPEAT_MS for the same kind, place and key: a flood that goes on does
 * not fill the audit with copies. A rule the guard sets is light by definition (a limit, or a block of at
 * most fifteen minutes) and ends on its own; anything heavier is a person's decision.
 */

export const WARM_WINDOWS = 6
export const REPEAT_MS = 60_000
const ALPHA = 0.2

const ENUM_MIN_404 = 20
const ENUM_SHARE = 0.5
/** An address walking ids: blocked only past these, and briefly. */
export const IP_ENUM_MIN_404 = 100
export const IP_ENUM_SHARE = 0.9
export const IP_BLOCK_SECONDS = 120
const FLOOD_MIN_RPS = 20
const FLOOD_RATIO = 10
const FLOOD_SHARE = 0.3
const FLOOD_MIN_KEYS = 5
const ERROR_MIN_REQUESTS = 20
const ERROR_SHARE = 0.05
const ERROR_RATIO = 3
const SLOW_RATIO = 2
const SLOW_MIN_MS = 50
const SLOW_MIN_REQUESTS = 20
const HEAVY_RATIO = 10
const HEAVY_MIN_ROWS = 1_000

type Norm = { windows: number; rps: number; errorShare: number; p95: number; rowsPerRequest: number | null }

export type GuardOptions = {
  /** May the guard set rules, or only say what it sees (stage 1). */
  act: boolean
  now?: () => number
}

export type Verdict = { anomalies: GuardAnomaly[]; rules: GuardRule[] }

const short = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 8)
const UNKEYED = new Set(['*', 'unsigned'])
/** A caller known only by its address: maybe thousands of people behind one NAT. */
export const isAddressKey = (key: string) => key.startsWith('ip:')

const median = (values: number[]) => {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]!
}

const sum = (lines: PollenLine[], pick: (line: PollenLine) => number) => lines.reduce((total, line) => total + pick(line), 0)

export const createGuard = ({ act, now = () => Date.now() }: GuardOptions) => {
  const norms = new Map<string, Norm>()
  const said = new Map<string, number>()
  /** Keys under a rule now: no second rule for the same key and kind while one holds. */
  const ruled = new Map<string, number>()

  const normOf = (place: string) => {
    let norm = norms.get(place)
    if (!norm) norms.set(place, (norm = { windows: 0, rps: 0, errorShare: 0, p95: 0, rowsPerRequest: null }))
    return norm
  }
  const learnt = (norm: Norm) => norm.windows >= WARM_WINDOWS
  const blend = (old: number, value: number, windows: number) => (windows === 0 ? value : old + ALPHA * (value - old))

  const fresh = (kind: AnomalyKind, place: string, key: string | undefined) => {
    const id = `${kind}\u0000${place}\u0000${key ?? ''}`
    const at = now()
    if ((said.get(id) ?? -Infinity) > at - REPEAT_MS) return false
    said.set(id, at)
    return true
  }

  const anomalyId = (kind: AnomalyKind, summary: PollenSummary, key?: string) => `${kind}-${summary.app}-${summary.cell}-${short(key ?? '')}-${now().toString(36)}`

  /** A key under a rule of the guard's now: it is dealt with, and is not judged again until the rule ends. */
  const underRule = (app: string, key: string) => (ruled.get(`${app}\u0000${key}`) ?? 0) > now()

  const ruleFor = (summary: PollenSummary, anomaly: GuardAnomaly, action: GuardRule['action'], perSecond?: number): GuardRule | null => {
    if (!act || !anomaly.key || underRule(summary.app, anomaly.key)) return null
    const until = now() + (isAddressKey(anomaly.key) ? IP_BLOCK_SECONDS : RULE_LIGHT_SECONDS) * 1000
    ruled.set(`${summary.app}\u0000${anomaly.key}`, until)
    return {
      id: `${action}-${summary.app}-${short(anomaly.key)}-${now().toString(36)}`,
      app: summary.app,
      cell: summary.cell,
      key: anomaly.key,
      action,
      ...(perSecond ? { perSecond } : {}),
      until: new Date(until).toISOString(),
      reason: anomaly.explanation,
      by: 'guard',
      anomaly: anomaly.id,
    }
  }

  const tracesOf = (summary: PollenSummary, route: string, key?: string) =>
    summary.traces.filter((trace) => trace.route === route && (!key || trace.key === key)).map((trace) => trace.trace).slice(0, 5)

  const readDoor = (summary: PollenSummary): Verdict => {
    const seconds = summary.windowMs / 1000
    const anomalies: GuardAnomaly[] = []
    const rules: GuardRule[] = []
    const byRoute = new Map<string, PollenLine[]>()
    for (const line of summary.lines) byRoute.set(line.route, [...(byRoute.get(line.route) ?? []), line])

    for (const [route, lines] of byRoute) {
      const place = `${summary.app}.${summary.cell} ${route}`
      const norm = normOf(place)
      const requests = sum(lines, (line) => line.requests)
      const served = requests - sum(lines, (line) => line.refused + line.cached)
      const errors = sum(lines, (line) => line.errors)
      const p95 = Math.max(...lines.map((line) => line.p95Ms))
      let raised = false

      // enumeration: a key walking ids that are not there
      if (route.includes(':id')) {
        for (const line of lines) {
          if (UNKEYED.has(line.key) || underRule(summary.app, line.key) || line.notFound < ENUM_MIN_404 || line.notFound / Math.max(1, line.requests - line.refused) < ENUM_SHARE) continue
          raised = true
          // an address is blocked only on strong evidence: below it, said, not acted on
          const address = isAddressKey(line.key)
          const strong = !address || (line.notFound >= IP_ENUM_MIN_404 && line.notFound / Math.max(1, line.requests - line.refused) >= IP_ENUM_SHARE)
          if (!fresh('enumeration', place, line.key)) continue
          const anomaly: GuardAnomaly = {
            id: anomalyId('enumeration', summary, line.key),
            app: summary.app,
            cell: summary.cell,
            kind: 'enumeration',
            route,
            key: line.key,
            severity: 'high',
            observed: line.notFound,
            usual: null,
            explanation: `ключ ${line.key} перебирает чужие номера на ${route}: ${line.notFound} из ${line.requests} запросов за ${seconds.toFixed(0)} с ушли в пустоту (404)${address ? (strong ? `; это адрес, за ним могут быть многие: блок только на ${IP_BLOCK_SECONDS / 60} мин` : '; это адрес, за ним могут быть многие: признак слабый, не блокирую') : ''}`,
            traces: tracesOf(summary, route, line.key),
          }
          const rule = strong ? ruleFor(summary, anomaly, 'block') : null
          if (rule) {
            anomaly.rule = rule.id
            rules.push(rule)
          }
          anomalies.push(anomaly)
        }
      }

      // flood: one key far above the usual key, holding a big share of the route
      const keyed = lines.filter((line) => !UNKEYED.has(line.key))
      if (keyed.length >= FLOOD_MIN_KEYS) {
        const usualKey = median(keyed.map((line) => line.requests)) / seconds
        for (const line of keyed) {
          // a key just blocked for walking ids, or already under a rule, needs no second one
          if (underRule(summary.app, line.key) || anomalies.some((anomaly) => anomaly.key === line.key)) continue
          const rps = line.requests / seconds
          if (rps < FLOOD_MIN_RPS || rps < usualKey * FLOOD_RATIO || line.requests / requests < FLOOD_SHARE) continue
          raised = true
          if (!fresh('flood', place, line.key)) continue
          const perSecond = Math.max(5, Math.ceil(usualKey * 3))
          const anomaly: GuardAnomaly = {
            id: anomalyId('flood', summary, line.key),
            app: summary.app,
            cell: summary.cell,
            kind: 'flood',
            route,
            key: line.key,
            severity: 'high',
            observed: Math.round(rps),
            usual: Math.round(usualKey * 10) / 10,
            explanation: `ключ ${line.key} шлёт ${Math.round(rps)} запросов в секунду на ${route}, обычный ключ ${usualKey.toFixed(1)}; это ${Math.round((line.requests / requests) * 100)}% маршрута: ${isAddressKey(line.key) ? 'это адрес, за ним могут быть многие (NAT): не ограничиваю, только сообщаю' : `ограничиваю его до ${perSecond} в секунду`}`,
            traces: tracesOf(summary, route, line.key),
          }
          const rule = isAddressKey(line.key) ? null : ruleFor(summary, anomaly, 'limit', perSecond)
          if (rule) {
            anomaly.rule = rule.id
            rules.push(rule)
          }
          anomalies.push(anomaly)
        }
      }

      if (learnt(norm)) {
        const errorShare = served > 0 ? errors / served : 0
        if (served >= ERROR_MIN_REQUESTS && errorShare >= Math.max(ERROR_SHARE, norm.errorShare * ERROR_RATIO)) {
          raised = true
          if (fresh('error-spike', place, undefined)) {
            anomalies.push({
              id: anomalyId('error-spike', summary),
              app: summary.app,
              cell: summary.cell,
              kind: 'error-spike',
              route,
              severity: 'high',
              observed: Math.round(errorShare * 1000) / 10,
              usual: Math.round(norm.errorShare * 1000) / 10,
              explanation: `${route} отвечает ошибкой ${(errorShare * 100).toFixed(1)}% запросов, обычно ${(norm.errorShare * 100).toFixed(1)}%: это сбой соты, а не чей-то ключ, правило не ставлю`,
              traces: tracesOf(summary, route),
            })
          }
        }
        if (served >= SLOW_MIN_REQUESTS && p95 >= SLOW_MIN_MS && norm.p95 > 0 && p95 >= norm.p95 * SLOW_RATIO) {
          raised = true
          if (fresh('slowdown', place, undefined)) {
            anomalies.push({
              id: anomalyId('slowdown', summary),
              app: summary.app,
              cell: summary.cell,
              kind: 'slowdown',
              route,
              severity: 'low',
              observed: Math.round(p95),
              usual: Math.round(norm.p95),
              explanation: `${route} отвечает медленнее обычного: p95 ${Math.round(p95)} мс против ${Math.round(norm.p95)} мс; это дело матки, правило не ставлю`,
              traces: tracesOf(summary, route),
            })
          }
        }
      }

      if (!raised) {
        norm.rps = blend(norm.rps, requests / seconds, norm.windows)
        norm.errorShare = blend(norm.errorShare, served > 0 ? errors / served : 0, norm.windows)
        if (served > 0) norm.p95 = blend(norm.p95, p95, norm.windows)
        norm.windows += 1
      }
    }
    return { anomalies, rules }
  }

  const readInstance = (summary: PollenSummary): Verdict => {
    const anomalies: GuardAnomaly[] = []
    const byRoute = new Map<string, PollenLine[]>()
    for (const line of summary.lines) byRoute.set(line.route, [...(byRoute.get(line.route) ?? []), line])
    for (const [route, lines] of byRoute) {
      const place = `${summary.app}.${summary.cell} ${route}`
      const norm = normOf(place)
      const requests = sum(lines, (line) => line.requests)
      const rows = sum(lines, (line) => line.rows)
      let raised = false
      if (norm.rowsPerRequest !== null && learnt(norm)) {
        for (const line of lines) {
          if (UNKEYED.has(line.key) || line.rows < HEAVY_MIN_ROWS) continue
          const perRequest = line.rows / Math.max(1, line.requests)
          if (perRequest < Math.max(1, norm.rowsPerRequest) * HEAVY_RATIO) continue
          raised = true
          if (!fresh('heavy-read', place, line.key)) continue
          anomalies.push({
            id: anomalyId('heavy-read', summary, line.key),
            app: summary.app,
            cell: summary.cell,
            kind: 'heavy-read',
            route,
            key: line.key,
            severity: 'low',
            observed: Math.round(perRequest),
            usual: Math.round(norm.rowsPerRequest * 10) / 10,
            explanation: `ключ ${line.key} забирает по ${Math.round(perRequest)} строк за запрос на ${route}, обычно ${norm.rowsPerRequest.toFixed(1)}: отмечаю, правило не ставлю`,
            traces: tracesOf(summary, route, line.key),
          })
        }
      }
      if (!raised && requests > 0) norm.rowsPerRequest = norm.rowsPerRequest === null ? rows / requests : norm.rowsPerRequest + ALPHA * (rows / requests - norm.rowsPerRequest)
    }
    return { anomalies, rules: [] }
  }

  return {
    read: (summary: PollenSummary): Verdict => (summary.source === 'door' ? readDoor(summary) : readInstance(summary)),
    /** A rule read back after a restart: its key stays dealt with until the rule ends. */
    remember: (rule: GuardRule) => void ruled.set(`${rule.app}\u0000${rule.key}`, Date.parse(rule.until)),
    /** A rule ended or was cleared: the key may be ruled again. */
    forget: (rule: GuardRule) => void ruled.delete(`${rule.app}\u0000${rule.key}`),
    norm: (place: string) => norms.get(place),
  }
}

export type Guard = ReturnType<typeof createGuard>
