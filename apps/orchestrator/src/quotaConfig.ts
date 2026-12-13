import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { configProblems, HiveConfig, type QuotaChange } from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { isMap, isScalar, parseDocument } from 'yaml'

/**
 * The orchestrator's hand on hive.config.yaml for a quota plan: one number under apps.<app>.quotas,
 * changed only if it still holds the value the plan was written for (compare-and-set), the file
 * checked whole against its schema and rules before it is written, comments and layout kept. The
 * fronts and the entrance reread the file by themselves.
 */

const checkConfig = compileCheck(HiveConfig, 'config')

export type QuotaWrite = { applied: boolean; reason: string }

const keys = (change: Pick<QuotaChange, 'app' | 'field'>) => ['apps', change.app, 'quotas', change.field]

/** The value of the quota in the file now, or null if it has none. */
export const readQuota = (path: string, change: Pick<QuotaChange, 'app' | 'field'>) => {
  const value = parseDocument(readFileSync(path, 'utf8')).getIn(keys(change))
  return typeof value === 'number' ? value : null
}

/** Sets the quota from `from` to `to` in the text of hive.config.yaml; the text, or why not. */
export const setQuotaText = (text: string, change: Pick<QuotaChange, 'app' | 'field' | 'path'>, from: number, to: number): { text: string } | { problem: string } => {
  const document = parseDocument(text)
  if (document.errors.length) return { problem: `hive.config.yaml не читается: ${document.errors[0]!.message}` }
  if (!isMap(document.getIn(['apps', change.app, 'quotas'], true))) return { problem: `в hive.config.yaml нет apps.${change.app}.quotas` }
  const node = document.getIn(keys(change), true)
  if (!isScalar(node) || !node.range) return { problem: `в hive.config.yaml нет ${change.path}` }
  if (node.value !== from) return { problem: `${change.path} сейчас ${String(node.value)}, а план рассчитан на ${from}: файл меняли после плана` }
  // Only the number's own characters change: the rest of the file, comments and alignment, stays as a person wrote it.
  const [start, end] = node.range
  const next = `${text.slice(0, start)}${to}${text.slice(end)}`
  const reread = parseDocument(next)
  if (reread.getIn(keys(change)) !== to) return { problem: `${change.path} не удалось заменить на месте` }
  const config = reread.toJS() as HiveConfig
  const shape = checkConfig(config)
  const problems = shape ? [shape] : configProblems(config)
  if (problems.length) return { problem: `с ${change.path} = ${to} файл нарушает правила: ${problems.join('; ')}` }
  return { text: next }
}

/** Writes the change to the file: a whole new file put in place, so a reader never sees half of it. */
export const writeQuota = (path: string, change: Pick<QuotaChange, 'app' | 'field' | 'path'>, from: number, to: number): QuotaWrite => {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return { applied: false, reason: `hive.config.yaml не прочитан: ${(error as Error).message}` }
  }
  const next = setQuotaText(text, change, from, to)
  if ('problem' in next) return { applied: false, reason: next.problem }
  const temporary = `${path}.${process.pid}.tmp`
  writeFileSync(temporary, next.text)
  renameSync(temporary, path)
  return { applied: true, reason: `${change.path}: ${from} → ${to}` }
}
