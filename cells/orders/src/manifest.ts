import { OrderCreated, type CellManifest } from '@hive/contracts'

/**
 * cells/orders as the hive knows it. Its rights come from here and nothing else: NATS may let it
 * publish only app.letok.orders.*, and its database role reaches only the orders table.
 * The digest is a development placeholder until the image is built and signed.
 */
export const manifest: CellManifest = {
  apiVersion: 'hive/v1',
  kind: 'Cell',
  id: 'letok.orders.v1',
  template: { name: 'node-cell', version: '0.1.0', digest: `sha256:${'0'.repeat(64)}` },
  app: 'letok',
  role: 'data',
  class: 'core',
  provides: [
    {
      capability: 'data.orders',
      version: '1.0.0',
      input: { $ref: 'NewOrder' },
      output: { $ref: 'OrderAccepted' },
      idempotent: false,
    },
  ],
  consumes: [],
  calls: [{ name: 'stats', summary: 'Сколько заказов принято всего и за последний час' }],
  emits: [{ subject: OrderCreated.topic, schema: OrderCreated.schemaref }],
  data: { tables: [{ name: 'orders', access: 'rw' }], personalData: true },
  egress: [],
  resources: { cpu: '250m', memory: '256Mi', maxInstances: 4, minInstances: 1 },
  slo: { p95Ms: 150, errorRate: 0.001 },
  threshold: { min: 0.3, max: 0.8 },
  // an order never changes once stored: under pressure the front may answer it from a cache for half a minute
  pressure: { cache: [{ route: 'GET /orders/:id', ttlSeconds: 30 }] },
}
