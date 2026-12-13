import type { Door } from '@hive/door'

/**
 * The instances of one cell. Every change goes through readiness: a new instance takes requests
 * only once it answers ready, and one leaving is taken out of rotation before it is asked to drain.
 *
 * - scale(from, to) applies a capacity plan, compare-and-set: it changes nothing unless the cell has
 *   exactly `from` instances, so a stale plan cannot double a change. If the new instance never
 *   becomes ready, it is stopped and the cell keeps what it had: the plan's rollback, applied at once.
 * - An instance that exits on its own is replaced, so the cell keeps the number the last plan set.
 *   Replacements back off, so a cell that cannot start does not spin.
 * - restart() rolls a new build through: one new instance up and ready, then one old one out.
 * - canary(from, to, share) tries a capacity plan on part of the cell and holds it until promote()
 *   or abort(): adding, the new instance gets `share` of the requests; removing, the leaving instance
 *   is taken out of rotation but kept running, so putting it back costs nothing. No other change
 *   runs meanwhile; a rollout waits for the verdict.
 */

export type Instance = {
  id: string
  port: number
  /** True once the instance answers ready; false if it exits or the time runs out first. */
  ready: (timeoutMs: number) => Promise<boolean>
  /** Asks the instance to drain and waits for its exit, forcing it after a while. */
  stop: () => Promise<void>
  /** Settles when the process exits, for whatever reason. */
  exited: Promise<void>
  /** Writes down that the instance is a canary's (or no longer), so the next orchestrator knows (registry.ts). */
  mark?: (trial: 'canary' | 'held' | null) => void
  /** What an adopted instance was marked by the orchestrator before: a canary's, its window and verdict lost. */
  trial?: 'canary' | 'held'
}

export type Runner = () => Promise<Instance>

export type Outcome = { applied: boolean; reason: string }

/** A canary in progress: the instance added (on its share of requests) or the one held out of rotation. */
type Trial = { kind: 'added' | 'held'; instance: Instance; share: number; from: number; to: number; lost: boolean }

/**
 * How long a new instance may take to answer ready. Measured on a Windows dev machine with real-time
 * antivirus: loading the cell's modules alone takes 10–25 s, and longer while the database is under
 * the very load the new instance is meant to relieve. 30 s rolled back healthy instances.
 */
export const READY_TIMEOUT_MS = Number(process.env.HIVE_READY_TIMEOUT_MS ?? 90_000)

export const createPool = ({
  name,
  runner,
  front,
  log,
  readyTimeoutMs = READY_TIMEOUT_MS,
  backoffMs = [1_000, 2_000, 5_000, 10_000, 30_000],
}: {
  name: string
  runner: Runner
  front: Pick<Door, 'route'>
  log: (line: string) => void
  readyTimeoutMs?: number
  backoffMs?: number[]
}) => {
  let serving: Instance[] = []
  const retired = new Set<Instance>()
  let changing = false
  /** Code changed while another change ran: one more rollout once it is done, so no build is skipped. */
  let rolloutWaiting = false
  let closing = false
  let failures = 0
  let trial: Trial | null = null

  const route = () =>
    front.route(
      serving.map((instance) => instance.port),
      trial?.kind === 'added' && !trial.lost ? { port: trial.instance.port, share: trial.share } : undefined,
    )

  /** Starts one instance and waits for it to be ready; a failed start is stopped and gives null. */
  const launch = async (): Promise<Instance | null> => {
    const instance = await runner()
    if (await instance.ready(readyTimeoutMs)) {
      void instance.exited.then(() => lost(instance))
      return instance
    }
    retired.add(instance)
    await instance.stop()
    return null
  }

  const retire = async (instance: Instance) => {
    retired.add(instance)
    await instance.stop()
  }

  /** An instance exited without being asked: take it out and start a replacement, backing off. */
  const lost = (instance: Instance) => {
    if (retired.has(instance) || closing) return
    // A canary that dies is the canary's verdict, not a reason to start another instance.
    if (trial?.instance === instance) {
      trial.lost = true
      route()
      return log(`${name}#${instance.id}, the canary, exited on its own`)
    }
    serving = serving.filter((candidate) => candidate !== instance)
    route()
    log(`${name}#${instance.id} exited on its own; starting a replacement`)
    void heal()
  }

  const heal = async (): Promise<void> => {
    const delay = backoffMs[Math.min(failures, backoffMs.length - 1)] ?? 1_000
    await new Promise((resolve) => setTimeout(resolve, delay))
    if (closing) return
    const replacement = await launch().catch(() => null)
    if (!replacement) {
      failures++
      log(`${name}: the replacement did not become ready; trying again`)
      return heal()
    }
    failures = 0
    serving = [...serving, replacement]
    route()
    log(`${name}#${replacement.id} replaced the lost instance`)
  }

  /** Ends a change; a rollout that waited for it starts now. */
  const finish = () => {
    changing = false
    if (!rolloutWaiting || closing) return
    rolloutWaiting = false
    void self.restart()
  }

  const self = {
    count: () => serving.length,
    ports: () => serving.map((instance) => instance.port),
    /**
     * Instances the supervisor before this one left running (registry.ts), checked ready: they serve at
     * once, before any new one is started, and an adopted one that exits is replaced like any other.
     *
     * A canary's instance is not taken for an ordinary one: its window and verdict went with the old
     * orchestrator, so the trial goes back as an abort would take it. An added canary is stopped (it never
     * counted toward the cell); a held one returns to rotation. The quorum asks for the canary again if
     * the plan is still open.
     */
    adopt: async (instances: Instance[]) => {
      const back: Instance[] = []
      for (const instance of instances) {
        if (instance.trial === 'canary') {
          log(`${name}#${instance.id} was a canary when the last orchestrator went: its verdict is lost, so it is taken back (stopped); the quorum asks again if the plan is open`)
          back.push(instance)
          continue
        }
        if (instance.trial === 'held') {
          log(`${name}#${instance.id} was held out of rotation for a canary when the last orchestrator went: back in rotation`)
          instance.mark?.(null)
        }
        void instance.exited.then(() => lost(instance))
        serving = [...serving, instance]
      }
      route()
      await Promise.all(back.map(retire))
    },
    /** Brings the cell up to `count` instances at start, the adopted ones counted. */
    start: async (count: number) => {
      while (serving.length < count) {
        const instance = await launch()
        if (!instance) throw new Error(`${name}: an instance did not become ready in ${readyTimeoutMs / 1000} s`)
        serving = [...serving, instance]
        route()
      }
    },
    scale: async (from: number, to: number): Promise<Outcome> => {
      if (changing) return { applied: false, reason: `у ${name} уже идёт другое изменение: ничего не менял` }
      if (serving.length !== from) return { applied: false, reason: `план рассчитан на ${from} экз., а у ${name} сейчас ${serving.length}: ничего не менял` }
      changing = true
      try {
        if (to > from) {
          const added = await launch()
          if (!added) return { applied: false, reason: `новый экземпляр ${name} не стал готов за ${readyTimeoutMs / 1000} с: откат, остаётся ${from}` }
          serving = [...serving, added]
          route()
          return { applied: true, reason: `${name}: ${from} → ${to}, экземпляр ${added.id} принимает запросы` }
        }
        const leaving = serving[serving.length - 1]!
        serving = serving.slice(0, -1)
        route()
        await retire(leaving)
        return { applied: true, reason: `${name}: ${from} → ${to}, экземпляр ${leaving.id} снят с трафика и остановлен` }
      } finally {
        finish()
      }
    },
    /** The instance a running canary is on, or null. */
    canaryInstance: () => (trial ? trial.instance.id : null),
    canary: async (from: number, to: number, share: number): Promise<Outcome & { instance?: string }> => {
      if (changing) return { applied: false, reason: `у ${name} уже идёт другое изменение: канарейку не запускал` }
      if (serving.length !== from) return { applied: false, reason: `план рассчитан на ${from} экз., а у ${name} сейчас ${serving.length}: канарейку не запускал` }
      changing = true
      if (to > from) {
        const added = await launch().catch(() => null)
        if (!added) {
          finish()
          return { applied: false, reason: `новый экземпляр ${name} не стал готов за ${readyTimeoutMs / 1000} с: канарейки нет, остаётся ${from}` }
        }
        trial = { kind: 'added', instance: added, share, from, to, lost: false }
        added.mark?.('canary')
        route()
        return { applied: true, instance: added.id, reason: `${name}#${added.id} готов и получает ${Math.round(share * 100)}% запросов` }
      }
      const held = serving[serving.length - 1]!
      serving = serving.slice(0, -1)
      trial = { kind: 'held', instance: held, share, from, to, lost: false }
      held.mark?.('held')
      route()
      return { applied: true, instance: held.id, reason: `${name}#${held.id} выведен из ротации, но работает: остальные несут всю нагрузку` }
    },
    /** The verdict was yes: the canary becomes the change. */
    promote: async (): Promise<Outcome> => {
      const running = trial
      if (!running) return { applied: false, reason: `у ${name} нет канарейки: ничего не менял` }
      trial = null
      try {
        if (running.kind === 'added') {
          if (running.lost) {
            route()
            return { applied: false, reason: `канарейка ${name}#${running.instance.id} упала до вердикта: остаётся ${running.from}` }
          }
          serving = [...serving, running.instance]
          running.instance.mark?.(null)
          route()
          return { applied: true, reason: `${name}: ${running.from} → ${running.to}, канарейка ${running.instance.id} получает полную долю` }
        }
        route()
        await retire(running.instance)
        return { applied: true, reason: `${name}: ${running.from} → ${running.to}, экземпляр ${running.instance.id} остановлен после канарейки` }
      } finally {
        finish()
      }
    },
    /** The verdict was no, or never came: everything goes back as it was. */
    abort: async (): Promise<string> => {
      const running = trial
      if (!running) return `у ${name} нет канарейки`
      trial = null
      try {
        if (running.kind === 'added') {
          route()
          await retire(running.instance)
          return `${name}: канарейка ${running.instance.id} остановлена, остаётся ${running.from}`
        }
        if (running.lost) {
          route()
          void heal()
          return `${name}: выведенный экземпляр ${running.instance.id} упал, запускаю замену`
        }
        serving = [...serving, running.instance]
        running.instance.mark?.(null)
        route()
        return `${name}: экземпляр ${running.instance.id} вернулся в ротацию, остаётся ${running.from}`
      } finally {
        finish()
      }
    },
    /** A rolling restart: each old instance leaves only after its replacement is ready. */
    restart: async () => {
      if (changing) {
        rolloutWaiting = true
        return log(`${name}: a change is running; the new build rolls out after it`)
      }
      changing = true
      try {
        for (const old of [...serving]) {
          const fresh = await launch()
          if (!fresh) return log(`${name}: the new build did not become ready; the old instances keep serving`)
          serving = serving.map((instance) => (instance === old ? fresh : instance))
          route()
          await retire(old)
        }
        log(`${name}: ${serving.length} instance(s) on the new build`)
      } finally {
        finish()
      }
    },
    stop: async () => {
      closing = true
      const all = trial ? [...serving, trial.instance] : serving
      serving = []
      trial = null
      route()
      await Promise.all(all.map(retire))
    },
  }
  return self
}
