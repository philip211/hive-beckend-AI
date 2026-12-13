import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { checkMessage, compileCheck } from '@hive/contracts/validate'
import { HiveMessage, type SignalKind } from '@hive/contracts'

const readable = compileCheck(HiveMessage, 'message')
import { startHiveSimulation } from './hiveSimulation.ts'

/** One full scripted cycle plus a little, in simulated time. */
const CYCLE_MS = 140_000

describe('hive simulation', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date', 'performance'] })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const run = (ms: number) => {
    const messages: HiveMessage[] = []
    const simulation = startHiveSimulation(240, (message) => messages.push(message))
    vi.advanceTimersByTime(ms)
    simulation.stop()
    return { messages, simulation }
  }

  it('starts with a snapshot of every cell and the hive state', () => {
    const { messages } = run(0)
    const [first] = messages
    expect(first.type).toBe('snapshot')
    if (first.type !== 'snapshot') return
    expect(first.cells).toHaveLength(240)
    expect(first.hive?.apps.reduce((sum, app) => sum + app.instances, 0)).toBe(240)
  })

  it('only ever sends frames a 1.x dashboard reads', () => {
    const { messages } = run(CYCLE_MS)
    const problems = messages.map((message) => readable(JSON.parse(JSON.stringify(message)))).filter(Boolean)
    expect([...new Set(problems)]).toEqual([])
  })

  it('only ever sends frames that match the schema registry', () => {
    const { messages } = run(CYCLE_MS)
    const problems = messages.map((message) => checkMessage(JSON.parse(JSON.stringify(message)))).filter(Boolean)
    expect([...new Set(problems)]).toEqual([])
  })

  it('gives every signal its own id, and one chain of decisions one trace', () => {
    const { messages } = run(CYCLE_MS)
    const signals = messages.flatMap((message) => (message.type === 'signal' ? [message.signal] : []))
    expect(new Set(signals.map((signal) => signal.id)).size).toBe(signals.length)
    const traceOf = (kind: SignalKind) => signals.find((signal) => signal.kind === kind)?.traceId
    expect(traceOf('breaker-open')).toBe(traceOf('stop-signal'))
    expect(traceOf('breaker-open')).toBe(traceOf('breaker-closed'))
    expect(traceOf('queen-silent')).toBe(traceOf('queen-elected'))
    expect(traceOf('winter')).toBe(traceOf('spring'))
    expect(traceOf('quarantine')).not.toBe(traceOf('winter'))
  })

  it('explains every reaction of the hive with a cause', () => {
    const { messages } = run(CYCLE_MS)
    const silent = messages.flatMap((message) =>
      message.type === 'signal' && message.signal.kind !== 'queen-heartbeat' && !message.signal.cause ? [message.signal.kind] : [],
    )
    expect(silent).toEqual([])
  })

  it('plays every mechanism of the scenario within one cycle', () => {
    const { messages } = run(CYCLE_MS)
    const kinds = new Set(messages.flatMap((message) => (message.type === 'signal' ? [message.signal.kind] : [])))
    const expected: SignalKind[] = [
      'tremble',
      'plan-proposed',
      'promoted',
      'plan-approved',
      'quarantine',
      'respawn',
      'alarm',
      'queen-silent',
      'queen-elected',
      'winter',
      'spring',
      'dance',
      'breaker-open',
      'stop-signal',
      'breaker-closed',
      'swarm-started',
      'swarm-settled',
      'queen-heartbeat',
    ]
    expected.forEach((kind) => expect(kinds, kind).toContain(kind))
  })

  it('names the recruits of every dance', () => {
    const { messages } = run(CYCLE_MS)
    const dances = messages.flatMap((message) => (message.type === 'signal' && message.signal.kind === 'dance' ? [message.signal] : []))
    expect(dances.length).toBeGreaterThan(5)
    dances.forEach((dance) => {
      expect(dance.cellId).toBeTruthy()
      expect(dance.cellIds?.length).toBeGreaterThanOrEqual(1)
    })
  })

  it('gives a late snapshot the current state, swarm included', () => {
    const { simulation } = run(122_000)
    const snapshot = simulation.snapshot()
    expect(snapshot.cells).toHaveLength(240)
    expect(snapshot.hive?.swarm?.stage).toBe('migrating')
  })

  it('reports where the scenario is, with its chapters', () => {
    const { messages } = run(5_000)
    const scenarios = messages.flatMap((message) => (message.type === 'scenario' ? [message.scenario] : []))
    expect(scenarios.length).toBeGreaterThanOrEqual(5)
    const last = scenarios.at(-1)!
    expect(last.second).toBeGreaterThan(3.5)
    expect(last.second).toBeLessThan(5.5)
    expect(last.chapters.map((chapter) => chapter.at)).toEqual([...last.chapters.map((chapter) => chapter.at)].sort((a, b) => a - b))
    last.chapters.forEach((chapter) => expect(chapter.at).toBeLessThan(last.cycleSeconds))
  })

  it('jumps to a chapter: calms the hive first, then plays it', () => {
    const messages: HiveMessage[] = []
    const simulation = startHiveSimulation(240, (message) => messages.push(message))
    vi.advanceTimersByTime(75_000)
    expect(simulation.snapshot().hive?.mode).toBe('winter')

    messages.length = 0
    simulation.jump(86)
    expect(simulation.snapshot().hive?.mode).toBe('summer')
    const reported = messages.find((message) => message.type === 'scenario')
    expect(reported?.type === 'scenario' && reported.scenario.second).toBeCloseTo(85.4, 1)

    vi.advanceTimersByTime(2_000)
    simulation.stop()
    const kinds = messages.flatMap((message) => (message.type === 'signal' ? [message.signal.kind] : []))
    expect(kinds).toContain('breaker-open')
    expect(kinds).not.toContain('spring')
  })

  it('undoes a swarm when jumping away from it', () => {
    const messages: HiveMessage[] = []
    const simulation = startHiveSimulation(240, (message) => messages.push(message))
    vi.advanceTimersByTime(122_000)
    expect(simulation.snapshot().hive?.swarm).not.toBeNull()
    simulation.jump(6)
    simulation.stop()
    const hive = simulation.snapshot().hive
    expect(hive?.swarm).toBeNull()
    expect(hive?.apps.reduce((sum, app) => sum + app.instances, 0)).toBe(240)
  })

  it('plays storage evolution: the hive applies the cache and the index, and a class C change waits for a person', () => {
    const at = (ms: number) => {
      const simulation = startHiveSimulation(240, () => {})
      vi.advanceTimersByTime(ms)
      simulation.stop()
      return simulation.snapshot().hive?.storage ?? []
    }
    expect(at(10_000)).toEqual([])

    const midway = at(55_000)
    expect(midway.map((change) => [change.rule, change.status])).toEqual([
      ['index', 'applied'],
      ['cache', 'applied'],
    ])
    const index = midway[0]
    expect(index.forecast[0]).toMatchObject({ metric: 'statement_mean_ms', from: 380, to: 12, source: 'replay' })
    expect(index.measured?.[0]).toEqual({ metric: 'statement_mean_ms', value: 13.1 })

    const late = at(100_000)
    expect(late.map((change) => [change.rule, change.risk, change.status])).toEqual([
      ['partition', 'C', 'waiting'],
      ['jsonb', 'C', 'waiting'],
      ['index', 'B', 'applied'],
      ['cache', 'A', 'applied'],
    ])
    expect(late[0].checks.at(-1)).toEqual({ key: 'human', state: 'running' })
  })

  it('applies or rejects a storage change a person decides, once', () => {
    const simulation = startHiveSimulation(240, () => {})
    vi.advanceTimersByTime(100_000)
    const [partition, jsonb] = simulation.snapshot().hive?.storage ?? []
    expect(simulation.decide('storage', partition.id, 'approve')).toBeNull()
    expect(simulation.decide('storage', jsonb.id, 'reject')).toBeNull()
    expect(simulation.decide('storage', partition.id, 'reject')).toBe('изменение уже не ждёт решения')
    const decided = simulation.snapshot().hive?.storage ?? []
    simulation.stop()
    expect(decided.find((change) => change.id === partition.id)).toMatchObject({ status: 'applied', checks: expect.arrayContaining([{ key: 'human', state: 'passed' }]) })
    expect(decided.find((change) => change.id === jsonb.id)).toMatchObject({ status: 'rejected', checks: expect.arrayContaining([{ key: 'human', state: 'failed' }]) })
    expect(decided.find((change) => change.id === jsonb.id)?.decidedAt).toEqual(expect.any(Number))
  })

  it('lets a person approve the waiting plan, and says why the scripted one cannot be rejected', () => {
    const simulation = startHiveSimulation(240, () => {})
    vi.advanceTimersByTime(112_000)
    const plan = simulation.snapshot().hive?.plan
    expect(plan?.checks.find((check) => check.key === 'human')?.state).toBe('running')
    if (!plan) return
    expect(simulation.decide('plan', 'some-other-plan', 'approve')).toBe('план уже не ждёт решения')
    expect(simulation.decide('plan', plan.id, 'reject')).toMatch(/отклонить его нельзя/)
    expect(simulation.decide('plan', plan.id, 'approve')).toBeNull()
    expect(simulation.snapshot().hive?.plan?.checks.find((check) => check.key === 'human')?.state).toBe('passed')
    expect(simulation.decide('plan', plan.id, 'approve')).toBe('план уже не ждёт решения')
    simulation.stop()
  })
})

