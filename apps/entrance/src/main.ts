import cluster from 'node:cluster'

/**
 * Starts the entrance (serve.ts tells how it is configured). HIVE_ENTRANCE_WORKERS=N runs it in N processes
 * on one port (primary.ts): the work of the doors, the tokens and the data capability spreads over N cores.
 * By default one process, as before.
 */
const workers = Math.max(1, Math.floor(Number(process.env.HIVE_ENTRANCE_WORKERS ?? 1)) || 1)

if (workers > 1 && cluster.isPrimary) {
  const { startPrimary } = await import('./primary.ts')
  startPrimary(workers)
} else {
  await import('./serve.ts')
}
