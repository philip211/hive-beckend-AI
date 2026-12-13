/**
 * The client SDK: how a frontend enters the hive and reaches its data.
 * - createHive (hive.ts): the object a frontend keeps; data, live queries, sign-in, server functions, files.
 * - connectHive: the same after the handshake has happened (await it to know the hive answers).
 * - openSession (handshake.ts): the handshake alone, for tools that only check it.
 */
import { createHive, type HiveOptions } from './hive.ts'

export * from './handshake.ts'
export * from './hive.ts'

export const connectHive = async <Schema extends Record<string, object> = Record<string, Record<string, unknown>>, Buckets extends string = string>(options: HiveOptions) => {
  const hive = createHive<Schema, Buckets>(options)
  await hive.ready()
  return hive
}
