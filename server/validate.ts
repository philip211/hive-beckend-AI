import { Ajv, type ValidateFunction } from 'ajv'
import { MESSAGE_SCHEMAS } from '../src/stream/schemas.ts'

const ajv = new Ajv({ allErrors: true })

const validators = new Map<string, ValidateFunction>(Object.entries(MESSAGE_SCHEMAS).map(([type, schema]) => [type, ajv.compile(schema)]))

/**
 * Checks a message against the schema registry before it is published. Returns null for a valid
 * message, or what is wrong with it, ready for the log.
 */
export const checkMessage = (message: unknown): string | null => {
  const type = typeof message === 'object' && message !== null ? (message as { type?: unknown }).type : undefined
  const validate = typeof type === 'string' ? validators.get(type) : undefined
  if (!validate) return `unknown message type: ${String(type)}`
  return validate(message) ? null : ajv.errorsText(validate.errors, { dataVar: type as string })
}
