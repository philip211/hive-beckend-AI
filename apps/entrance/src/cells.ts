import type { IncomingMessage, ServerResponse } from 'node:http'
import { CellRouting, POLLEN_EVERY_MS, RoutingPublished, RulesPublished, type HiveConfig, type PollenSummary } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { publishPollen } from '@hive/cell-kit'
import { createAdmission, createDoor, createRuleTable, type Admission, type Door } from '@hive/door'
import type { NatsConnection } from '@nats-io/transport-node'
import { createQuota, type Quota } from './quota.ts'
import { timed } from './stalls.ts'

/**
 * The direct path (ADR-0010, stage 3): a cell's HTTP served by the entrance, with the orchestrator out of
 * the path. GET /v1/cells/letok/orders/orders/3f0c… goes to an instance of letok's orders cell as
 * GET /orders/3f0c….
 *
 * The orchestrator says where each cell's instances are (hive.sys.routing.<app>.<cell>, on each change and
 * every 5 s); the entrance keeps a door per cell (@hive/door) built from it: the pollen marker, the guard's
 * targeted rules (hive.sys.rules.<app>), the app's rpsApp, the cache the routing names (a plan's or the
 * pressure ladder's) and a fuse of its own that keeps the cell's SLO. If the orchestrator goes quiet, the
 * last table is kept: the instances it named keep being served.
 *
 * Like a cell's front, the path is the cell's own public HTTP: no token, the caller's key is what it states
 * in x-hive-key, or its address. The data capability with its tokens and rules stays at /v1/data.
 */

export const CELLS_PATH = '/v1/cells/'

type Entry = { cellId: string; door: Door; admission: Admission; sloMs: number; cache: Map<string, number>; at: number }

export type CellPath = {
  /** Serves the request if it is for the direct path; false if it is not. */
  handle: (request: IncomingMessage, response: ServerResponse, path: string) => boolean
  /**
   * True if the guard blocked this address (a rule on ip:<address>): the entrance drops its connection as
   * soon as it opens, before reading the request. Loopback never: behind a proxy everyone comes from it.
   */
  blocked: (address: string | undefined) => boolean
  /** The cells the entrance can serve now and how old each table is. */
  health: () => Record<string, { instances: number; ageS: number }>
  close: () => void
}

export type CellPathOptions = {
  /** The bus once it is up; null while NATS is away. */
  connection: () => NatsConnection | null
  config: () => Pick<HiveConfig, 'apps'>
  secret: string
  log: (line: string) => void
  /** The app's one quota, shared with /v1/data; its own if not given. */
  quota?: Quota
  /** Where each window's pollen goes: the bus by default; the entrance's primary process when it runs in several. */
  publish?: (summary: PollenSummary) => void
  now?: () => number
}

const checkRouting = compileCheck(RoutingPublished.schema, 'routing')
const checkBook = compileCheck(RulesPublished.schema, 'rule book')
const PART = /^[a-z][a-z0-9-]*$/
const LOOPBACK = /^(127\.|::1$|::ffff:127\.)/

export const createCellPath = ({ connection, config, secret, log, quota = createQuota(), publish, now = () => Date.now() }: CellPathOptions): CellPath => {
  const entries = new Map<string, Entry>()
  const rules = createRuleTable(now)
  /** Addresses blocked by the guard, with when each block ends; rebuilt from every app's table on each one. */
  let blockedUntil = new Map<string, number>()
  const books = new Set<string>()
  const rebuildBlocks = () => {
    const next = new Map<string, number>()
    for (const app of books) {
      for (const rule of rules.list(app)) {
        if (rule.action !== 'block' || !rule.key.startsWith('ip:')) continue
        const address = rule.key.slice(3)
        if (LOOPBACK.test(address)) continue
        next.set(address, Math.max(next.get(address) ?? 0, Date.parse(rule.until)))
      }
    }
    blockedUntil = next
  }
  /** rpsApp: the app's one quota, the same bucket /v1/data takes from. */
  const admit = (app: string) => {
    const rate = config().apps[app]?.quotas?.rpsApp
    return rate ? quota.take(app, rate) : true
  }

  const apply = (table: CellRouting) => {
    const id = `${table.app}.${table.cell}`
    let entry = entries.get(id)
    if (!entry) {
      const admission = createAdmission({ sloMs: table.sloMs })
      const door = createDoor({
        app: table.app,
        cell: table.cell,
        name: table.cell,
        from: 'entrance',
        sloMs: table.sloMs,
        admit: () => admit(table.app),
        admission,
        secret,
        rules,
      })
      entries.set(id, (entry = { cellId: table.cellId, door, admission, sloMs: table.sloMs, cache: new Map(), at: now() }))
      log(`cells: ${id} served directly at ${CELLS_PATH}${table.app}/${table.cell}/, ${table.instances.length} instance(s)`)
    }
    entry.at = now()
    entry.door.route(table.instances, table.canary)
    entry.door.setSlo(table.sloMs)
    entry.sloMs = table.sloMs
    // the routes the orchestrator caches now: a change reaches the door's cache, the same route left as it is
    const next = new Map(table.cache.map((cached) => [cached.route, cached.ttlSeconds]))
    for (const [route, ttl] of next) if (entry.cache.get(route) !== ttl) entry.door.cache(route, ttl)
    for (const route of entry.cache.keys()) if (!next.has(route)) entry.door.cache(route, 0)
    entry.cache = next
  }

  let subscribed: NatsConnection | null = null
  const subscribe = () => {
    const nc = connection()
    if (!nc || nc === subscribed) return
    subscribed = nc
    nc.subscribe('hive.sys.routing.>', {
      callback: (error, message) => {
        if (error) return
        try {
          const event = message.json() as { data: CellRouting }
          if (!checkRouting(event)) apply(event.data)
        } catch {
          // a table that does not parse is not one: the last one holds
        }
      },
    })
    nc.subscribe('hive.sys.rules.>', {
      callback: (error, message) => {
        if (error) return
        try {
          const event = message.json() as { data: Parameters<typeof rules.set>[0] }
          if (checkBook(event)) return
          rules.set(event.data)
          books.add(event.data.app)
          rebuildBlocks()
        } catch {
          // the last table holds
        }
      },
    })
    log('cells: listening for routing and the guard’s rules')
  }
  subscribe()
  const busTimer = setInterval(timed('cells subscribe', subscribe), 1_000)
  busTimer.unref()
  const pollenTimer = setInterval(timed('cells pollen', () => {
    const nc = connection()
    for (const entry of entries.values()) {
      const summary = entry.door.takePollen()
      // turned away to keep the cell's SLO: it goes into the app's usage report, the queen's sign the cell needs capacity
      const shed = summary?.lines.reduce((sum, line) => sum + line.shed, 0) ?? 0
      if (shed > 0) {
        quota.shed(entry.cellId, shed)
        const { limit, lastP95Ms } = entry.admission.state()
        log(`cells: ${entry.cellId}: ${shed} request(s) answered 503 in ${POLLEN_EVERY_MS / 1000} s, a queue past half its SLO of ${entry.sloMs} ms: ${limit} at once${lastP95Ms === null ? '' : `, p95 of those let in ${Math.round(lastP95Ms)} ms`}`)
      }
      if (!summary) continue
      if (publish) publish(summary)
      else publishPollen(nc, summary, 'cell://_system/entrance/cells')
    }
  }), POLLEN_EVERY_MS)
  pollenTimer.unref()

  const refuse = (response: ServerResponse, status: number, message: string) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    response.end(JSON.stringify({ error: status === 404 ? 'not_found' : 'unavailable', message }))
  }

  return {
    handle: (request, response, path) => {
      if (!path.startsWith(CELLS_PATH)) return false
      const [app = '', cell = '', ...rest] = path.slice(CELLS_PATH.length).split('/')
      if (!PART.test(app) || !PART.test(cell)) {
        refuse(response, 404, `нет такой соты: ${app}/${cell}`)
        return true
      }
      const entry = entries.get(`${app}.${cell}`)
      if (!entry) {
        request.resume()
        refuse(response, config().apps[app] ? 503 : 404, config().apps[app] ? `сота ${app}/${cell} ещё не прислала, где её экземпляры` : `нет такого приложения: ${app}`)
        return true
      }
      const query = (request.url ?? '').indexOf('?')
      entry.door.pass(request, response, `/${rest.join('/')}${query >= 0 ? (request.url ?? '').slice(query) : ''}`)
      return true
    },
    blocked: (address) => {
      if (!address || blockedUntil.size === 0) return false
      const until = blockedUntil.get(address)
      return until !== undefined && until > now()
    },
    health: () => Object.fromEntries([...entries].map(([id, entry]) => [id, { instances: entry.door.targets().instances.length, ageS: Math.round((now() - entry.at) / 1000) }])),
    close: () => {
      clearInterval(busTimer)
      clearInterval(pollenTimer)
    },
  }
}
