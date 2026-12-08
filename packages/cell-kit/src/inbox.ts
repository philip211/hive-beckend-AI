import { withTransaction, type Pool, type PoolClient } from './db.ts'

/**
 * Idempotent consumers. The bus delivers at least once, so a handler may see an event again after a
 * redelivery or an outbox replay. The handler's own writes and the record that the event was
 * processed commit in one transaction: a repeat finds the record and does nothing, and a crash
 * halfway leaves neither, so the redelivery does the whole work once.
 */

export const PROCESSED_EVENTS_MIGRATION = {
  id: 'kit_0002_processed_events',
  sql: `
    CREATE TABLE processed_events (
      consumer text NOT NULL,
      event_id uuid NOT NULL,
      processed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (consumer, event_id)
    );
  `,
}

export type Outcome = 'processed' | 'duplicate'

/** Runs work for an event at most once per consumer. */
export const handleOnce = (pool: Pool, consumer: string, eventId: string, work: (client: PoolClient) => Promise<void>): Promise<Outcome> =>
  withTransaction(pool, async (client) => {
    const { rowCount } = await client.query('INSERT INTO processed_events (consumer, event_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [consumer, eventId])
    if (rowCount === 0) return 'duplicate'
    await work(client)
    return 'processed'
  })
