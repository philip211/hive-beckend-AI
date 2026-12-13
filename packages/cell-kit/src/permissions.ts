import { cellName, deadLetterTopic, pollenTopic, vitalsTopic, type CellManifest } from '@hive/contracts'

/**
 * Rights of a cell, derived from its manifest and nothing else. A cell may publish only its own
 * topics, its signals, its registration and vitals, and work with its own durable consumers.
 */

export const APP_STREAM = 'HIVE_APP'

/** The cell's identity in the bus and in Postgres: user `letok-orders`, role `letok-orders`. */
export const cellPrincipal = (manifest: Pick<CellManifest, 'id' | 'app'>) => `${manifest.app}-${cellName(manifest)}`

/** Durable consumer of one cell for one topic: `letok-receipts--app-letok-orders-created-v1`. */
export const durableName = (manifest: Pick<CellManifest, 'id' | 'app'>, topic: string) => `${cellPrincipal(manifest)}--${topic.replaceAll('.', '-')}`

/** Signals every cell listens to: the hive's alarms and mode changes. */
const LISTENS = ['hive.sig.>', 'hive.sys.threat.level', 'hive.sys.winter.>']

export const natsPermissions = (manifest: CellManifest) => {
  const cell = cellName(manifest)
  const publish = [
    ...manifest.emits.map((entry) => entry.subject),
    // any signal, but only from this cell: hive.sig.<signal>.<app>.<cell>
    `hive.sig.*.${manifest.app}.${cell}`,
    'hive.sys.cell.register',
    vitalsTopic(manifest.id),
    // pollen (ADR-0010): its own summaries, on core NATS
    pollenTopic(manifest.app, cell),
    // JetStream API: account info, and only the cell's own durable consumers
    '$JS.API.INFO',
  ]
  for (const { subject } of manifest.consumes) {
    const durable = durableName(manifest, subject)
    publish.push(
      `$JS.API.CONSUMER.INFO.${APP_STREAM}.${durable}`,
      `$JS.API.CONSUMER.CREATE.${APP_STREAM}.${durable}.>`,
      `$JS.API.CONSUMER.CREATE.${APP_STREAM}.${durable}`,
      `$JS.API.CONSUMER.DURABLE.CREATE.${APP_STREAM}.${durable}`,
      `$JS.API.CONSUMER.MSG.NEXT.${APP_STREAM}.${durable}`,
      `$JS.ACK.${APP_STREAM}.${durable}.>`,
      deadLetterTopic(subject),
    )
  }
  const calls = (manifest.calls ?? []).map((call) => callTopic(manifest.app, cell, call.name))
  // allow_responses: a cell answering calls may reply to the request it received, and to nothing else.
  return { publish: { allow: publish }, subscribe: { allow: ['_INBOX.>', ...LISTENS, ...calls] }, allowResponses: calls.length > 0 }
}

/** Where a server function is asked: hive.call.<app>.<cell>.<name>. */
export const callTopic = (app: string, cell: string, name: string) => `hive.call.${app}.${cell}.${name}`

const quote = (value: string) => JSON.stringify(value)

/** The cell's user entry for nats.conf. */
export const natsUserBlock = (manifest: CellManifest, password: string) => {
  const { publish, subscribe, allowResponses } = natsPermissions(manifest)
  const list = (items: string[]) => items.map((item) => `            ${quote(item)}`).join(',\n')
  return [
    `      # ${manifest.id}: generated from its manifest`,
    `      {`,
    `        user: ${quote(cellPrincipal(manifest))}, password: ${quote(password)}`,
    `        permissions: {`,
    `          publish: { allow: [\n${list(publish.allow)}\n          ] }`,
    `          subscribe: { allow: [\n${list(subscribe.allow)}\n          ] }`,
    ...(allowResponses ? ['          allow_responses: true'] : []),
    `        }`,
    `      }`,
  ].join('\n')
}

/**
 * Postgres layout (ADR-0004): one database per app, one schema per cell, one role per cell.
 * Postgres keeps apps apart (no query crosses databases without FDW); schema privileges keep the
 * cells of one app out of each other's tables. RLS is for end users' rows, not for this boundary.
 */
export const databaseName = (manifest: Pick<CellManifest, 'app'>) => manifest.app
export const schemaName = (manifest: Pick<CellManifest, 'id'>) => cellName(manifest)

export const ident = (name: string) => `"${name.replaceAll('"', '""')}"`
export const literal = (value: string) => `'${value.replaceAll("'", "''")}'`

/**
 * Grants for a role that runs the cell: its schema and, inside it, only the tables in data.tables
 * plus the outbox and processed_events. The role's search_path is set per database, so it applies
 * when PgBouncer opens a server connection and survives transaction pooling. In development the
 * cell's role also owns its schema; a deployment can keep a separate migration owner and give the
 * runtime role only these grants.
 */
export const postgresGrants = (manifest: CellManifest, role = cellPrincipal(manifest)) => {
  const schema = ident(schemaName(manifest))
  const tables = [...manifest.data.tables, { name: 'outbox', access: 'rw' as const }, { name: 'processed_events', access: 'rw' as const }]
  return [
    `GRANT USAGE ON SCHEMA ${schema} TO ${ident(role)};`,
    `REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${ident(role)};`,
    ...tables.map(({ name, access }) => `GRANT ${access === 'rw' ? 'SELECT, INSERT, UPDATE, DELETE' : 'SELECT'} ON ${schema}.${ident(name)} TO ${ident(role)};`),
    `ALTER ROLE ${ident(role)} IN DATABASE ${ident(databaseName(manifest))} SET search_path = ${schema};`,
  ]
}

/**
 * Creates the layout for a set of cells: roles for the whole cluster, then per app database the
 * statements to run while connected to it. Nobody but the app's cells may connect to its database,
 * and the public schema is closed, so a cell's tables can only land in its own schema.
 */
export const postgresSetup = (manifests: CellManifest[], password: (manifest: CellManifest) => string) => {
  const cluster: string[] = []
  const databases: Record<string, string[]> = {}
  for (const manifest of manifests) {
    cluster.push(`CREATE ROLE ${ident(cellPrincipal(manifest))} LOGIN PASSWORD ${literal(password(manifest))};`)
  }
  const apps = [...new Set(manifests.map(databaseName))]
  for (const app of apps) {
    const cells = manifests.filter((manifest) => databaseName(manifest) === app)
    const roles = cells.map((manifest) => ident(cellPrincipal(manifest))).join(', ')
    cluster.push(`CREATE DATABASE ${ident(app)};`, `REVOKE ALL ON DATABASE ${ident(app)} FROM PUBLIC;`, `GRANT CONNECT ON DATABASE ${ident(app)} TO ${roles};`)
    databases[app] = [
      'REVOKE ALL ON SCHEMA public FROM PUBLIC;',
      ...cells.flatMap((manifest) => {
        const role = ident(cellPrincipal(manifest))
        const schema = ident(schemaName(manifest))
        return [`CREATE SCHEMA ${schema} AUTHORIZATION ${role};`, `ALTER ROLE ${role} IN DATABASE ${ident(app)} SET search_path = ${schema};`]
      }),
    ]
  }
  return { cluster, databases }
}
