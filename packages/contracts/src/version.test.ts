import { describe, expect, it } from 'vitest'
import { isCompatible, newEventId, newTraceId, PROTOCOL_VERSION } from './version.ts'

describe('isCompatible', () => {
  it('reads its own major version, minor and patch changes included', () => {
    expect(isCompatible(PROTOCOL_VERSION)).toBe(true)
    expect(isCompatible('1.0.0')).toBe(true)
    expect(isCompatible('1.9.3')).toBe(true)
  })

  it('reads a stream that predates versioning as 1.0', () => {
    expect(isCompatible(undefined)).toBe(true)
  })

  it('refuses another major version and anything that is not semver', () => {
    expect(isCompatible('2.0.0')).toBe(false)
    expect(isCompatible('0.9.0')).toBe(false)
    expect(isCompatible('1.1')).toBe(false)
    expect(isCompatible('latest')).toBe(false)
  })
})

describe('ids', () => {
  it('makes OpenTelemetry-shaped trace ids and short event ids', () => {
    expect(newTraceId()).toMatch(/^[0-9a-f]{32}$/)
    expect(newEventId()).toMatch(/^[0-9a-f]{16}$/)
    expect(newEventId()).not.toBe(newEventId())
  })
})
