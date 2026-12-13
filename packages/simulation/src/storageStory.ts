import type { StorageChange, StorageCheckKey } from '@hive/contracts'
import { adviseStorage, toStorageChange, type StorageSnapshot } from '@hive/storage'

/**
 * Storage evolution in the demo (ADR-0009). Two snapshots an hour apart of the pilot's database,
 * shaped like what the collector will read from pg_stat_statements after Docker, go through the real
 * advisor; the scenario then plays each proposal through its checks. Class A and B are applied by the
 * hive; class C stops and waits for a person, and in the demo nobody comes, so it keeps waiting.
 */

const APP = 'letok'
const HOUR = 3600

const snapshots = (now: number): [StorageSnapshot, StorageSnapshot] => {
  const before: StorageSnapshot = {
    app: APP,
    at: now - HOUR * 1000,
    statements: [
      {
        queryId: 'catalog-list',
        query: 'select * from items where visible = $1 order by position',
        schema: 'catalog',
        table: 'items',
        kind: 'read',
        route: 'GET /catalog',
        calls: 0,
        totalMs: 0,
        filters: [{ column: 'visible' }],
        seqScan: true,
      },
      {
        queryId: 'orders-by-date',
        query: 'select * from orders where created_at >= $1 and created_at < $2',
        schema: 'orders',
        table: 'orders',
        kind: 'read',
        route: 'GET /orders',
        calls: 0,
        totalMs: 0,
        filters: [{ column: 'created_at' }],
        seqScan: true,
      },
      {
        queryId: 'orders-by-zone',
        query: "select id from orders where data->'delivery'->>'zone' = $1 and status = $2",
        schema: 'orders',
        table: 'orders',
        kind: 'read',
        calls: 0,
        totalMs: 0,
        filters: [{ column: 'data', path: ['delivery', 'zone'] }],
        seqScan: false,
      },
    ],
    tables: [
      { schema: 'catalog', table: 'items', rows: 4_200, bytes: 6e6, inserts: 0, updates: 0, deletes: 0, partitioned: false, indexes: [{ name: 'items_pkey', columns: ['id'] }] },
      {
        schema: 'orders',
        table: 'orders',
        rows: 2_400_000,
        bytes: 3.1e9,
        inserts: 0,
        updates: 0,
        deletes: 0,
        partitioned: false,
        timeColumn: 'created_at',
        indexes: [
          { name: 'orders_pkey', columns: ['id'] },
          { name: 'orders_status_idx', columns: ['status'] },
        ],
      },
      { schema: 'analytics', table: 'events', rows: 38_000_000, bytes: 2.2e10, inserts: 0, updates: 0, deletes: 0, partitioned: false, timeColumn: 'at', indexes: [{ name: 'events_pkey', columns: ['id'] }] },
    ],
  }
  const after = structuredClone({ ...before, at: now })
  const [catalog, byDate, byZone] = after.statements
  catalog.calls = 520 * HOUR
  catalog.totalMs = catalog.calls * 3.2
  byDate.calls = 3 * HOUR
  byDate.totalMs = byDate.calls * 380
  byZone.calls = 24 * HOUR
  byZone.totalMs = byZone.calls * 46
  const [, orders, events] = after.tables
  orders.inserts = 1.2 * HOUR
  orders.updates = 2 * HOUR
  events.inserts = 2.65 * HOUR // about 1.6 M a week
  return [before, after]
}

/** What the checks found, per rule: the replay's number replaces the rule's guess, then the measurement. */
const OUTCOME: Record<string, { replay?: number[]; measured?: number[] }> = {
  cache: { measured: [9.4] },
  index: { replay: [12, 1.8], measured: [13.1, 1.6] },
  jsonb: { replay: [4.1] },
  partition: {},
}

type Step = [second: number, act: (change: StorageChange) => void]

const runCheck = (key: StorageCheckKey, state: 'running' | 'passed') => (change: StorageChange) => {
  change.checks = change.checks.map((check) => (check.key === key ? { ...check, state } : check))
}

/** The steps of one change, from its proposal: each check runs, then it is applied or waits for a person. */
const stepsOf = (change: StorageChange): Step[] => {
  const outcome = OUTCOME[change.rule] ?? {}
  const steps: Step[] = []
  let at = 1
  for (const check of change.checks) {
    if (check.key === 'human') {
      steps.push([at, runCheck('human', 'running')], [at, (c) => (c.status = 'waiting')])
      return steps
    }
    steps.push([at, runCheck(check.key, 'running')])
    at += check.key === 'auto-rollback' ? 1.5 : 2
    steps.push([at, runCheck(check.key, 'passed')])
    if (check.key === 'hypothetical-index') {
      steps.push([at, (c) => (c.forecast = c.forecast.map((item, i) => (i === 0 ? { ...item, source: 'planner' } : item)))])
    }
    if (check.key === 'traffic-replay' && outcome.replay) {
      const replay = outcome.replay
      steps.push([at, (c) => (c.forecast = c.forecast.map((item, i) => ({ ...item, to: replay[i] ?? item.to, source: 'replay' })))])
    }
    at += 0.5
  }
  steps.push([at, (c) => ((c.status = 'applied'), (c.decidedAt = Date.now()))])
  if (outcome.measured) {
    const measured = outcome.measured
    steps.push([at + 7, (c) => (c.measured = c.forecast.map((item, i) => ({ metric: item.metric, value: measured[i] ?? item.to })))])
  }
  return steps
}

/** When in the cycle each rule's proposal appears. */
const PROPOSED_AT: Record<string, number> = { cache: 16, index: 28, jsonb: 62, partition: 76 }

/**
 * The storage beats of the scenario. `publish` receives the whole list, newest first, after every step.
 */
export const createStorageStory = (publish: (changes: StorageChange[]) => void) => {
  let changes: StorageChange[] = []
  const emit = () => publish(changes.map((change) => structuredClone(change)))

  const beats: [number, () => void][] = [[1, () => ((changes = []), emit())]]
  const [before, after] = snapshots(Date.now())
  for (const proposal of adviseStorage(before, after)) {
    const start = PROPOSED_AT[proposal.rule]
    if (start === undefined) continue
    const template = toStorageChange(proposal)
    beats.push([
      start,
      () => {
        changes = [{ ...structuredClone(template), proposedAt: Date.now() }, ...changes.filter((change) => change.id !== template.id)]
        emit()
      },
    ])
    for (const [offset, act] of stepsOf(template)) {
      beats.push([
        start + offset,
        () => {
          const change = changes.find((item) => item.id === template.id)
          if (!change) return
          act(change)
          emit()
        },
      ])
    }
  }

  /** A person's decision on a change that waits for one: applied (measured as forecast) or rejected. */
  const decide = (id: string, decision: 'approve' | 'reject') => {
    const change = changes.find((item) => item.id === id)
    if (!change || change.status !== 'waiting') return false
    change.checks = change.checks.map((check) => (check.key === 'human' ? { ...check, state: decision === 'approve' ? 'passed' : 'failed' } : check))
    change.status = decision === 'approve' ? 'applied' : 'rejected'
    change.decidedAt = Date.now()
    emit()
    return true
  }

  return {
    beats,
    decide,
    /** A jump calms the hive: storage starts over with it. */
    reset: () => {
      changes = []
      emit()
    },
  }
}
