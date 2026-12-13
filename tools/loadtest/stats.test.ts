import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { fromCsv, NEVER_SENT, outcomeOf, percentile, seeded, spread, toCsv, type RequestRecord } from './stats.ts'
import { parseStat, roleOf } from './recorders.ts'

describe('a load run’s arithmetic', () => {
  it('gives the same values for the same seed and others for another', () => {
    const a = seeded(42)
    const b = seeded(42)
    const c = seeded(43)
    const first = [a(), a(), a()]
    assert.deepEqual([b(), b(), b()], first)
    assert.notDeepEqual([c(), c(), c()], first)
    assert.ok(first.every((value) => value >= 0 && value < 1))
  })

  it('takes the nearest-rank percentile over every sample', () => {
    const sorted = Array.from({ length: 100 }, (_, i) => i + 1)
    assert.equal(percentile(sorted, 0.5), 50)
    assert.equal(percentile(sorted, 0.95), 95)
    assert.equal(percentile(sorted, 0.99), 99)
    assert.equal(percentile(sorted, 1), 100)
    assert.equal(percentile([7], 0.99), 7)
    assert.equal(percentile([], 0.5), null)
    assert.deepEqual(spread([3, 1, 2]), { n: 3, p50: 2, p95: 3, p99: 3, max: 3, mean: 2 })
  })

  it('tells the front’s 503 from other errors and keeps a record through the CSV', () => {
    const record: RequestRecord = { step: 2, route: 'byId', due: 1000.5, sent: 1001.25, done: 1040.125, status: 503, cache: '', shed: true }
    assert.deepEqual(fromCsv(toCsv(record)), record)
    assert.equal(outcomeOf(record), 'shed')
    assert.equal(outcomeOf({ status: 503, shed: false }), 'error')
    assert.equal(outcomeOf({ status: 201, shed: false }), 'ok')
    assert.equal(outcomeOf({ status: 429, shed: false }), 'refused')
    assert.equal(outcomeOf({ status: NEVER_SENT, shed: false }), 'skipped')
    assert.equal(outcomeOf({ status: 0, shed: false }), 'error')
  })

  it('names hive processes by command line and parent', () => {
    const procs = new Map(
      [
        { pid: 1, ppid: 0, cmd: 'node  src/main.ts --watch-cells' },
        { pid: 2, ppid: 1, cmd: 'node.exe --max-old-space-size=192 --env-file=.env.example src/main.ts' },
        { pid: 3, ppid: 1, cmd: 'node.exe --max-old-space-size=96 --env-file=.env.example src/main.ts' },
        { pid: 4, ppid: 0, cmd: 'node  --watch src/main.ts' },
        { pid: 5, ppid: 4, cmd: 'node.exe src/main.ts' },
        { pid: 6, ppid: 0, cmd: 'node.exe apps/stream/src/main.ts --live' },
        // npm run entrance: npm runs the workspace's start script, `node src/main.ts` in apps/entrance
        { pid: 7, ppid: 0, cmd: 'node.exe npm-cli.js run start -w @hive/entrance' },
        { pid: 9, ppid: 7, cmd: 'C:\\WINDOWS\\system32\\cmd.exe /d /s /c node src/main.ts' },
        { pid: 8, ppid: 9, cmd: 'node.exe src/main.ts' },
      ].map((proc) => [proc.pid, proc]),
    )
    const heap = { '192': 'orders', '96': 'receipts' }
    assert.deepEqual(
      [...procs.values()].map((proc) => roleOf(proc, procs, 99, heap)),
      ['orchestrator', 'cell:orders', 'cell:receipts', 'other', 'services', 'stream', 'other', 'entrance', 'entrance'],
    )
    assert.equal(roleOf({ pid: 99, ppid: 0, cmd: 'node tools/loadtest/run.ts' }, procs, 99, heap), 'generator')
    // hive dev --no-watch: no --watch-cells, the orchestrator is the parent of the cells; services run plain
    const plain = new Map(
      [
        { pid: 1, ppid: 0, cmd: 'node  src/main.ts' },
        { pid: 2, ppid: 1, cmd: '"C:\\Program Files\\nodejs\\node.exe" --max-old-space-size=192 --env-file=.env.example src/main.ts' },
        { pid: 3, ppid: 0, cmd: 'node  src/main.ts' },
      ].map((proc) => [proc.pid, proc]),
    )
    assert.deepEqual([...plain.values()].map((proc) => roleOf(proc, plain, 99, heap)), ['orchestrator', 'cell:orders', 'services'])
  })

  it('names a server’s services by the full path systemd starts them with', () => {
    const procs = new Map(
      [
        { pid: 1, ppid: 0, cmd: '/usr/bin/node /opt/hive/apps/orchestrator/src/main.ts' },
        { pid: 2, ppid: 1, cmd: '/usr/bin/node --max-old-space-size=192 --env-file=.env.example src/main.ts' },
        { pid: 3, ppid: 0, cmd: '/usr/bin/node /opt/hive/apps/queen/src/main.ts' },
        { pid: 4, ppid: 0, cmd: '/usr/bin/node /opt/hive/apps/entrance/src/main.ts' },
        { pid: 5, ppid: 0, cmd: '/usr/bin/node /opt/hive/apps/stream/src/main.ts --live' },
      ].map((proc) => [proc.pid, proc]),
    )
    assert.deepEqual([...procs.values()].map((proc) => roleOf(proc, procs, 99, { '192': 'orders' })), ['orchestrator', 'cell:orders', 'services', 'entrance', 'stream'])
  })

  it('reads a /proc stat line, a name with spaces and parentheses included', () => {
    // pid (comm) state ppid pgrp session tty tpgid flags minflt cminflt majflt cmajflt utime stime … rss is field 24
    const line = '4242 (node (x) y) S 1 4242 4242 0 -1 4194560 1000 0 0 0 250 50 0 0 20 0 11 0 12345 1048576000 25600 18446744073709551615'
    assert.deepEqual(parseStat(4242, line, 100, 4096), { pid: 4242, comm: 'node (x) y', ppid: 1, cpuMs: 3000, rssBytes: 25600 * 4096 })
  })
})
