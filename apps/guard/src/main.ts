import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { jetstreamManager } from '@nats-io/jetstream'
import { GuardAnomalyRaised, GuardRuleCleared, GuardRuleSet, PollenReported, RulesPublished, rulesTopic, type GuardRule } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { connectBus, publishEvent, VITALS_STREAM } from '@hive/cell-kit'
import { createGuard } from './guard.ts'
import { createPerimeter } from './perimeter.ts'

/**
 * The guard on the live hive (ADR-0010). It hears every pollen summary (hive.sys.pollen.>), judges it
 * (guard.ts) and says what it found as hive.sys.guard.anomaly, kept a year for the audit. A rule it sets
 * is audited too (hive.sys.guard.rule-set, rule-cleared when it ends), and each app's whole table goes
 * to the doors as hive.sys.rules.<app> on every change and every 5 s; only the latest is kept, so a door
 * that starts gets the table within five seconds, and the guard reads its own back when it restarts.
 *
 * Blocks of an address also go to the perimeter (perimeter.ts): a list and a Caddy snippet in
 * HIVE_PERIMETER_DIR (.hive/perimeter), a reload command, CrowdSec decisions.
 *
 * --observe: say what it sees, set no rule (stage 1).
 * NATS_URL (127.0.0.1:4222), NATS_USER / NATS_PASSWORD (hive-guard / hive-guard-dev locally).
 */

const root = resolve(import.meta.dirname, '..', '..', '..')
const source = 'cell://_system/guard/main'
const log = (line: string) => console.log(`[guard] ${new Date().toISOString().slice(11, 19)} ${line}`)
const act = !process.argv.includes('--observe') && process.env.HIVE_GUARD_ACT !== '0'
const PUBLISH_EVERY_MS = 5_000

const checkSummary = compileCheck(PollenReported.schema, 'pollen')
const checkBook = compileCheck(RulesPublished.schema, 'rule book')

const nc = await connectBus({
  servers: process.env.NATS_URL ?? '127.0.0.1:4222',
  name: 'hive-guard',
  user: process.env.NATS_USER ?? 'hive-guard',
  pass: process.env.NATS_PASSWORD ?? 'hive-guard-dev',
})
log(`connected to NATS; ${act ? 'sets light rules on the doors' : 'observes only, sets no rule'}`)

const guard = createGuard({ act })
/** Each app's rules now. */
const books = new Map<string, Map<string, GuardRule>>()

const appsOf = () => {
  try {
    const config = parseYaml(readFileSync(join(root, 'hive.config.yaml'), 'utf8')) as { apps?: Record<string, unknown> }
    return Object.keys(config.apps ?? {})
  } catch {
    return []
  }
}

// The tables the guard sent before it stopped: rules hold across its restart, until their own end.
try {
  const jsm = await jetstreamManager(nc)
  for (const app of appsOf()) {
    const message = await jsm.streams.getMessage(VITALS_STREAM, { last_by_subj: rulesTopic(app) }).catch(() => null)
    if (!message) continue
    const event = message.json() as unknown
    if (checkBook(event)) continue
    const { data } = event as { data: { app: string; rules: GuardRule[] } }
    const live = data.rules.filter((rule) => Date.parse(rule.until) > Date.now())
    books.set(app, new Map(live.map((rule) => [rule.id, rule])))
    live.forEach(guard.remember)
    if (live.length) log(`${app}: ${live.length} rule(s) read back from before the restart`)
  }
} catch (error) {
  log(`could not read the last rule tables back: ${(error as Error).message}`)
}

const perimeter = createPerimeter({ dir: process.env.HIVE_PERIMETER_DIR ?? join(root, '.hive', 'perimeter'), log })
const followPerimeter = () => perimeter.follow([...books.values()].flatMap((book) => [...book.values()]))

const publishBook = (app: string) => {
  const rules = [...(books.get(app)?.values() ?? [])]
  try {
    nc.publish(rulesTopic(app), JSON.stringify(RulesPublished.create({ app, rules, ts: new Date().toISOString() }, { source })))
  } catch (error) {
    log(`${app}: rule table not sent: ${(error as Error).message}`)
  }
}

const audit = <T>(what: string, sent: Promise<T>) => void sent.catch((error: Error) => log(`${what} not recorded: ${error.message}`))

const sweep = () => {
  const now = Date.now()
  for (const [app, rules] of books) {
    let changed = false
    for (const rule of rules.values()) {
      if (Date.parse(rule.until) > now) continue
      rules.delete(rule.id)
      guard.forget(rule)
      changed = true
      log(`${app}: rule ${rule.id} on ${rule.key} ended`)
      audit('rule end', publishEvent(nc, GuardRuleCleared, GuardRuleCleared.create({ id: rule.id, app, reason: 'истёк срок правила', by: 'guard' }, { source, subject: `rule:${rule.id}` })))
    }
    if (changed) publishBook(app)
  }
}

let heard = 0
const subscription = nc.subscribe('hive.sys.pollen.>', {
  callback: (error, message) => {
    if (error) return
    let event: unknown
    try {
      event = message.json()
    } catch {
      return
    }
    if (checkSummary(event)) return
    heard += 1
    const { data: summary } = event as { data: Parameters<typeof guard.read>[0] }
    const { anomalies, rules } = guard.read(summary)
    for (const anomaly of anomalies) {
      log(`${anomaly.app}.${anomaly.cell}: ${anomaly.kind}: ${anomaly.explanation}${anomaly.rule ? ` (rule ${anomaly.rule})` : ''}`)
      audit('anomaly', publishEvent(nc, GuardAnomalyRaised, GuardAnomalyRaised.create(anomaly, { source, subject: `anomaly:${anomaly.id}` })))
    }
    const touched = new Set<string>()
    for (const rule of rules) {
      let book = books.get(rule.app)
      if (!book) books.set(rule.app, (book = new Map()))
      book.set(rule.id, rule)
      touched.add(rule.app)
      log(`${rule.app}: rule ${rule.id}: ${rule.action} ${rule.key}${rule.perSecond ? ` to ${rule.perSecond}/s` : ''} until ${rule.until.slice(11, 19)}`)
      audit('rule', publishEvent(nc, GuardRuleSet, GuardRuleSet.create(rule, { source, subject: `rule:${rule.id}` })))
    }
    for (const app of touched) publishBook(app)
    if (touched.size) followPerimeter()
  },
})

followPerimeter()
const timer = setInterval(() => {
  sweep()
  followPerimeter()
  for (const app of new Set([...books.keys(), ...appsOf()])) publishBook(app)
}, PUBLISH_EVERY_MS)

const quiet = setInterval(() => {
  if (heard === 0) log('no pollen in the last minute: are the doors and cells running?')
  heard = 0
}, 60_000)

const stop = async () => {
  clearInterval(timer)
  clearInterval(quiet)
  subscription.unsubscribe()
  await nc.drain().catch(() => undefined)
  process.exit(0)
}
process.once('SIGTERM', () => void stop())
process.once('SIGINT', () => void stop())
