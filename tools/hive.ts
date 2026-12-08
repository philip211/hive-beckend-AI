/**
 * The local hive in one command.
 *
 *   npm run hive -- up       start Postgres, PgBouncer and NATS and create the streams
 *   npm run hive -- dev      the same, then run every cell with reload on change
 *   npm run hive -- status   containers, streams and consumers
 *   npm run hive -- down     stop everything (add -v to drop the data)
 *   npm run hive -- config   check hive.config.yaml against its schema and rules
 *   npm run hive -- infra-config  regenerate nats.conf, init.sql and the PgBouncer files from the cell manifests
 */
import { connectBus, ensureStreams, STREAMS } from '@hive/cell-kit'
import { manifest as orders } from '@hive/cell-orders/manifest'
import { manifest as receipts } from '@hive/cell-receipts/manifest'
import { configProblems, HiveConfig, manifestProblems } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { jetstreamManager } from '@nats-io/jetstream'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'
import { renderNatsConfig } from './natsConfig.ts'
import { renderPgbouncerIni, renderPgbouncerUsers, renderPostgresInit } from './postgresConfig.ts'

/** Every cell of this repository; NATS users, Postgres roles, schemas and databases are generated from these. */
const MANIFESTS = [orders, receipts]

const root = join(import.meta.dirname, '..')
const compose = ['compose', '-f', join(root, 'infra', 'docker-compose.yml')]
const NATS_ADMIN = { servers: process.env.NATS_URL ?? '127.0.0.1:4222', name: 'hive-cli', user: 'admin', pass: process.env.NATS_ADMIN_PASSWORD ?? 'admin-dev' }

/** Infrastructure files derived from the manifests: never edited by hand, checked by `config`. */
const GENERATED = [
  { path: ['infra', 'nats', 'nats.conf'], render: renderNatsConfig },
  { path: ['infra', 'postgres', 'init.sql'], render: renderPostgresInit },
  { path: ['infra', 'pgbouncer', 'pgbouncer.ini'], render: renderPgbouncerIni },
  { path: ['infra', 'pgbouncer', 'userlist.txt'], render: renderPgbouncerUsers },
]

const run = (command: string, args: string[]) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`${command} ${args.join(' ')} exited with ${code}`))))
  })

const withBus = async <Result>(work: (nc: Awaited<ReturnType<typeof connectBus>>) => Promise<Result>) => {
  const nc = await connectBus(NATS_ADMIN)
  try {
    return await work(nc)
  } finally {
    await nc.drain()
  }
}

const up = async () => {
  await run('docker', [...compose, 'up', '-d', '--wait'])
  await withBus(ensureStreams)
  console.log(`\nhive is up: Postgres 127.0.0.1:5432, PgBouncer 127.0.0.1:6432, NATS 127.0.0.1:4222 (monitoring http://127.0.0.1:8222)`)
  console.log(`streams ready: ${STREAMS.map((stream) => `${stream.name} (${stream.subjects?.join(', ')})`).join('; ')}`)
}

const status = async () => {
  await run('docker', [...compose, 'ps'])
  await withBus(async (nc) => {
    const jsm = await jetstreamManager(nc)
    for (const name of STREAMS.map((stream) => stream.name as string)) {
      const info = await jsm.streams.info(name).catch(() => null)
      if (!info) {
        console.log(`${name}: missing (run: npm run hive -- up)`)
        continue
      }
      console.log(`${name}: ${info.state.messages} messages`)
      for await (const consumer of jsm.consumers.list(name)) {
        console.log(`  ${consumer.name}: ${consumer.num_pending} pending, ${consumer.num_ack_pending} awaiting ack, ${consumer.num_redelivered} redelivered`)
      }
    }
  })
}

const checkConfig = async () => {
  const path = join(root, 'hive.config.yaml')
  const config = parse(readFileSync(path, 'utf8')) as HiveConfig
  const problem = compileCheck(HiveConfig, 'config')(config)
  const problems = problem ? [problem] : configProblems(config)
  for (const manifest of MANIFESTS) problems.push(...manifestProblems(manifest).map((text) => `${manifest.id}: ${text}`))
  for (const { path: parts, render } of GENERATED) {
    if (readFileSync(join(root, ...parts), 'utf8') !== render(MANIFESTS)) {
      problems.push(`${parts.join('/')} no longer matches the manifests: run npm run hive -- infra-config`)
    }
  }
  if (problems.length > 0) throw new Error(['hive.config.yaml or a manifest is wrong:', ...problems.map((text) => `- ${text}`)].join('\n'))
  console.log(`hive.config.yaml is valid: hive ${config.hive.name}, apps ${Object.keys(config.apps).join(', ')}; ${MANIFESTS.length} cell manifests are sound, ${GENERATED.map(({ path: parts }) => parts.at(-1)).join(', ')} match them`)
}

const infraConfig = async () => {
  for (const { path: parts, render } of GENERATED) writeFileSync(join(root, ...parts), render(MANIFESTS))
  console.log(`wrote ${GENERATED.map(({ path: parts }) => parts.join('/')).join(', ')} for ${MANIFESTS.map((manifest) => manifest.id).join(', ')}`)
}

const [command = 'up', ...rest] = process.argv.slice(2)
const commands: Record<string, () => Promise<void>> = {
  up,
  status,
  config: checkConfig,
  'infra-config': infraConfig,
  'nats-config': infraConfig,
  down: () => run('docker', [...compose, 'down', ...rest]),
  dev: async () => {
    await up()
    await run('npx', ['turbo', 'run', 'dev', '--filter=./cells/*'])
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
