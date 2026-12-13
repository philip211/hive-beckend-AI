import type { TSchema } from 'typebox'
import { Compile } from 'typebox/compile'
import { AppsReport } from './apps.ts'
import { ChangesReport } from './changes.ts'
import { PUBLISHED_STREAM_MESSAGES } from './stream.ts'

/**
 * Runtime checks compiled from the same schemas the types come from. Kept apart from the package
 * entry: compiling builds code at runtime, which a publisher needs and a browser bundle does not.
 */

type Problem = { instancePath: string; message: string; params?: Record<string, unknown> }

const describe = (problem: Problem, root: string) => {
  const where = `${root}${problem.instancePath.replaceAll('/', '.')}`
  const missing = problem.params?.requiredProperties
  const extra = problem.params?.additionalProperties
  if (Array.isArray(missing)) return `${where} is missing ${missing.join(', ')}`
  if (Array.isArray(extra)) return `${where} has additional properties: ${extra.join(', ')}`
  return `${where} ${problem.message}`
}

/**
 * Compiles a schema into a check that returns null for a valid value, or every problem in one line,
 * ready for the log.
 */
export const compileCheck = (schema: TSchema, root = 'value') => {
  const compiled = Compile(schema)
  return (value: unknown): string | null =>
    compiled.Check(value)
      ? null
      : [...compiled.Errors(value)]
          .map((problem) => problem as Problem)
          // a closed object reports an extra field twice: once as a false schema, once by name
          .filter((problem) => problem.message !== 'schema is false')
          .map((problem) => describe(problem, root))
          .join('; ')
}

const streamChecks = new Map(Object.entries(PUBLISHED_STREAM_MESSAGES).map(([type, schema]) => [type, compileCheck(schema, type)]))

/**
 * Checks a hive.stream message against the registry before it is published. Returns null for a valid
 * message, or what is wrong with it.
 */
export const checkMessage = (message: unknown): string | null => {
  const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined
  const check = typeof type === 'string' ? streamChecks.get(type) : undefined
  if (!check) return `unknown message type: ${String(type)}`
  return check(message)
}

const reportCheck = compileCheck(ChangesReport, 'report')

/** Checks a «Что изменилось» report before hive.stream serves it. */
export const checkChangesReport = (report: unknown): string | null => reportCheck(report)

const appsCheck = compileCheck(AppsReport, 'apps')

/** Checks the /apps report before hive.stream serves it. */
export const checkAppsReport = (report: unknown): string | null => appsCheck(report)
