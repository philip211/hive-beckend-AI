import type { Definition, HiveEvent } from '@hive/contracts'
import type { Static, TObject } from 'typebox'
import { release, type Pool, type PoolClient } from './db.ts'
import type { Log } from './log.ts'
import type { Metrics } from './metrics.ts'

/**
 * Transactional outbox. A cell never publishes to the bus inside a request: it writes the event into
 * the outbox table in the same transaction as its own data, and a relay publishes it afterwards.
 * Either both the order and its event are stored or neither is, so no event is lost and none is sent
 * for data that was rolled back.
 *
 * Delivery is at least once: if the relay dies after publishing but before marking the row, the
 * event goes out again. The bus drops the repeat within its duplicate window (msgID = eventId) and
 * consumers drop it after that (processed_events). Control events (hive.sys.*) go through the outbox
 * too when they record a decision that must not be lost with its transaction.
 */

export const OUTBOX_MIGRATION = {
  id: 'kit_0001_outbox',
  sql: `
    CREATE TABLE outbox (
      event_id uuid PRIMARY KEY,
      topic text NOT NULL,
      envelope jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      published_at timestamptz,
      attempts integer NOT NULL DEFAULT 0,
      last_error text
    );
    -- event ids are UUIDv7, so this index is in creation order and the relay reads it front to back
    CREATE INDEX outbox_unpublished ON outbox (event_id) WHERE published_at IS NULL;
  `,
}

/** Stores an event in the outbox, inside the caller's transaction, with the topic it will go out on. */
export const enqueue = async <Data extends TObject>(client: PoolClient, definition: Definition<Data>, event: HiveEvent<Static<Data>>) => {
  await client.query('INSERT INTO outbox (event_id, topic, envelope) VALUES ($1, $2, $3)', [event.id, definition.topicOf(event), JSON.stringify(event)])
}

export type Publish = (topic: string, event: HiveEvent) => Promise<void>

export type Backlog = { pending: number; oldestMs: number }

/** How many events wait in the outbox and how long the oldest has waited. */
export const backlogOf = async (pool: Pool): Promise<Backlog> => {
  const { rows } = await pool.query<{ pending: string; oldest_ms: number | null }>(
    'SELECT count(*) AS pending, extract(epoch FROM now() - min(created_at)) * 1000 AS oldest_ms FROM outbox WHERE published_at IS NULL',
  )
  return { pending: Number(rows[0].pending), oldestMs: Math.max(0, Math.round(Number(rows[0].oldest_ms ?? 0))) }
}

type Row = { event_id: string; topic: string; envelope: HiveEvent }

/**
 * Publishes one batch: locks the oldest unpublished rows (SKIP LOCKED lets several relay replicas
 * share the work without blocking each other), publishes them in order and marks them. It stops at
 * the first failure so events of one cell keep their order. Returns how many went out.
 */
export const relayBatch = async (pool: Pool, publish: Publish, batchSize = 100) => {
  const client = await pool.connect()
  let failed = false
  try {
    await client.query('BEGIN')
    const { rows } = await client.query<Row>(
      'SELECT event_id, topic, envelope FROM outbox WHERE published_at IS NULL ORDER BY event_id LIMIT $1 FOR UPDATE SKIP LOCKED',
      [batchSize],
    )
    const sent: string[] = []
    let failure: Error | null = null
    for (const row of rows) {
      try {
        await publish(row.topic, row.envelope)
        sent.push(row.event_id)
      } catch (error) {
        failure = error as Error
        await client.query('UPDATE outbox SET attempts = attempts + 1, last_error = $2 WHERE event_id = $1', [row.event_id, failure.message])
        break
      }
    }
    if (sent.length > 0) await client.query('UPDATE outbox SET published_at = now() WHERE event_id = ANY($1::uuid[])', [sent])
    await client.query('COMMIT')
    return { sent: sent.length, failure, full: rows.length === batchSize }
  } catch (error) {
    failed = true
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    release(client, failed)
  }
}

/**
 * Runs the relay until stopped: a batch, then the next one at once if the batch was full, otherwise
 * after a pause. A failure backs off up to maxPauseMs so a bus outage does not hammer Postgres.
 */
export const startOutboxRelay = ({
  pool,
  publish,
  log,
  metrics,
  batchSize = 100,
  pauseMs = 200,
  maxPauseMs = 10_000,
  onBacklog,
}: {
  pool: Pool
  publish: Publish
  log: Log
  metrics?: Metrics
  batchSize?: number
  pauseMs?: number
  maxPauseMs?: number
  /**
   * Called about once a second with what still waits to go out: how many events, and how long the
   * oldest has waited. That wait is the cell's handoff wait, the stimulus of the tremble (3).
   */
  onBacklog?: (backlog: Backlog) => void
}) => {
  const published = metrics?.counter('outbox_published_total', 'Events the outbox relay published')
  const failures = metrics?.counter('outbox_relay_failures_total', 'Outbox batches that stopped on a failure')
  let running = true
  let wake: (() => void) | null = null
  let failuresInARow = 0

  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms)
      wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })

  let measuredAt = 0
  const measure = async () => {
    if (!onBacklog || Date.now() - measuredAt < 1_000) return
    measuredAt = Date.now()
    onBacklog(await backlogOf(pool))
  }

  const loop = (async () => {
    while (running) {
      let pause = pauseMs
      try {
        const { sent, failure, full } = await relayBatch(pool, publish, batchSize)
        published?.inc({}, sent)
        if (failure) throw failure
        failuresInARow = 0
        if (full) pause = 0
        await measure()
      } catch (error) {
        failuresInARow += 1
        failures?.inc()
        pause = Math.min(maxPauseMs, pauseMs * 2 ** failuresInARow)
        log.warn('outbox relay failed, backing off', { error, pauseMs: pause })
      }
      if (running && pause > 0) await sleep(pause)
    }
  })()

  return {
    /** Wakes the relay now, e.g. right after a transaction that enqueued events. */
    poke: () => wake?.(),
    stop: async () => {
      running = false
      wake?.()
      await loop
    },
  }
}
