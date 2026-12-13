import assert from 'node:assert/strict'
import { test } from 'node:test'
import { blocking, evaluate, hexProgress, type Facts } from './install.ts'

const GB = 1024 ** 3

const healthy: Facts = {
  platform: 'linux',
  release: '6.8.0',
  arch: 'x64',
  cores: 8,
  memoryBytes: 16 * GB,
  diskFreeBytes: 120 * GB,
  docker: { version: '27.3.1', compose: '2.29.7', daemon: true },
  ports: [
    { port: 5432, service: 'postgres', busy: false },
    { port: 4222, service: 'nats', busy: false },
  ],
  running: [],
}

const byId = (facts: Facts, id: string) => evaluate(facts).find((check) => check.id === id)!

test('a healthy Linux machine passes every check', () => {
  const checks = evaluate(healthy)
  assert.deepEqual(blocking(checks), [])
  assert.ok(checks.every((check) => check.state === 'ok'))
})

test('every failed check says how to fix it', () => {
  const broken: Facts = {
    ...healthy,
    cores: 1,
    memoryBytes: GB,
    diskFreeBytes: 2 * GB,
    docker: { version: null, compose: null, daemon: false },
    ports: [{ port: 5432, service: 'postgres', busy: true }],
    domain: { name: 'hive.example.com', addresses: null },
  }
  const failed = blocking(evaluate(broken))
  assert.deepEqual(failed.map((check) => check.id), ['cpu', 'memory', 'disk', 'docker', 'port-5432', 'dns'])
  for (const check of failed) assert.ok(check.fix, `${check.id} has no fix`)
})

test('a port held by the hive itself is not a problem', () => {
  const facts: Facts = { ...healthy, ports: [{ port: 5432, service: 'postgres', busy: true }], running: ['postgres'] }
  assert.equal(byId(facts, 'port-5432').state, 'ok')
})

test('the port fix names the tool of the system', () => {
  const busy: Facts = { ...healthy, ports: [{ port: 6432, service: 'pgbouncer', busy: true }] }
  assert.match(byId({ ...busy, platform: 'win32' }, 'port-6432').fix!, /netstat -ano \| findstr :6432/)
  assert.match(byId(busy, 'port-6432').fix!, /lsof -i :6432/)
})

test('Docker present but stopped asks to start it, per system', () => {
  const stopped: Facts = { ...healthy, docker: { version: '27.3.1', compose: '2.29.7', daemon: false } }
  assert.match(byId(stopped, 'docker').fix!, /systemctl start docker/)
  assert.match(byId({ ...stopped, platform: 'darwin' }, 'docker').fix!, /Docker Desktop/)
})

test('Windows and macOS warn but do not block', () => {
  assert.equal(byId({ ...healthy, platform: 'win32' }, 'os').state, 'warn')
  assert.deepEqual(blocking(evaluate({ ...healthy, platform: 'darwin' })), [])
})

test('unknown free space is a warning, not a guess', () => {
  const check = byId({ ...healthy, diskFreeBytes: null }, 'disk')
  assert.equal(check.state, 'warn')
  assert.match(check.fix!, /10 ГБ/)
})

test('hex progress fills ten cells', () => {
  assert.equal(hexProgress(0, 4), '⬡⬡⬡⬡⬡⬡⬡⬡⬡⬡ 0/4')
  assert.equal(hexProgress(2, 4), '⬢⬢⬢⬢⬢⬡⬡⬡⬡⬡ 2/4')
  assert.equal(hexProgress(4, 4), '⬢⬢⬢⬢⬢⬢⬢⬢⬢⬢ 4/4')
})

test('a port held by a container of another project names that container', () => {
  const facts: Facts = { ...healthy, ports: [{ port: 5532, service: 'postgres', busy: true, holder: 'roy-postgres-1' }] }
  const check = evaluate(facts).find((one) => one.id === 'port-5532')
  assert.equal(check?.state, 'fail')
  assert.match(check?.detail ?? '', /roy-postgres-1/)
  assert.match(check?.fix ?? '', /docker stop roy-postgres-1/)
})
