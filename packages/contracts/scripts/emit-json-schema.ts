/**
 * Writes every schema of the contract as a JSON Schema file into dist/json-schema, so services in
 * other languages, contract tests and a schema registry read the same definitions the TypeScript
 * code is typed from.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TSchema } from 'typebox'
import { CellManifest, EVENTS, HiveConfig, HiveEvent, Plan, PROTOCOL_VERSION, PUBLISHED_STREAM_MESSAGES, SIGNALS, SYSTEM_EVENTS } from '../src/index.ts'

const out = join(import.meta.dirname, '..', 'dist', 'json-schema')
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

const files: Record<string, TSchema> = {
  'cell-manifest.json': CellManifest,
  'hive-event.json': HiveEvent,
  'hive-config.json': HiveConfig,
  'plan.json': Plan,
  ...Object.fromEntries(Object.entries(PUBLISHED_STREAM_MESSAGES).map(([type, schema]) => [`stream/${type}@${PROTOCOL_VERSION}.json`, schema])),
  ...Object.fromEntries([...EVENTS, ...SIGNALS, ...SYSTEM_EVENTS].map((event) => [`events/${event.schemaref}.json`, event.schema])),
}

for (const [name, schema] of Object.entries(files)) {
  const path = join(out, name)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, `${JSON.stringify({ $schema: 'https://json-schema.org/draft/2020-12/schema', ...schema }, null, 2)}\n`)
}
console.log(`wrote ${Object.keys(files).length} schemas to ${out}`)
