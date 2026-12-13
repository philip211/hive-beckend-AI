import type { BackupPoint } from '@hive/contracts'
import { composeFile, docker, lastLine, livePsql, mustSucceed, POSTGRES_IMAGE, walgEnv } from './docker.ts'
import { listBackupDetails, listBackups, presentLine, takeBackup } from './jobs.ts'
import { backupFor, onHistory, postgresMoment, timelineOf } from './walg.ts'

/**
 * Replacing the live hive's data with a moment from the backups (`npm run hive -- backup restore`).
 * The one destructive operation of the keeper, so it is never scheduled and never reachable from the
 * console: a person runs it on the machine, after confirming. What it replaces is backed up first.
 */

export const POSTGRES_VOLUME = process.env.HIVE_POSTGRES_VOLUME ?? 'hive_postgres'
const RECOVERY_TIMEOUT_MS = Number(process.env.HIVE_RESTORE_TIMEOUT_MS ?? 15 * 60_000)
/** Settings the restore leaves in postgresql.auto.conf; reset after the promotion so the next start is a normal one. */
const RECOVERY_SETTINGS = ['restore_command', 'recovery_target', 'recovery_target_time', 'recovery_target_action', 'recovery_target_timeline', 'archive_mode']

export type RestoreAim = { to?: number; backup?: string }
export { postgresMoment }

/** `timeline`: the line to follow; a named backup keeps its own, a moment follows the hive's present one. */
export type RestorePlan = { backup: string; moment: string | 'immediate' | null; label: string; timeline?: number }

/**
 * Which base backup and how far into the log. A named backup is restored to its own end; a moment, from
 * the newest backup finished before it; neither means everything there is. A moment or the end of the
 * log counts only backups on the history of the hive's present timeline (`usable`): after an earlier
 * restore, the backups of the line it left cannot reach the present. A named backup goes to its own end
 * on its own line, whichever that is: that is how a safety backup puts back what a restore replaced.
 * Throws in words a person can act on.
 */
export const planRestore = (all: BackupPoint[], aim: RestoreAim, now = Date.now(), usable: (name: string) => boolean = () => true): RestorePlan => {
  if (!all.length) throw new Error('в хранилище нет ни одного бэкапа: восстанавливать не из чего')
  const points = all.filter((point) => usable(point.name))
  if (aim.backup !== undefined && aim.to !== undefined) throw new Error('нужно что-то одно: --to <момент> или --backup <имя>')
  if (aim.backup !== undefined) {
    const point = all.find((candidate) => candidate.name === aim.backup)
    if (!point) throw new Error(`бэкапа ${aim.backup} нет; есть: ${all.map((candidate) => candidate.name).join(', ')}`)
    return { backup: point.name, moment: 'immediate', label: `конец бэкапа ${point.name} (${new Date(point.at).toISOString()})`, ...(Number.isFinite(timelineOf(point.name)) ? { timeline: timelineOf(point.name) } : {}) }
  }
  if (!points.length) throw new Error('ни один бэкап не лежит на истории нынешней линии улья: сделайте свежий (npm run hive -- backup now)')
  if (aim.to === undefined) {
    const latest = [...points].sort((a, b) => b.at - a.at)[0]!
    return { backup: latest.name, moment: null, label: 'конец журнала в хранилище' }
  }
  if (!Number.isFinite(aim.to)) throw new Error('момент не разобран: нужен ISO 8601, например 2026-12-09T16:18:00Z')
  if (aim.to > now) throw new Error('этот момент ещё не наступил')
  const point = backupFor(points, aim.to)
  if (!point) throw new Error(`самый ранний момент для восстановления — ${new Date(Math.min(...points.map((candidate) => candidate.at))).toISOString()}`)
  return { backup: point.name, moment: postgresMoment(aim.to), label: new Date(aim.to).toISOString() }
}

const compose = (args: string[], timeoutMs?: number) => docker(['compose', '-f', composeFile, ...args], timeoutMs)

/** Waits until every segment written so far is in the storage: after this, stopping loses nothing. */
const flushLog = async (say: (line: string) => void) => {
  // The segment holding the last byte written. With nothing written since the last switch (right after
  // the safety backup) pg_switch_wal does nothing and returns the start of the segment in use, which is
  // not finished and would never be archived: one byte back is the segment that is.
  const segment = mustSucceed('switch log', await livePsql('hive', 'select pg_walfile_name(pg_switch_wal() - 1)')).trim()
  const deadline = Date.now() + 2 * 60_000
  while (Date.now() < deadline) {
    const archived = (await livePsql('hive', "select coalesce(last_archived_wal, '') from pg_stat_archiver")).stdout.trim()
    // Segment names are fixed-width hex, timeline first: they sort as they were written.
    if (archived && archived >= segment) {
      say(`журнал до ${segment} в хранилище`)
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
  throw new Error(`сегмент ${segment} не ушёл в хранилище за 2 минуты: проверьте архивирование (pg_stat_archiver)`)
}

const waitForPromotion = async () => {
  const deadline = Date.now() + RECOVERY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const recovering = await livePsql('hive', 'select pg_is_in_recovery()')
    if (recovering.code === 0 && recovering.stdout.trim() === 'f') return
    await new Promise((resolve) => setTimeout(resolve, 2_000))
  }
  throw new Error(`Postgres не закончил восстановление за ${Math.round(RECOVERY_TIMEOUT_MS / 60_000)} мин: docker compose logs postgres`)
}

/**
 * The restore itself, in an order that never loses what it replaces:
 *  1. PgBouncer stops, so cells stop writing;
 *  2. a safety backup of the data as it is now, and the log flushed into the storage;
 *  3. Postgres stops; a throw-away container empties its volume and fetches the chosen backup;
 *  4. Postgres starts on it, replays the log to the moment and promotes onto a new timeline;
 *  5. the recovery settings are reset and PgBouncer starts again.
 * Returns the safety backup's name: restoring it with --backup puts everything back.
 */
export const restoreInPlace = async (aim: RestoreAim, keepFull: number, say: (line: string) => void) => {
  const line = await presentLine()
  const details = await listBackupDetails()
  const usable = (name: string) => {
    const entry = details.find((candidate) => candidate.backup_name === name)
    return entry !== undefined && onHistory(entry, line.timeline, line.history)
  }
  const plan = planRestore(await listBackups(), aim, Date.now(), usable)
  say(`цель: ${plan.label}; базовый бэкап ${plan.backup}; линия времени ${line.timeline}`)

  say('останавливаю PgBouncer: клетки перестают писать')
  mustSucceed('stop pgbouncer', await compose(['stop', 'pgbouncer']))
  let safety: string | null = null
  try {
    say('страховочный бэкап того, что сейчас в базе…')
    // Retention keeps one more chain than usual, so the safety backup cannot push out the one being restored.
    await takeBackup(keepFull + 1)
    safety = (await listBackups()).sort((a, b) => b.at - a.at)[0]?.name ?? null
    say(`страховочный бэкап: ${safety}`)
    await flushLog(say)
  } catch (error) {
    await compose(['start', 'pgbouncer'])
    throw new Error(`восстановление не начато, данные не тронуты: ${(error as Error).message}`)
  }

  say('останавливаю Postgres')
  mustSucceed('stop postgres', await compose(['stop', 'postgres'], 120_000))
  say(`заливаю ${plan.backup} в том ${POSTGRES_VOLUME}…`)
  const fetched = await docker(
    ['run', '--rm', '--network', process.env.HIVE_DOCKER_NETWORK ?? 'hive_default', '--mount', `type=volume,src=${POSTGRES_VOLUME},dst=/var/lib/postgresql/data`, ...walgEnv, '--entrypoint', 'hive-restore', POSTGRES_IMAGE, '--in-place', plan.backup, plan.moment ?? '', String(plan.timeline ?? line.timeline)],
    60 * 60_000,
  )
  if (fetched.code !== 0) {
    throw new Error(`бэкап не залит (${lastLine(fetched)}). Postgres остановлен, том пуст или залит наполовину; страховочный бэкап ${safety} цел: залейте его тем же hive-restore --in-place ${safety} и запустите postgres`)
  }

  say('запускаю Postgres: он проигрывает журнал до цели')
  const started = await compose(['up', '-d', '--wait', 'postgres'], 10 * 60_000)
  if (started.code !== 0) {
    throw new Error(`Postgres не поднялся на залитом бэкапе (${lastLine(started)}). Что он пишет: docker compose -f infra/docker-compose.yml logs postgres. Страховочный бэкап ${safety} цел: залейте его hive-restore --in-place ${safety} "" ${line.timeline} и запустите postgres`)
  }
  await waitForPromotion()
  // ALTER SYSTEM refuses a transaction block, and one psql -c with several statements is one: one at a time.
  for (const name of RECOVERY_SETTINGS) mustSucceed(`reset ${name}`, await livePsql('hive', `alter system reset ${name}`))
  mustSucceed('reload', await livePsql('hive', 'select pg_reload_conf()'))
  const replayed = (await livePsql('hive', "select coalesce(pg_last_xact_replay_timestamp()::text, '')")).stdout.trim()
  mustSucceed('start pgbouncer', await compose(['up', '-d', '--wait', 'pgbouncer'], 120_000))
  // The safety backup lies on the line just left: the new line gets a backup of its own at once, so
  // drills, copies and the next restore have something on the present history to start from.
  let fresh: string | null = null
  try {
    say('свежий бэкап на новой линии времени…')
    await takeBackup(keepFull + 1)
    fresh = (await listBackups()).sort((a, b) => b.at - a.at)[0]?.name ?? null
    say(`свежий бэкап: ${fresh}`)
  } catch (error) {
    say(`улей восстановлен, но свежий бэкап не снят (${(error as Error).message}): сделайте его, npm run hive -- backup now`)
  }
  return { plan, safety, replayed, fresh }
}
