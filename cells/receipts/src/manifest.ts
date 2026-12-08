import { OrderCreated, ReceiptIssued, type CellManifest } from '@hive/contracts'

/**
 * cells/receipts as the hive knows it: reads order events through its own durable consumer and
 * publishes receipts. Class mantle: in winter it sleeps and orders wait for it in the stream.
 * The digest is a development placeholder until the image is built and signed.
 */
export const manifest: CellManifest = {
  apiVersion: 'hive/v1',
  kind: 'Cell',
  id: 'letok.receipts.v1',
  template: { name: 'node-cell', version: '0.1.0', digest: `sha256:${'0'.repeat(64)}` },
  app: 'letok',
  role: 'logic',
  class: 'mantle',
  provides: [],
  consumes: [{ subject: OrderCreated.topic, schema: OrderCreated.schemaref }],
  emits: [{ subject: ReceiptIssued.topic, schema: ReceiptIssued.schemaref }],
  data: { tables: [{ name: 'receipts', access: 'rw' }], personalData: false },
  egress: [],
  resources: { cpu: '100m', memory: '128Mi', maxInstances: 2, minInstances: 0 },
  slo: { p95Ms: 2000, errorRate: 0.01 },
  threshold: { min: 0.2, max: 0.9 },
}
