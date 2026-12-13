import type { CanaryRoute } from '@hive/door'
import { describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { portOf } from './catalog.ts'
import { watchCode } from './codeWatch.ts'
import { createPool, type Instance } from './pool.ts'
import { createRegistry } from './registry.ts'

/** An instance that lives in memory: ready or not as told, and exits when stopped or crashed. */
const fakeRunner = (readiness: boolean[] = []) => {
  const started: (Instance & { crash: () => void; stopped: boolean })[] = []
  const marks: string[] = []
  let port = 9000
  const runner = async () => {
    let exit = () => {}
    const exited = new Promise<void>((resolve) => (exit = resolve))
    const ready = readiness.shift() ?? true
    const id = `i${started.length + 1}`
    const instance: Instance & { crash: () => void; stopped: boolean } = {
      id,
      port: ++port,
      exited,
      stopped: false,
      mark: (trial) => void marks.push(`${id}:${trial}`),
      ready: async () => ready,
      stop: async () => {
        instance.stopped = true
        exit()
      },
      crash: () => exit(),
    }
    started.push(instance)
    return instance
  }
  return { runner, started, marks }
}

const recorder = () => {
  const routes: number[][] = []
  const canaries: (CanaryRoute | undefined)[] = []
  return {
    front: { route: (ports: number[], canary?: CanaryRoute) => void (routes.push(ports), canaries.push(canary)) },
    routes,
    last: () => routes[routes.length - 1],
    canary: () => canaries[canaries.length - 1],
  }
}

const quiet = () => {}

describe('the pool of a cell', () => {
  it('starts the minimum and routes to it', async () => {
    const { runner } = fakeRunner()
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(1)
    expect(pool.count()).toBe(1)
    expect(last()).toEqual([9001])
  })

  it('serves at once with the instances the last orchestrator left, starts only what is missing, and replaces an adopted one that exits', async () => {
    const left = fakeRunner()
    const adopted = [await left.runner(), await left.runner()]
    const { runner, started } = fakeRunner()
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet, backoffMs: [0] })
    await pool.adopt(adopted)
    expect(last()).toEqual([9001, 9002])
    await pool.start(1)
    expect(started).toHaveLength(0)
    expect(pool.count()).toBe(2)
    left.started[0]!.crash()
    while (started.length === 0 || pool.count() < 2) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(last()).toEqual([9002, 9001])
  })

  it('takes back a canary the last orchestrator left (its verdict is lost), and puts a held instance back in rotation', async () => {
    const left = fakeRunner()
    const [plain, canary, held] = [await left.runner(), await left.runner(), await left.runner()]
    canary!.trial = 'canary'
    held!.trial = 'held'
    const { runner, started } = fakeRunner()
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.adopt([plain!, canary!, held!])
    expect(left.started[1]!.stopped).toBe(true)
    expect(last()).toEqual([9001, 9003])
    expect(pool.count()).toBe(2)
    expect(pool.canaryInstance()).toBeNull()
    expect(left.marks).toEqual(['i3:null'])
    await pool.start(2)
    expect(started).toHaveLength(0)
  })

  it('remembers the instances it runs in a file per cell, and forgets one that left', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hive-registry-'))
    try {
      const registry = createRegistry(dir)
      expect(registry.read('letok.orders')).toEqual([])
      const entry = { id: 'a1', pid: 123, port: 9001, token: 't', startedAt: '2026-12-13T10:00:00.000Z' }
      registry.add('letok.orders', entry)
      registry.add('letok.orders', { ...entry, id: 'b2', port: 9002 })
      expect(registry.read('letok.orders').map((known) => known.id)).toEqual(['a1', 'b2'])
      registry.remove('letok.orders', 'a1')
      expect(registry.read('letok.orders')).toEqual([{ ...entry, id: 'b2', port: 9002 }])
      // a canary's mark, so the next orchestrator does not take it for an ordinary instance
      registry.mark('letok.orders', 'b2', 'canary')
      expect(registry.read('letok.orders')[0]!.trial).toBe('canary')
      registry.mark('letok.orders', 'b2', null)
      expect(registry.read('letok.orders')).toEqual([{ ...entry, id: 'b2', port: 9002 }])
      writeFileSync(join(dir, 'letok.receipts.json'), 'not json')
      expect(registry.read('letok.receipts')).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('adds an instance only once it is ready, compare-and-set on the current count', async () => {
    const { runner } = fakeRunner()
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(1)
    expect(await pool.scale(2, 3)).toEqual({ applied: false, reason: 'план рассчитан на 2 экз., а у orders сейчас 1: ничего не менял' })
    const outcome = await pool.scale(1, 2)
    expect(outcome).toEqual({ applied: true, reason: 'orders: 1 → 2, экземпляр i2 принимает запросы' })
    expect(last()).toEqual([9001, 9002])
  })

  it('rolls back when the new instance never becomes ready: it is stopped and the cell keeps what it had', async () => {
    const { runner, started } = fakeRunner([true, false])
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet, readyTimeoutMs: 1_000 })
    await pool.start(1)
    const outcome = await pool.scale(1, 2)
    expect(outcome.applied).toBe(false)
    expect(outcome.reason).toBe('новый экземпляр orders не стал готов за 1 с: откат, остаётся 1')
    expect(started[1]!.stopped).toBe(true)
    expect(pool.count()).toBe(1)
    expect(last()).toEqual([9001])
  })

  it('takes a leaving instance out of rotation before it drains', async () => {
    const { runner, started } = fakeRunner()
    const { front, routes } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(2)
    const outcome = await pool.scale(2, 1)
    expect(outcome).toEqual({ applied: true, reason: 'orders: 2 → 1, экземпляр i2 снят с трафика и остановлен' })
    expect(routes.at(-1)).toEqual([9001])
    expect(started[1]!.stopped).toBe(true)
    expect(started[0]!.stopped).toBe(false)
  })

  it('replaces an instance that exits on its own', async () => {
    const { runner, started } = fakeRunner()
    const { front, last } = recorder()
    const lines: string[] = []
    const pool = createPool({ name: 'orders', runner, front, log: (line) => lines.push(line), backoffMs: [1] })
    await pool.start(1)
    started[0]!.crash()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(pool.count()).toBe(1)
    expect(last()).toEqual([9002])
    expect(lines).toContain('orders#i2 replaced the lost instance')
  })

  it('rolls a new build through: each old instance leaves after its replacement is ready', async () => {
    const { runner, started } = fakeRunner()
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(2)
    await pool.restart()
    expect(last()).toEqual([9003, 9004])
    expect(started.slice(0, 2).every((instance) => instance.stopped)).toBe(true)
  })

  it('rolls out once more when the code changes during a rollout, so no build is skipped', async () => {
    const { runner, started } = fakeRunner()
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(1)
    const first = pool.restart()
    void pool.restart()
    await first
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toHaveLength(3)
    expect(last()).toEqual([9003])
  })

  it('keeps the old build when the new one does not start', async () => {
    const { runner } = fakeRunner([true, false])
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(1)
    await pool.restart()
    expect(last()).toEqual([9001])
  })

  it('does not replace instances it stopped itself', async () => {
    const { runner, started } = fakeRunner()
    const { front } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet, backoffMs: [1] })
    await pool.start(2)
    await pool.stop()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toHaveLength(2)
    expect(pool.count()).toBe(0)
  })
})

describe('a canary in the pool', () => {
  it('adding: the new instance gets its share until the verdict; promote gives it the full share', async () => {
    const { runner, marks } = fakeRunner()
    const { front, last, canary } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(1)
    expect(await pool.canary(1, 2, 0.2)).toEqual({ applied: true, instance: 'i2', reason: 'orders#i2 готов и получает 20% запросов' })
    expect(last()).toEqual([9001])
    expect(canary()).toEqual({ port: 9002, share: 0.2 })
    expect(pool.canaryInstance()).toBe('i2')
    // nothing else changes the cell meanwhile
    expect((await pool.scale(1, 2)).reason).toContain('уже идёт другое изменение')
    expect(marks).toEqual(['i2:canary'])
    expect(await pool.promote()).toEqual({ applied: true, reason: 'orders: 1 → 2, канарейка i2 получает полную долю' })
    expect(marks).toEqual(['i2:canary', 'i2:null'])
    expect(last()).toEqual([9001, 9002])
    expect(canary()).toBeUndefined()
    expect(pool.count()).toBe(2)
  })

  it('adding: abort stops the canary and the cell keeps what it had', async () => {
    const { runner, started } = fakeRunner()
    const { front, last, canary } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(1)
    await pool.canary(1, 2, 0.2)
    expect(await pool.abort()).toBe('orders: канарейка i2 остановлена, остаётся 1')
    expect(started[1]!.stopped).toBe(true)
    expect(last()).toEqual([9001])
    expect(canary()).toBeUndefined()
    expect(await pool.scale(1, 2)).toMatchObject({ applied: true })
  })

  it('removing: the leaving instance is held out of rotation, running; abort puts it back, promote stops it', async () => {
    const { runner, started } = fakeRunner()
    const { front, last } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet })
    await pool.start(2)
    expect(await pool.canary(2, 1, 0.2)).toMatchObject({ applied: true, instance: 'i2' })
    expect(last()).toEqual([9001])
    expect(started[1]!.stopped).toBe(false)
    expect(await pool.abort()).toBe('orders: экземпляр i2 вернулся в ротацию, остаётся 2')
    expect(last()).toEqual([9001, 9002])
    await pool.canary(2, 1, 0.2)
    expect(await pool.promote()).toEqual({ applied: true, reason: 'orders: 2 → 1, экземпляр i2 остановлен после канарейки' })
    expect(started[1]!.stopped).toBe(true)
    expect(pool.count()).toBe(1)
  })

  it('does not replace a canary that dies, and does not promote it', async () => {
    const { runner, started } = fakeRunner()
    const { front, canary } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet, backoffMs: [1] })
    await pool.start(1)
    await pool.canary(1, 2, 0.2)
    started[1]!.crash()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(canary()).toBeUndefined()
    expect(started).toHaveLength(2)
    expect(await pool.promote()).toEqual({ applied: false, reason: 'канарейка orders#i2 упала до вердикта: остаётся 1' })
  })

  it('starts no canary on a stale plan or a new instance that is not ready', async () => {
    const { runner } = fakeRunner([true, false])
    const { front } = recorder()
    const pool = createPool({ name: 'orders', runner, front, log: quiet, readyTimeoutMs: 1_000 })
    await pool.start(1)
    expect((await pool.canary(2, 3, 0.2)).applied).toBe(false)
    expect(await pool.canary(1, 2, 0.2)).toMatchObject({ applied: false, reason: expect.stringContaining('канарейки нет') })
    expect(pool.canaryInstance()).toBeNull()
  })
})

describe('watching cell code', () => {
  it('rolls on a write, not on an event that leaves the write time, nor on a test file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hive-watch-'))
    const file = join(dir, 'main.ts')
    writeFileSync(file, 'export const a = 1')
    const changes: string[] = []
    const watcher = watchCode(dir, (changed) => changes.push(changed))
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300))
    try {
      readFileSync(file)
      // an event with the same write time, as Windows sends when a file is only read or its attributes change
      chmodSync(file, 0o444)
      chmodSync(file, 0o666)
      writeFileSync(join(dir, 'main.test.ts'), 'test')
      await settle()
      expect(changes).toEqual([])
      writeFileSync(file, 'export const a = 2')
      await settle()
      expect(changes).toContain('main.ts')
    } finally {
      watcher.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('the catalogue', () => {
  it('reads the cell address from its env file', () => {
    expect(portOf('# local\nPORT=7101\nDATABASE_URL=postgres://x')).toBe(7101)
    expect(portOf('DATABASE_URL=postgres://x')).toBeNull()
  })
})
