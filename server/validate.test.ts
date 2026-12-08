import { describe, expect, it } from 'vitest'
import { PROTOCOL_VERSION } from '../src/stream/contract.ts'
import { checkMessage } from './validate.ts'

const signal = (fields: Record<string, unknown> = {}) => ({
  type: 'signal',
  signal: { id: '0123456789abcdef', traceId: '0123456789abcdef0123456789abcdef', kind: 'alarm', at: 1, ...fields },
})

describe('checkMessage', () => {
  it('passes a well-formed signal and snapshot', () => {
    expect(checkMessage(signal({ cause: 'аномалий в 6 раз больше' }))).toBeNull()
    expect(checkMessage({ type: 'snapshot', protocol: PROTOCOL_VERSION, cells: [] })).toBeNull()
  })

  it('requires an event id and a trace id on every signal', () => {
    expect(checkMessage({ type: 'signal', signal: { kind: 'alarm', at: 1 } })).toMatch(/id/)
    expect(checkMessage(signal({ traceId: 'short' }))).toMatch(/traceId/)
  })

  it('rejects a field the registry does not describe', () => {
    expect(checkMessage(signal({ severity: 'high' }))).toMatch(/additional properties/)
  })

  it('rejects unknown kinds, unknown types and a snapshot without its version', () => {
    expect(checkMessage(signal({ kind: 'party' }))).toMatch(/allowed values/)
    expect(checkMessage({ type: 'mystery' })).toMatch(/unknown message type/)
    expect(checkMessage({ type: 'snapshot', cells: [] })).toMatch(/protocol/)
  })

  it('checks cell fields in updates', () => {
    expect(checkMessage({ type: 'update', cells: [{ id: 'a', load: 0.4 }] })).toBeNull()
    expect(checkMessage({ type: 'update', cells: [{ id: 'a', load: 4 }] })).toMatch(/load/)
  })
})
