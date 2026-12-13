import { cellName, type CellManifest } from '@hive/contracts'
import { natsUserBlock } from '@hive/cell-kit'

/**
 * Builds infra/nats/nats.conf. Cell users and their permissions are generated from the manifests,
 * never written by hand, so a cell's rights on the bus are exactly what its manifest declares.
 * Passwords here are for local development only; a deployment gives each cell its own credentials.
 */

const READ_STREAMS = ['HIVE_SYS', 'HIVE_VITALS', 'HIVE_STORAGE']

/** The JetStream API calls an ordered consumer needs on the streams it reads. */
const readerApi = ['$JS.API.INFO', ...READ_STREAMS.flatMap((stream) => [
  `$JS.API.STREAM.INFO.${stream}`,
  `$JS.API.CONSUMER.CREATE.${stream}`,
  `$JS.API.CONSUMER.CREATE.${stream}.>`,
  `$JS.API.CONSUMER.INFO.${stream}.>`,
  `$JS.API.CONSUMER.DELETE.${stream}.>`,
  `$JS.API.CONSUMER.MSG.NEXT.${stream}.>`,
])]

const userBlock = (comment: string, user: string, password: string, publish: string[], subscribe: string[] = []) => {
  const list = (items: string[]) => items.map((item) => `            ${JSON.stringify(item)}`).join(',\n')
  return [
    `      # ${comment}`,
    `      {`,
    `        user: ${JSON.stringify(user)}, password: ${JSON.stringify(password)}`,
    `        permissions: {`,
    `          publish: { allow: [\n${list(publish)}\n          ] }`,
    `          subscribe: { allow: [\n${list(['_INBOX.>', ...subscribe])}\n          ] }`,
    `        }`,
    `      }`,
  ].join('\n')
}

/**
 * The live hive.stream reads registrations and signal vectors through ordered consumers. It may publish
 * one thing: a person's decision on a class C plan, made in a console allowed to control the hive.
 */
export const STREAM_PUBLISHES = ['hive.sys.plan.human', 'hive.sys.backup.request']
const streamReaderBlock = (password: string) =>
  userBlock("hive-stream: the live dashboard feed; reads, and passes on a person's decision", 'hive-stream', password, [...readerApi, ...STREAM_PUBLISHES])

/**
 * The queen reads what hive.stream reads, and may publish exactly four things: her election lease,
 * her heartbeat, the homeostasis step and proposed plans. She cannot approve, apply or touch an
 * application's topics: the quorum and the orchestrator do that.
 */
export const QUEEN_PUBLISHES = ['hive.sys.queen.lease', 'hive.sys.queen.heartbeat', 'hive.sys.homeostasis.step', 'hive.sys.plan.proposed']
const queenBlock = (password: string) =>
  userBlock('hive-queen: proposes, never executes', 'hive-queen', password, [
    ...readerApi,
    // reading the current election lease
    '$JS.API.STREAM.INFO.HIVE_QUEEN',
    '$JS.API.STREAM.MSG.GET.HIVE_QUEEN',
    '$JS.API.DIRECT.GET.HIVE_QUEEN',
    '$JS.API.DIRECT.GET.HIVE_QUEEN.>',
    ...QUEEN_PUBLISHES,
  ])

/** The quorum reads what hive.stream reads, and may publish only its votes, verdicts, canary requests, forecast checks and requests to undo a plan. */
export const QUORUM_PUBLISHES = ['hive.sys.plan.voted', 'hive.sys.plan.approved', 'hive.sys.plan.rejected', 'hive.sys.plan.canary', 'hive.sys.plan.verified', 'hive.sys.plan.revert']
const quorumBlock = (password: string) => userBlock('hive-quorum: votes and verdicts, never executes', 'hive-quorum', password, [...readerApi, ...QUORUM_PUBLISHES])

/** The orchestrator acts only on approvals, canary and revert requests it reads, and may publish only what it did and each cell's routing. */
export const ORCHESTRATOR_PUBLISHES = ['hive.sys.plan.applied', 'hive.sys.plan.canary-started', 'hive.sys.plan.trialed', 'hive.sys.plan.reverted', 'hive.sys.routing.>']
/** The entrance's doors' pollen tells it what a cache plan's trial served from the cache (ADR-0010). */
export const ORCHESTRATOR_SUBSCRIBES = ['hive.sys.pollen.>']
const orchestratorBlock = (password: string) =>
  userBlock('hive-orchestrator: applies approved plans, cannot approve them', 'hive-orchestrator', password, [...readerApi, ...ORCHESTRATOR_PUBLISHES], ORCHESTRATOR_SUBSCRIBES)

/**
 * The guard (ADR-0010) reads pollen and may publish only its anomalies, its rules' audit and the rule
 * tables the doors apply. It reads back its own last tables when it starts.
 */
export const GUARD_PUBLISHES = ['hive.sys.guard.>', 'hive.sys.rules.>']
export const GUARD_SUBSCRIBES = ['hive.sys.pollen.>']
const guardBlock = (password: string) =>
  userBlock('hive-guard: reads pollen, sets targeted rules on the doors', 'hive-guard', password, ['$JS.API.INFO', '$JS.API.STREAM.MSG.GET.HIVE_VITALS', ...GUARD_PUBLISHES], GUARD_SUBSCRIBES)

/** The storage collector reads Postgres, not the bus, and may publish only its snapshots. */
export const COLLECTOR_PUBLISHES = ['hive.sys.storage.snapshot.>']
const collectorBlock = (password: string) => userBlock('hive-collector: storage snapshots, nothing else', 'hive-collector', password, ['$JS.API.INFO', ...COLLECTOR_PUBLISHES])

/**
 * The keeper (backups, slice 3) reads its own drill history and takes requests from the console; it may
 * publish only the state of the backups and its drills. It never touches an application's topics.
 */
export const KEEPER_PUBLISHES = ['hive.sys.backup.state', 'hive.sys.backup.drill']
export const KEEPER_SUBSCRIBES = ['hive.sys.backup.request']
const keeperBlock = (password: string) =>
  userBlock('hive-keeper: backups and restore drills', 'hive-keeper', password, [...readerApi, ...KEEPER_PUBLISHES], KEEPER_SUBSCRIBES)

/**
 * The entrance asks cells' server functions on behalf of frontends; it may publish those requests and
 * nothing else. The cell's own permissions decide which of them it hears.
 */
/** Server functions for frontends, who comes to each app (hive.sys.entrance.clients.<app>), and each app's use of its one quota. */
export const ENTRANCE_PUBLISHES = ['hive.call.>', 'hive.sys.entrance.>', 'hive.sys.pollen.>', 'hive.sys.quota.usage.>']
/** The direct path (ADR-0010): each cell's routing from the orchestrator, the guard's rules. */
export const ENTRANCE_SUBSCRIBES = ['hive.sys.routing.>', 'hive.sys.rules.>']
const entranceBlock = (password: string) =>
  userBlock('hive-entrance: server functions for frontends, the direct path to cells, its report on clients', 'hive-entrance', password, ENTRANCE_PUBLISHES, ENTRANCE_SUBSCRIBES)

/** The server's JetStream storage (the jetstream block below); the apps' limits are split from it. */
export const SERVER_JETSTREAM = { memoryMb: 256, fileMb: 2048 } as const
/** Half of the disk is the apps', the rest the hive's own streams (a year of audited system topics). */
const APPS_FILE_SHARE = 0.5
export const APP_BUS = { minFileMb: 32, maxFileMb: 1024, memoryMb: 4, streams: 4, consumers: 64 } as const

/** The NATS account of an app: APP_LETOK. Its topics are invisible to every other account. */
export const accountName = (app: string) => `APP_${app.toUpperCase().replaceAll('-', '_')}`
/** The user `hive up` creates the app's stream with, inside its account. */
export const appAdmin = (app: string) => `admin-${app}`

export type BusBudget = { perApp: Record<string, { fileMb: number; memoryMb: number }>; problems: string[] }

/**
 * Each app's JetStream limits: an equal share of the apps' half of the disk, between minFileMb and
 * maxFileMb, and a little memory (apps keep their events on disk). Thirty apps get 34 MB each; one
 * project's burst fills its own account and is refused there, while its neighbours keep writing.
 */
export const busBudget = (apps: string[]): BusBudget => {
  const share = apps.length ? Math.floor((SERVER_JETSTREAM.fileMb * APPS_FILE_SHARE) / apps.length) : APP_BUS.maxFileMb
  const fileMb = Math.min(APP_BUS.maxFileMb, Math.max(APP_BUS.minFileMb, share))
  const perApp = Object.fromEntries(apps.map((app) => [app, { fileMb, memoryMb: APP_BUS.memoryMb }]))
  const problems: string[] = []
  if (fileMb * apps.length > SERVER_JETSTREAM.fileMb * APPS_FILE_SHARE) problems.push(`${apps.length} apps need ${fileMb * apps.length} MB of JetStream disk, above the ${SERVER_JETSTREAM.fileMb * APPS_FILE_SHARE} MB their half allows: raise max_file_store`)
  if (APP_BUS.memoryMb * apps.length > SERVER_JETSTREAM.memoryMb / 2) problems.push(`${apps.length} apps need ${APP_BUS.memoryMb * apps.length} MB of JetStream memory, above half of max_memory_store`)
  return { perApp, problems }
}

/**
 * What crosses between an app's account and HIVE, and nothing else:
 * - into HIVE, as services (a JetStream publish waits for the stream's ack, and only a service import
 *   carries the reply back): the cell's registration, and the app's own vitals, never another app's;
 * - into the app, as streams: the hive's threat level and winter;
 * - from HIVE into the app, as a service: the entrance asking the app's server functions.
 * Signals and dead letters stay inside the app's account: signals concern its own cells, dead letters
 * are kept in its own HIVE_DLQ and count against its own quota.
 */
export const appToHive = (app: string) => ['hive.sys.cell.register', `hive.sys.cell.vitals.${app}.>`, `hive.sys.pollen.${app}.>`]
export const HIVE_TO_APPS = ['hive.sys.threat.level', 'hive.sys.winter.>']
export const callsOf = (app: string) => `hive.call.${app}.>`

/**
 * The accounts and the imports between them, one line each (`APP_LETOK service HIVE hive.sys.cell.register`),
 * as the monitoring endpoint /accountz reports them. NATS reloads users on SIGHUP, but a new account or a
 * changed import does not carry JetStream's replies after a reload: `hive up` restarts NATS instead
 * whenever these differ from what the running server has.
 */
export const accountLayout = (apps: string[]) =>
  [
    'HIVE',
    ...apps.map((app) => `HIVE service ${accountName(app)} ${callsOf(app)}`),
    ...apps.flatMap((app) => [
      accountName(app),
      ...appToHive(app).map((subject) => `${accountName(app)} service HIVE ${subject}`),
      ...HIVE_TO_APPS.map((subject) => `${accountName(app)} stream HIVE ${subject}`),
    ]),
  ].sort()

export const appsOf =(manifests: Pick<CellManifest, 'app'>[]) => [...new Set(manifests.map((manifest) => manifest.app))].sort()

const appAccount = (app: string, manifests: CellManifest[], devPassword: (manifest: CellManifest) => string, limits: { fileMb: number; memoryMb: number }) => `  # ${app}: its cells, its HIVE_APP and HIVE_DLQ streams, its own JetStream limits. No other app sees in.
  ${accountName(app)} {
    jetstream { max_mem: ${limits.memoryMb}M, max_file: ${limits.fileMb}M, max_streams: ${APP_BUS.streams}, max_consumers: ${APP_BUS.consumers} }
    users: [
      # creates the app's streams (npm run hive -- up)
      { user: ${JSON.stringify(appAdmin(app))}, password: ${JSON.stringify(`${appAdmin(app)}-dev`)} }

${manifests
  .filter((manifest) => manifest.app === app)
  .map((manifest) => natsUserBlock(manifest, devPassword(manifest)))
  .join('\n\n')}
    ]
    exports: [
      { service: ${JSON.stringify(callsOf(app))}, accounts: [HIVE] }
    ]
    imports: [
${[
  ...appToHive(app).map((subject) => `      { service: { account: HIVE, subject: ${JSON.stringify(subject)} } }`),
  ...HIVE_TO_APPS.map((subject) => `      { stream: { account: HIVE, subject: ${JSON.stringify(subject)} } }`),
].join('\n')}
    ]
  }`

export const renderNatsConfig = (manifests: CellManifest[], devPassword = (manifest: CellManifest) => `${manifest.app}-${cellName(manifest)}-dev`) => {
  const apps = appsOf(manifests)
  const budget = busBudget(apps)
  const accounts = apps.map(accountName).join(', ')
  const crossing = apps.length
    ? `
    exports: [
      { service: "hive.sys.cell.register", accounts: [${accounts}] }
${apps.flatMap((app) => appToHive(app).filter((subject) => subject.includes(`.${app}.`)).map((subject) => `      { service: ${JSON.stringify(subject)}, accounts: [${accountName(app)}] }`)).join('\n')}
${HIVE_TO_APPS.map((subject) => `      { stream: ${JSON.stringify(subject)}, accounts: [${accounts}] }`).join('\n')}
    ]
    imports: [
${apps.map((app) => `      { service: { account: ${accountName(app)}, subject: ${JSON.stringify(callsOf(app))} } }`).join('\n')}
    ]`
    : ''
  return `# GENERATED by \`npm run hive -- nats-config\` from the cell manifests. Do not edit by hand.
#
# NATS with JetStream, an account per app. Every cell connects as its own user and may publish only
# its own topics (app.<app>.<cell>.*, hive.sig.*.<app>.<cell>, its registration and vitals), inside
# its app's account: another app's cells cannot see them at all. Each app account has its own JetStream
# limits and its own HIVE_APP and HIVE_DLQ streams. The hive's services live in HIVE; an app account
# hands it registrations and its own vitals, answers its server-function calls, and hears from it only
# the threat level and winter. Streams are created by the admin users (npm run hive -- up), not by cells.
# Development passwords only.
server_name: hive-dev
listen: 0.0.0.0:4222
http: 0.0.0.0:8222
max_payload: 1MB

jetstream {
  store_dir: /data
  max_memory_store: ${SERVER_JETSTREAM.memoryMb}MB
  max_file_store: ${SERVER_JETSTREAM.fileMb / 1024}GB
}

accounts {
${apps.map((app) => appAccount(app, manifests, devPassword, budget.perApp[app]!)).join('\n\n')}

  # The hive's own services and streams.
  HIVE {
    jetstream: enabled
    users: [
      { user: admin, password: admin-dev }

${streamReaderBlock('hive-stream-dev')}

${queenBlock('hive-queen-dev')}

${quorumBlock('hive-quorum-dev')}

${orchestratorBlock('hive-orchestrator-dev')}

${collectorBlock('hive-collector-dev')}

${keeperBlock('hive-keeper-dev')}

${entranceBlock('hive-entrance-dev')}

${guardBlock('hive-guard-dev')}
    ]${crossing}
  }
}
`
}
