/**
 * The local hive in one command.
 *
 *   npm run hive -- install  check the machine, then start the services one by one (--check, --domain, --json, --quiet)
 *   npm run hive -- up       start Postgres, PgBouncer and NATS and create the streams
 *   npm run hive -- dev      the same, then the queen, the quorum, the orchestrator, the collector and the keeper; the orchestrator runs
 *                            every cell behind its own port and rolls a new build through on change; --no-watch runs
 *                            them without node --watch and without rolling builds, for load runs (npm run loadtest)
 *   npm run hive -- status   containers, streams and consumers
 *   npm run hive -- down     stop everything (add -v to drop the data)
 *   npm run hive -- config   check hive.config.yaml against its schema and rules
 *   npm run hive -- infra-config  regenerate nats.conf, init.sql and the PgBouncer files from the cell manifests;
 *                                 a running NATS or PgBouncer is made to read what changed (SIGHUP, or a NATS restart)
 *   npm run hive -- scan <path> [--json]  read a frontend and propose its backend as a diff (changes nothing)
 *   npm run hive -- codegen <app> [--out <file>]  typed client for the app's frontend, from its collections
 *   npm run hive -- app create <id> [--title, --platform, --domain, --scan <folder>]  a new app's entry in hive.config.yaml
 *   npm run hive -- backup list            the base backups in the storage and the earliest moment to restore
 *   npm run hive -- backup now | drill     ask the keeper for a backup or a restore drill now
 *   npm run hive -- backup restore [--to <ISO> | --backup <name>] [--yes]
 *                                          replace the live data with that moment (a safety backup first)
 */
import { appStreams, connectBus, createPool, ensureStreams, publishEvent, SYSTEM_STREAMS } from '@hive/cell-kit'
import { manifest as orders } from '@hive/cell-orders/manifest'
import { manifest as receipts } from '@hive/cell-receipts/manifest'
import { BackupRequested, compatibilityReport, configProblems, describeBreak, HiveConfig, manifestProblems, type ClientVersion, type ContractDeclaration } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { renderClient } from '@hive/data'
import { contractDeclaration, contractHash, hashDeclaration } from '@hive/entrance/contract'
import { listBackups } from '@hive/keeper/jobs'
import { restoreInPlace } from '@hive/keeper/restore'
import { buildPlan, formatPlan, scanProject } from '@hive/scan'
import { APP_ID, appIdFrom, CONFIG_PLATFORM, configEntry, entryYaml, newDevKey, sdkSnippet, type WizardPlatform } from '@hive/scan/entry'
import { jetstreamManager } from '@nats-io/jetstream'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parse } from 'yaml'
import { ensureBackupEnv, ensureFilesEnv, FILES_BUCKET, filesPolicy } from './backupKeys.ts'
import { blocking, evaluate, formatCheck, gatherFacts, hexProgress, SERVICES } from './install.ts'
import { accountLayout, accountName, appAdmin, appsOf, busBudget, renderNatsConfig } from './natsConfig.ts'
import { connectionBudget, POSTGRES_MAX_CONNECTIONS, renderPgbouncerIni, renderPgbouncerUsers, renderPostgresInit, renderSystemSql, SYSTEM_DATABASE } from './postgresConfig.ts'

/** Every cell of this repository; NATS users, Postgres roles, schemas and databases are generated from these. */
const MANIFESTS = [orders, receipts]

const root = join(import.meta.dirname, '..')
const compose = ['compose', '-f', join(root, 'infra', 'docker-compose.yml')]
const NATS_ADMIN = { servers: process.env.NATS_URL ?? '127.0.0.1:4222', name: 'hive-cli', user: 'admin', pass: process.env.NATS_ADMIN_PASSWORD ?? 'admin-dev' }

/** Apps that declare collections: they get a data role and schema (postgresConfig.ts). */
const readHiveConfig = () => parse(readFileSync(join(root, 'hive.config.yaml'), 'utf8')) as HiveConfig
const dataApps = (config: HiveConfig = readHiveConfig()) => Object.entries(config.apps).flatMap(([name, app]) => (app.data || app.files ? [name] : []))

/** The apps' share of Postgres connections, from their quotas. */
const budgetOf = (config: HiveConfig) =>
  connectionBudget(Object.entries(config.apps).map(([name, app]) => ({ name, rpsApp: app.quotas.rpsApp, ...(app.quotas.dbConnections === undefined ? {} : { dbConnections: app.quotas.dbConnections }) })))

type Derived = { dataApps: string[]; budget: Record<string, number> }
const derive = (config: HiveConfig | null): Derived => (config ? { dataApps: dataApps(config), budget: budgetOf(config).perApp } : { dataApps: [], budget: {} })

/** Infrastructure files derived from the manifests and the apps' declarations: never edited by hand, checked by `config`. */
const GENERATED: { path: string[]; render: (manifests: typeof MANIFESTS, derived: Derived) => string }[] = [
  { path: ['infra', 'nats', 'nats.conf'], render: (manifests) => renderNatsConfig(manifests) },
  { path: ['infra', 'postgres', 'init.sql'], render: (manifests) => renderPostgresInit(manifests) },
  { path: ['infra', 'postgres', 'system.sql'], render: (manifests, { dataApps }) => renderSystemSql(manifests, dataApps) },
  { path: ['infra', 'pgbouncer', 'pgbouncer.ini'], render: (manifests, { dataApps, budget }) => renderPgbouncerIni(manifests, dataApps, budget) },
  { path: ['infra', 'pgbouncer', 'userlist.txt'], render: (manifests, { dataApps }) => renderPgbouncerUsers(manifests, dataApps) },
]

/**
 * No shell: arguments go as they are, so a path with a space (C:\Users\…\hive beckend) stays one
 * argument. Every command here is a real executable (docker, this node), so none needs one.
 */
const run = (command: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit' })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} exited with ${code}`))))
  })

/** Like run, with a file fed to the command's standard input (psql inside the container cannot read the repository). */
const runWithInput = (command: string, args: string[], inputPath: string) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: ['pipe', 'inherit', 'inherit'] })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} exited with ${code}`))))
    child.stdin.end(readFileSync(inputPath))
  })

const withBus = async <Result>(work: (nc: Awaited<ReturnType<typeof connectBus>>) => Promise<Result>, as: typeof NATS_ADMIN = NATS_ADMIN) => {
  const nc = await connectBus(as)
  try {
    return await work(nc)
  } finally {
    await nc.drain()
  }
}

const BACKUP_ENV = join(root, 'infra', '.env.backup')
const BACKUP_BUCKET = 'hive-backups'

const FILES_ENV = join(root, 'infra', '.env.files')

/** The backup keys exist before any container that reads them starts; an existing file is kept. */
const prepareBackupKeys = (say: (text: string) => void = console.log) => {
  const { created, missing } = ensureBackupEnv(BACKUP_ENV)
  if (created) say(`backup keys generated: ${BACKUP_ENV}\n  keep a copy away from this machine: without it the backups cannot be read`)
  if (missing.length) throw new Error(`${BACKUP_ENV} lacks ${missing.join(', ')}: add them or move the file away to generate new keys (old backups stay unreadable without the old ones)`)
  const files = ensureFilesEnv(FILES_ENV)
  if (files.created) say(`files storage account generated: ${FILES_ENV}`)
  if (files.missing.length) throw new Error(`${FILES_ENV} lacks ${files.missing.join(', ')}: add them or delete the file to generate a new account`)
}

/**
 * The buckets, created once MinIO answers (mc in a throw-away container on the hive's network): the
 * backups', and the files' with a user of its own whose policy reaches only that bucket.
 */
const bucketCommand = (): [string, string[]] => [
  'docker',
  [
    'run', '--rm', '--network', 'hive_default', '--env-file', BACKUP_ENV, '--env-file', FILES_ENV, '--env', `FILES_POLICY=${filesPolicy()}`, '--entrypoint', 'sh', 'quay.io/minio/mc:latest', '-c',
    [
      'set -e',
      'for i in $(seq 30); do mc alias set local http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null 2>&1 && break; sleep 1; done',
      `mc mb --ignore-existing --quiet local/${BACKUP_BUCKET}`,
      `mc mb --ignore-existing --quiet local/${FILES_BUCKET}`,
      'printf "%s" "$FILES_POLICY" > /tmp/files-policy.json',
      'mc admin policy create local hive-files /tmp/files-policy.json >/dev/null',
      'mc admin user add local "$HIVE_FILES_ACCESS_KEY" "$HIVE_FILES_SECRET_KEY" >/dev/null',
      // Attaching twice is an error in mc; the user having the policy already is the state wanted (no grep in the mc image).
      'mc admin policy attach local hive-files --user "$HIVE_FILES_ACCESS_KEY" >/dev/null 2>&1 || case "$(mc admin user info local "$HIVE_FILES_ACCESS_KEY")" in *hive-files*) ;; *) echo "the files user lacks its policy" >&2; exit 1 ;; esac',
    ].join('; '),
  ],
]
const ensureBucket = () => run(...bucketCommand())

/** The admin of one app's NATS account: only it can create that app's streams. */
const appBusAdmin = (app: string) => ({ ...NATS_ADMIN, name: `hive-cli-${app}`, user: appAdmin(app), pass: process.env.NATS_APP_ADMIN_PASSWORD ?? `${appAdmin(app)}-dev` })

/** Every stream the hive runs: its own in HIVE, and each app's in that app's account, sized to its share. */
const busPlan = () => {
  const apps = appsOf(MANIFESTS)
  const budget = busBudget(apps)
  return [
    { account: 'HIVE', as: NATS_ADMIN, streams: SYSTEM_STREAMS },
    ...apps.map((app) => ({ account: accountName(app), as: appBusAdmin(app), streams: appStreams(budget.perApp[app]!.fileMb) })),
  ]
}
const ensureAllStreams = async () => {
  for (const { as, streams } of busPlan()) await withBus((nc) => ensureStreams(nc, streams), as)
}
const describeStream = (stream: (typeof SYSTEM_STREAMS)[number]) =>
  `${stream.name} (${stream.subjects?.join(', ')}${stream.max_bytes ? `, ${Math.round(stream.max_bytes / 1024 / 1024)} MB` : ''})`

const NATS_MONITOR = process.env.NATS_MONITOR_URL ?? 'http://127.0.0.1:8222'

/** The accounts and imports the running NATS has, in accountLayout's form; null when it does not answer. */
const liveAccountLayout = async () => {
  try {
    const get = async (query: string) => (await fetch(`${NATS_MONITOR}/accountz${query}`, { signal: AbortSignal.timeout(3_000) })).json()
    const { accounts } = (await get('')) as { accounts: string[] }
    const lines: string[] = []
    for (const account of accounts.filter((name) => !name.startsWith('$'))) {
      const { account_detail: detail } = (await get(`?acc=${encodeURIComponent(account)}`)) as { account_detail: { imports?: { type: string; account: string; subject: string }[] } }
      lines.push(account, ...(detail.imports ?? []).filter((entry) => !entry.subject.startsWith('$')).map((entry) => `${account} ${entry.type} ${entry.account} ${entry.subject}`))
    }
    return lines.sort()
  } catch {
    return null
  }
}

/**
 * Makes the running NATS use nats.conf. A change of users only is a SIGHUP, which keeps the in-memory
 * streams (vitals, the queen's lease); a change of accounts or their imports is a restart, because
 * after a reload a new import does not carry JetStream's replies (cells could not register). The
 * in-memory streams are recreated right after, by ensureAllStreams.
 */
const applyNatsConfig = async () => {
  const live = await liveAccountLayout()
  const wanted = accountLayout(appsOf(MANIFESTS))
  if (live && live.join('\n') !== wanted.join('\n')) {
    console.log('NATS accounts changed: restarting NATS (the in-memory streams are recreated next)')
    await run('docker', [...compose, 'restart', 'nats'])
    await run('docker', [...compose, 'up', '-d', '--wait', 'nats'])
    return
  }
  await run('docker', [...compose, 'kill', '-s', 'HUP', 'nats'])
}

const up = async () => {
  prepareBackupKeys()
  await run('docker', [...compose, 'up', '-d', '--wait'])
  await ensureBucket()
  await applyNatsConfig()
  // init.sql only runs on a fresh volume; the system database is created (or left as it is) on every start.
  // Local connections need the password too (scram), so psql takes it from the container's own settings.
  await runWithInput('docker', [...compose, 'exec', '-T', 'postgres', 'sh', '-c', 'PGPASSWORD="$POSTGRES_PASSWORD" PGOPTIONS="-c client_min_messages=warning" psql -q -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -'], join(root, 'infra', 'postgres', 'system.sql'))
  // PgBouncer rereads its ini and userlist on SIGHUP: a new database or role needs no restart.
  await run('docker', [...compose, 'kill', '-s', 'HUP', 'pgbouncer'])
  await ensureAllStreams()
  console.log(`\nhive is up: Postgres 127.0.0.1:5532 (system database ${SYSTEM_DATABASE}), PgBouncer 127.0.0.1:6432, NATS 127.0.0.1:4222 (monitoring http://127.0.0.1:8222), backups to MinIO 127.0.0.1:9120 (console http://127.0.0.1:9121, buckets ${BACKUP_BUCKET} and ${FILES_BUCKET})`)
  for (const { account, streams } of busPlan()) console.log(`streams ready in ${account}: ${streams.map(describeStream).join('; ')}`)
}

const status = async () => {
  await run('docker', [...compose, 'ps'])
  for (const { account, as, streams } of busPlan()) {
    console.log(`${account}:`)
    await withBus(async (nc) => {
      const jsm = await jetstreamManager(nc)
      for (const name of streams.map((stream) => stream.name as string)) {
        const info = await jsm.streams.info(name).catch(() => null)
        if (!info) {
          console.log(`  ${name}: missing (run: npm run hive -- up)`)
          continue
        }
        console.log(`  ${name}: ${info.state.messages} messages, ${Math.round(info.state.bytes / 1024)} KB`)
        for await (const consumer of jsm.consumers.list(name)) {
          console.log(`    ${consumer.name}: ${consumer.num_pending} pending, ${consumer.num_ack_pending} awaiting ack, ${consumer.num_redelivered} redelivered`)
        }
      }
    }, as).catch((error: Error) => console.log(`  not reachable as ${as.user}: ${error.message}`))
  }
}

/**
 * The compatibility guard before a change goes live: the frontend versions that came to each app in the
 * last week (the entrance's sessions in hive_system) against the declaration in the file. A version the
 * file breaks is a warning, not a refusal: removing what nobody uses any more is the contract step of
 * expand/contract. Without the census (Postgres down, an entrance that never ran) it says so and moves on.
 */
const CENSUS_URL = process.env.HIVE_CENSUS_MIGRATE_URL ?? 'postgres://hive-entrance:hive-entrance-dev@127.0.0.1:5532/hive_system'
const WEEK_MS = 7 * 24 * 3_600_000
const checkCompatibility = async (config: HiveConfig) => {
  const pool = createPool(CENSUS_URL, { max: 1, application: 'hive-config' })
  try {
    const { rows } = await pool.query(
      `SELECT s.app, s.platform, s.sdk_version, s.app_version, s.contract_hash, count(*)::int AS sessions, (extract(epoch FROM max(s.last_seen)) * 1000)::float8 AS last_seen, c.declaration
       FROM sessions s LEFT JOIN contracts c ON c.hash = s.contract_hash
       WHERE s.last_seen > to_timestamp($1::float8 / 1000)
       GROUP BY s.app, s.platform, s.sdk_version, s.app_version, s.contract_hash, c.declaration`,
      [Date.now() - WEEK_MS],
    )
    for (const [appId, app] of Object.entries(config.apps)) {
      const mine = rows.filter((row) => row.app === appId)
      if (!mine.length) continue
      const declaration = contractDeclaration(appId, app)
      const declarations = new Map<string, ContractDeclaration>(mine.filter((row) => row.declaration).map((row) => [String(row.contract_hash), row.declaration as ContractDeclaration]))
      const versions: ClientVersion[] = mine.map((row) => ({ platform: row.platform, sdkVersion: row.sdk_version, appVersion: row.app_version, contractHash: row.contract_hash, sessions: row.sessions, active: 0, lastSeen: row.last_seen }))
      const report = compatibilityReport(versions, { hash: hashDeclaration(declaration), declaration }, (hash) => declarations.get(hash))
      const broken = report.filter((client) => client.status === 'breaks')
      for (const client of broken) console.log(`warning: ${appId}: this declaration breaks ${describeBreak(client)}. Expand first: keep what they use until they update.`)
      const unknown = report.filter((client) => client.status === 'unknown').length
      console.log(`compatibility: ${appId}: ${report.length} frontend version(s) in 7 days, ${broken.length ? `${broken.length} broken` : 'none broken'}${unknown ? `, ${unknown} built without codegen (not judged)` : ''}`)
    }
  } catch (error) {
    console.log(`compatibility not checked: the entrance's sessions are not readable (${(error as Error).message.split('\n')[0]})`)
  } finally {
    await pool.end()
  }
}

const checkConfig = async () => {
  const path = join(root, 'hive.config.yaml')
  const config = parse(readFileSync(path, 'utf8')) as HiveConfig
  const problem = compileCheck(HiveConfig, 'config')(config)
  const problems = problem ? [problem] : configProblems(config)
  for (const manifest of MANIFESTS) problems.push(...manifestProblems(manifest).map((text) => `${manifest.id}: ${text}`))
  if (!problem) problems.push(...budgetOf(config).problems)
  problems.push(...busBudget(appsOf(MANIFESTS)).problems)
  // Postgres's ceiling lives in docker-compose.yml, the budget's in postgresConfig.ts: they must agree.
  if (!readFileSync(join(root, 'infra', 'docker-compose.yml'), 'utf8').includes(`max_connections=${POSTGRES_MAX_CONNECTIONS}`)) {
    problems.push(`infra/docker-compose.yml must start Postgres with -c max_connections=${POSTGRES_MAX_CONNECTIONS}, the ceiling the connection budget is split from`)
  }
  for (const { path: parts, render } of GENERATED) {
    if (readFileSync(join(root, ...parts), 'utf8') !== render(MANIFESTS, derive(problem ? null : config))) {
      problems.push(`${parts.join('/')} no longer matches the manifests: run npm run hive -- infra-config`)
    }
  }
  if (problems.length > 0) throw new Error(['hive.config.yaml or a manifest is wrong:', ...problems.map((text) => `- ${text}`)].join('\n'))
  if (process.env.HIVE_COMPAT !== 'off') await checkCompatibility(config)
  console.log(`hive.config.yaml is valid: hive ${config.hive.name}, apps ${Object.keys(config.apps).join(', ')}; ${MANIFESTS.length} cell manifests are sound, ${GENERATED.map(({ path: parts }) => parts.at(-1)).join(', ')} match them`)
}

/** The compose services running now; none if Docker does not answer. */
const runningServices = () =>
  new Promise<Set<string>>((resolve) => {
    const child = spawn('docker', [...compose, 'ps', '--status', 'running', '--services'], { cwd: root })
    let output = ''
    child.stdout?.on('data', (chunk) => (output += chunk))
    child.on('error', () => resolve(new Set()))
    child.on('exit', (code) => resolve(code === 0 ? new Set(output.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)) : new Set()))
  })

/**
 * Writes the generated files, and makes the running services read the ones that changed: a config a
 * person must remember to signal is a config that is silently not in force (NATS kept the old
 * permissions once, and the entrance's usage reports were refused). nats.conf goes through
 * applyNatsConfig (SIGHUP, or a restart when accounts changed, then the streams), the PgBouncer files
 * through SIGHUP. init.sql runs only on a fresh volume; system.sql on the next `up`.
 */
const infraConfig = async () => {
  const derived = derive(readHiveConfig())
  const changed = new Set<string>()
  for (const { path: parts, render } of GENERATED) {
    const file = join(root, ...parts)
    const text = render(MANIFESTS, derived)
    const before = existsSync(file) ? readFileSync(file, 'utf8') : null
    if (before === text) continue
    writeFileSync(file, text)
    changed.add(parts.join('/'))
  }
  console.log(changed.size ? `wrote ${[...changed].join(', ')} for ${MANIFESTS.map((manifest) => manifest.id).join(', ')}` : 'the generated files already match the manifests: nothing written')
  if (changed.size === 0) return
  const running = await runningServices()
  if (changed.has('infra/nats/nats.conf')) {
    if (!running.has('nats')) console.log('NATS is not running: it reads the new nats.conf when it starts')
    else {
      await applyNatsConfig()
      await ensureAllStreams()
      console.log('NATS reads the new nats.conf')
    }
  }
  if (changed.has('infra/pgbouncer/pgbouncer.ini') || changed.has('infra/pgbouncer/userlist.txt')) {
    if (!running.has('pgbouncer')) console.log('PgBouncer is not running: it reads the new files when it starts')
    else {
      await run('docker', [...compose, 'kill', '-s', 'HUP', 'pgbouncer'])
      console.log('PgBouncer reads the new pgbouncer.ini and userlist.txt')
    }
  }
  if (changed.has('infra/postgres/system.sql')) console.log('system.sql changed: npm run hive -- up applies it')
}

/** Reads only: the plan is printed for a person to review, nothing is created. */
const scan = async () => {
  const target = rest.find((arg) => !arg.startsWith('--'))
  if (!target) throw new Error('usage: npm run hive -- scan <path to the frontend> [--json]')
  // npm runs scripts from the repository root; a relative path means the folder the command was typed in.
  const folder = resolve(process.env.INIT_CWD ?? process.cwd(), target)
  const result = scanProject(folder)
  if (result.files === 0) throw new Error(`no .ts, .tsx, .js or .jsx files under ${folder}`)
  const plan = buildPlan(result)
  console.log(rest.includes('--json') ? JSON.stringify({ scan: result, plan }, null, 2) : `${formatPlan(plan)}

${result.files} files read in ${folder}. Nothing was created: this is a proposal.`)
}

/** A typed client for one app's frontend: its rows, the contract hash, a ready createHive (packages/data codegen.ts). */
const codegen = async () => {
  const appId = rest.find((arg) => !arg.startsWith('--') && arg !== option('--out'))
  const config = readHiveConfig()
  const app = appId ? config.apps[appId] : undefined
  if (!appId || !app) throw new Error(`usage: npm run hive -- codegen <app> [--out <file>]; apps: ${Object.keys(config.apps).join(', ')}`)
  const source = renderClient(appId, app, contractHash(appId, app))
  const out = option('--out')
  if (!out) return void process.stdout.write(source)
  const path = resolve(process.env.INIT_CWD ?? process.cwd(), out)
  writeFileSync(path, source)
  console.log(`wrote ${path}: ${Object.keys(app.data?.collections ?? {}).length} collections, contract ${contractHash(appId, app).slice(0, 12)}…`)
}

/** Where the entry of a new app goes: after the last line of the `apps:` block, before the next top-level key and its comments. */
const appsBlockEnd = (lines: string[]) => {
  const start = lines.findIndex((line) => /^apps:\s*(#.*)?$/.test(line))
  if (start === -1) throw new Error('hive.config.yaml has no apps: section')
  let end = lines.findIndex((line, index) => index > start && /^[A-Za-z]/.test(line))
  if (end === -1) end = lines.length
  while (end - 1 > start && /^(#.*)?\s*$/.test(lines[end - 1]!)) end -= 1
  return end
}

/**
 * `hive app create <id>`: the app's entry in hive.config.yaml, the same the console's wizard writes,
 * with small starting quotas. The whole file is checked (schema, rules, the connection budget) before
 * anything is written, and the generated infrastructure follows it.
 */
const appCommand = async () => {
  const [action, ...args] = rest
  const id = args.find((arg, index) => !arg.startsWith('--') && !args[index - 1]?.startsWith('--'))
  const platforms = Object.keys(CONFIG_PLATFORM) as WizardPlatform[]
  const usage = `usage: npm run hive -- app create <id> [--title <name>] [--platform ${platforms.join('|')}] [--domain <host>] [--scan <frontend folder>]`
  if (action !== 'create' || !id) throw new Error(usage)
  if (!APP_ID.test(id)) throw new Error(`"${id}" is not an app id: lowercase latin, digits, - and _, starting with a letter (from a title: ${appIdFrom(id)})`)
  const platform = (option('--platform') ?? 'web') as WizardPlatform
  if (!platforms.includes(platform)) throw new Error(usage)
  const path = join(root, 'hive.config.yaml')
  const text = readFileSync(path, 'utf8')
  const current = parse(text) as HiveConfig
  if (current.apps?.[id]) throw new Error(`apps.${id} is in hive.config.yaml already`)
  const folder = option('--scan')
  const plan = folder ? buildPlan(scanProject(resolve(process.env.INIT_CWD ?? process.cwd(), folder))) : null
  const entry = configEntry({ id, title: option('--title') ?? id, platform, domain: option('--domain') ?? '', key: newDevKey(), plan })
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const at = appsBlockEnd(lines)
  lines.splice(at, 0, ...entryYaml(id, entry).split('\n'))
  const next = lines.join(eol)
  const config = parse(next) as HiveConfig
  const shape = compileCheck(HiveConfig, 'config')(config)
  const problems = shape ? [shape] : [...configProblems(config), ...budgetOf(config).problems]
  if (problems.length) throw new Error(['the new entry would break hive.config.yaml; nothing was written:', ...problems.map((problem) => `- ${problem}`)].join('\n'))
  writeFileSync(path, next)
  await infraConfig()
  console.log(`\napps.${id} added to hive.config.yaml: quotas ${JSON.stringify(entry.quotas)}, capabilities ${Object.keys(entry.capabilities).join(', ')}`)
  if (!entry.origins.length && (platform === 'web' || platform === 'telegram')) console.log('no origin yet: add the site\'s address to origins, or pass --domain')
  console.log(`apply the connection budget: npm run hive -- up; the entrance rereads the config by itself\n\n${sdkSnippet(id, entry, 'http://127.0.0.1:8080')}`)
}

/** Screen 0 of the console: checks first, then one service at a time, then where to go next. */
const install = async () => {
  const json = rest.includes('--json')
  const quiet = rest.includes('--quiet') || json
  const checkOnly = rest.includes('--check')
  const domainAt = rest.indexOf('--domain')
  const domain = domainAt >= 0 ? rest[domainAt + 1] : undefined
  if (domainAt >= 0 && (!domain || domain.startsWith('--'))) throw new Error('usage: npm run hive -- install --domain hive.example.com')
  const say = (text: string) => {
    if (!quiet) console.log(text)
  }

  say('Проверяю машину…')
  const facts = await gatherFacts(root, compose, domain)
  const checks = evaluate(facts)
  const problems = blocking(checks)
  for (const check of checks) if (!quiet || check.state === 'fail') (json ? () => {} : console.log)(formatCheck(check))

  const steps: { step: string; state: 'done' | 'failed' | 'skipped'; detail?: string }[] = []
  const finish = (ok: boolean, next: string[]) => {
    if (json) console.log(JSON.stringify({ ok, checkOnly, facts, checks, steps, next }, null, 2))
    else for (const line of next) console.log(line)
    if (!ok) process.exitCode = 1
  }

  if (problems.length) {
    finish(false, [``, `Не запускаю: ${problems.length} ${problems.length === 1 ? 'проверка не пройдена' : 'проверки не пройдены'}. Исправьте отмеченное ✗ и запустите снова.`])
    return
  }
  if (checkOnly) {
    finish(true, ['', 'Машина подходит. Запустить: npm run hive -- install'])
    return
  }

  const total = SERVICES.length + 1
  say('')
  prepareBackupKeys(say)
  for (const [index, { service, label }] of SERVICES.entries()) {
    say(`${hexProgress(index, total)}  ${label}…`)
    try {
      await capture(['docker', [...compose, 'up', '-d', '--wait', service]])
      steps.push({ step: service, state: 'done' })
    } catch (error) {
      steps.push({ step: service, state: 'failed', detail: (error as Error).message })
      finish(false, ['', `${label} не поднялся. Что он пишет: docker compose -f infra/docker-compose.yml logs ${service}`])
      return
    }
  }
  try {
    await capture(bucketCommand())
    steps.push({ step: 'backup-bucket', state: 'done' })
  } catch (error) {
    steps.push({ step: 'backup-bucket', state: 'failed', detail: (error as Error).message })
    finish(false, ['', 'Хранилище бэкапов запущено, но бакет не создался: docker compose -f infra/docker-compose.yml logs minio'])
    return
  }
  say(`${hexProgress(SERVICES.length, total)}  Потоки шины…`)
  try {
    await ensureAllStreams()
    steps.push({ step: 'streams', state: 'done' })
  } catch (error) {
    steps.push({ step: 'streams', state: 'failed', detail: (error as Error).message })
    finish(false, ['', 'Шина работает, но потоки не создались. Проверьте пароль администратора NATS (NATS_ADMIN_PASSWORD) и повторите.'])
    return
  }
  say(`${hexProgress(total, total)}  Улей запущен.`)
  finish(true, [
    '',
    'Консоль: npm run console -- --live, затем откройте http://localhost:5173',
    ...(domain ? [`Домен ${domain} проверен. Вход с TLS на 80/443 этот состав пока не поднимает: поставьте перед консолью свой прокси.`] : []),
    'Состояние: npm run hive -- status · остановить: npm run hive -- down',
  ])
}

const option = (name: string) => {
  const index = rest.indexOf(name)
  return index === -1 ? undefined : rest[index + 1]
}

const formatSize = (bytes: number) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`)

/** A person types the word: replacing the live data is the one command here that cannot be taken back by itself. */
const confirmed = async (question: string, word: string) => {
  if (rest.includes('--yes')) return true
  if (!process.stdin.isTTY) throw new Error('нужно подтверждение: запустите в терминале или добавьте --yes')
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return (await prompt.question(`${question}
чтобы продолжить, напечатайте «${word}»: `)).trim().toLowerCase() === word
  } finally {
    prompt.close()
  }
}

const backup = async () => {
  const [action = 'list'] = rest
  if (action === 'list') {
    const points = await listBackups()
    if (!points.length) return console.log('бэкапов пока нет: первый keeper делает при запуске (npm run hive -- dev)')
    for (const point of points) console.log(`${point.name.padEnd(48)} ${point.kind === 'full' ? 'полный' : 'дельта'}  ${new Date(point.at).toISOString()}  ${formatSize(point.sizeBytes)}`)
    console.log(`восстановить можно любой момент с ${new Date(points[0]!.at).toISOString()} до последнего сегмента журнала в хранилище`)
    return
  }
  if (action === 'now' || action === 'drill') {
    await withBus(async (nc) => {
      const event = BackupRequested.create({ action: action === 'now' ? 'backup' : 'drill', by: 'командная строка' }, { source: `cell://_system/cli/${process.pid}`, subject: `backup:${action}` })
      await publishEvent(nc, BackupRequested, event)
    })
    return console.log(`попросил keeper: ${action === 'now' ? 'бэкап' : 'проверку восстановления'}; ход виден в консоли на странице «Бэкапы»`)
  }
  if (action === 'restore') {
    const to = option('--to')
    const name = option('--backup')
    const aim = { ...(to === undefined ? {} : { to: Date.parse(to) }), ...(name === undefined ? {} : { backup: name }) }
    const target = name ? `бэкап ${name}` : to ? `момент ${to}` : 'конец журнала в хранилище'
    const go = await confirmed(`Боевые данные улья будут заменены: ${target}. Всё, что записано позже, уйдёт из базы (останется в страховочном бэкапе).`, 'заменить')
    if (!go) return console.log('отменено, ничего не тронуто')
    const keepFull = Number(process.env.HIVE_BACKUP_KEEP_FULL ?? 4)
    const result = await restoreInPlace(aim, keepFull, (line) => console.log(`  ${line}`))
    console.log(`готово: улей на моменте ${result.plan.label}${result.replayed ? ` (последняя транзакция ${result.replayed})` : ''}`)
    if (result.safety) console.log(`вернуть как было: npm run hive -- backup restore --backup ${result.safety}`)
    return
  }
  throw new Error(`unknown backup action "${action}"; use list, now, drill or restore`)
}

/** Like run, but quiet: the output is kept and shown only if the command fails. */
const capture = ([command, args]: [string, string[]]) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd: root })
    let output = ''
    child.stdout?.on('data', (chunk) => (output += chunk))
    child.stderr?.on('data', (chunk) => (output += chunk))
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(output.trim().split('\n').slice(-5).join('\n') || `${command} exited with ${code}`))))
  })

const [command = 'up', ...rest] = process.argv.slice(2)
const commands: Record<string, () => Promise<void>> = {
  install,
  up,
  status,
  config: checkConfig,
  'infra-config': infraConfig,
  'nats-config': infraConfig,
  scan,
  codegen,
  app: appCommand,
  backup,
  down: () => run('docker', [...compose, 'down', ...rest]),
  dev: async () => {
    await up()
    // turbo's own script on this same node: no npx.cmd, so no shell is needed. Cells are not run
    // here: the orchestrator runs their instances, so it can add and remove them on approved plans.
    // --no-watch: their start scripts, for load runs. node --watch on Windows restarts a service on change
    // events for files nobody modified (seen 12 times in one run, likely the antivirus reading node_modules),
    // and every restart re-elects the queen and resets the ladder in the middle of the measurement.
    const task = rest.includes('--no-watch') ? 'start' : 'dev'
    const live = ['@hive/queen', '@hive/quorum', '@hive/orchestrator', '@hive/collector', '@hive/keeper', '@hive/guard'].map((name) => `--filter=${name}`)
    await run(process.execPath, [join(root, 'node_modules', 'turbo', 'bin', 'turbo'), 'run', task, ...live])
  },
}

const chosen = commands[command]
if (!chosen) {
  console.error(`unknown command "${command}"; use one of: ${Object.keys(commands).join(', ')}`)
  process.exit(2)
}
chosen().catch((error: Error) => {
  console.error(error.message)
  process.exit(1)
})
