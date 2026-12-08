import type { CellManifest } from '@hive/contracts'

/** A consuming cell, shared by the unit and integration tests. */
export const manifest: CellManifest = {
  apiVersion: 'hive/v1',
  kind: 'Cell',
  id: 'letok.receipts.v1',
  template: { name: 'node-cell', version: '0.1.0', digest: `sha256:${'b'.repeat(64)}` },
  app: 'letok',
  role: 'logic',
  class: 'mantle',
  provides: [],
  consumes: [{ subject: 'app.letok.orders.created.v1', schema: 'letok.orders.created@1' }],
  emits: [{ subject: 'app.letok.receipts.issued.v1', schema: 'letok.receipts.issued@1' }],
  data: { tables: [{ name: 'receipts', access: 'rw' }], personalData: false },
  egress: [],
  resources: { cpu: '100m', memory: '128Mi', maxInstances: 2, minInstances: 0 },
  slo: { p95Ms: 2000, errorRate: 0.01 },
  threshold: { min: 0.2, max: 0.9 },
}
