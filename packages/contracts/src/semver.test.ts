import { describe, expect, it } from 'vitest'
import { compareVersions, parseVersion, rangeBounds, satisfies } from './semver.ts'

describe('semver', () => {
  it('reads plain versions and nothing else', () => {
    expect(parseVersion('1.4.2')).toEqual([1, 4, 2])
    expect(parseVersion('1.4')).toBeNull()
    expect(parseVersion('1.4.2-beta')).toBeNull()
  })

  it('compares by number, not by text', () => {
    expect(compareVersions('1.10.0', '1.9.9')).toBeGreaterThan(0)
    expect(compareVersions('2.0.0', '2.0.0')).toBe(0)
    expect(() => compareVersions('1', '1.0.0')).toThrow()
  })

  it('bounds the ranges the way npm does', () => {
    expect(rangeBounds('^1')).toEqual({ lower: '1.0.0', upper: '2.0.0' })
    expect(rangeBounds('^1.2.3')).toEqual({ lower: '1.2.3', upper: '2.0.0' })
    expect(rangeBounds('^0.2.3')).toEqual({ lower: '0.2.3', upper: '0.3.0' })
    expect(rangeBounds('^0.0.3')).toEqual({ lower: '0.0.3', upper: '0.0.4' })
    expect(rangeBounds('~1.2')).toEqual({ lower: '1.2.0', upper: '1.3.0' })
    expect(rangeBounds('~1.2.3')).toEqual({ lower: '1.2.3', upper: '1.3.0' })
    expect(rangeBounds('1')).toEqual({ lower: '1.0.0', upper: '2.0.0' })
    expect(rangeBounds('1.2.3')).toEqual({ lower: '1.2.3', upper: '1.2.4' })
    expect(rangeBounds('>=1')).toBeNull()
  })

  it('tells whether a version is in a range', () => {
    expect(satisfies('1.9.0', '^1')).toBe(true)
    expect(satisfies('2.0.0', '^1')).toBe(false)
    expect(satisfies('1.2.9', '~1.2')).toBe(true)
    expect(satisfies('1.3.0', '~1.2')).toBe(false)
    expect(satisfies('nonsense', '^1')).toBe(false)
  })
})
