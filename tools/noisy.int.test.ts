/**
 * Thirty projects on one bus, one of them noisy (the plan's step 4 test, the bus part). A throw-away
 * NATS in Docker takes the nats.conf the generator writes for thirty apps; each app's streams are
 * created in its own account at its share of the disk. One app floods its event stream: it is refused
 * at its own limit, and the other twenty-nine keep writing their events and registering with the hive.
 *
 *   node --test noisy.int.test.ts      (needs Docker; a few seconds)
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { appStreams, connectBus, ensureStreams, SYSTEM_STREAMS } from '@hive/cell-kit'
import { manifest as receipts } from '@hive/cell-receipts/manifest'
import type { CellManifest } from '@hive/contracts'
import { jetstream, jetstreamManager } from '@nats-io/jetstream'
import { appAdmin, busBudget, renderNatsConfig } from './natsConfig.ts'

const APPS = Array.from({ length: 30 }, (_, index) => `app${String(index).padStart(2, '0')}`)
const NOISY = 'app07'
const PORT = 4300 + Math.floor(Math.random() * 300)
const CONTAINER = `hive-noisy-${PORT}`
const servers = `127.0.0.1:${PORT}`

const manifests = APPS.map((app) => ({ ...receipts, id: `${app}.receipts.v1`, app }) as CellManifest)
const budget = busBudget(APPS)
const as = (user: string, pass = `${user}-dev`) => connectBus({ servers, name: `noisy-${user}`, user, pass })

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hive-noisy-'))
  writeFileSync(join(dir, 'nats.conf'), renderNatsConfig(manifests).replace('store_dir: /data', 'store_dir: /tmp/js'))
  execFileSync('docker', ['run', '-d', '--rm', '--name', CONTAINER, '-p', `${PORT}:4222`, '-v', `${dir}:/cfg`, 'nats:2.15', '-c', '/cfg/nats.conf'], { stdio: 'ignore' })
  for (let attempt = 0; ; attempt += 1) {
    try {
      await (await as('admin', 'admin-dev')).close()
      break
    } catch (error) {
      if (attempt > 40) throw error
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  const admin = await as('admin', 'admin-dev')
  await ensureStreams(admin, SYSTEM_STREAMS)
  await admin.close()
  for (const app of APPS) {
    const nc = await as(appAdmin(app))
    await ensureStreams(nc, appStreams(budget.perApp[app]!.fileMb))
    await nc.close()
  }
})

after(() => {
  execFileSync('docker', ['rm', '-f', CONTAINER], { stdio: 'ignore' })
})

test('thirty projects fit on one bus, each in its own account at its share', () => {
  assert.deepEqual(budget.problems, [])
  assert.equal(budget.perApp[NOISY]!.fileMb, budget.perApp.app00!.fileMb)
})

test('a noisy project is refused at its own limit; the other twenty-nine keep writing and registering', async () => {
  const noisy = await as(appAdmin(NOISY))
  const chunk = new Uint8Array(512 * 1024).fill(7)
  let stored = 0
  let refusal = ''
  for (let index = 0; index < 400 && !refusal; index += 1) {
    try {
      await jetstream(noisy).publish(`app.${NOISY}.flood.v1`, chunk)
      stored += 1
    } catch (error) {
      refusal = (error as Error).message
    }
  }
  const info = await (await jetstreamManager(noisy)).streams.info('HIVE_APP')
  await noisy.close()
  assert.match(refusal, /maximum bytes exceeded|insufficient resources|storage/i, `refused with: ${refusal}`)
  assert.ok(stored > 10, `${stored} chunks stored before the refusal`)
  assert.ok(info.state.bytes <= (info.config.max_bytes ?? 0), `${info.state.bytes} bytes over ${info.config.max_bytes}`)

  for (const app of APPS.filter((name) => name !== NOISY)) {
    const nc = await as(appAdmin(app))
    const js = jetstream(nc)
    const event = await js.publish(`app.${app}.receipts.issued.v1`, JSON.stringify({ app }))
    assert.equal(event.stream, 'HIVE_APP', `${app} could not write its event`)
    const registration = await js.publish('hive.sys.cell.register', JSON.stringify({ app }))
    assert.equal(registration.stream, 'HIVE_SYS', `${app} could not register`)
    await nc.close()
  }

  const admin = await as('admin', 'admin-dev')
  const sys = await (await jetstreamManager(admin)).streams.info('HIVE_SYS')
  await admin.close()
  assert.equal(sys.state.messages, APPS.length - 1)
})
