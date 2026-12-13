import { describe, expect, it } from 'vitest'
import { barcode, clearanceFor, initialsOf, machineZone, passNumber } from './pass'

const owner = { name: 'Анна Петрова', email: 'anna@hive.local', role: 'владелец', passkey: true }

describe('pass', () => {
  it('takes initials from the first and last word', () => {
    expect(initialsOf('Анна Петрова')).toBe('АП')
    expect(initialsOf('Администратор')).toBe('А')
    expect(initialsOf('  ')).toBe('?')
  })

  it('gives one e-mail the same number every time, in the printed format', () => {
    expect(passNumber(owner.email)).toBe(passNumber('ANNA@hive.local'))
    expect(passNumber(owner.email)).toMatch(/^\d{4}-[0-9A-Z]{2}$/)
    expect(passNumber('dev@hive.local')).not.toBe(passNumber(owner.email))
  })

  it('maps roles to clearance and falls back to the narrowest', () => {
    expect(clearanceFor('владелец').level).toBe('A')
    expect(clearanceFor('разработчик').level).toBe('B')
    expect(clearanceFor('кто-то').level).toBe('C')
    expect(clearanceFor('наблюдатель').zones).toEqual([])
  })

  it('writes the machine zone in Latin capitals, fixed width, with a check digit', () => {
    const [first, second] = machineZone(owner, 'Локальный', new Date(2026, 11, 9))
    expect(first).toBe('HV<ANNA<PETROVA<<VLADELETS<ULI')
    expect(first).toHaveLength(30)
    expect(second).toHaveLength(30)
    expect(second).toMatch(/^[0-9A-Z<]{29}\d$/)
    expect(second).toContain('<A<LOKALNYI<20261209')
  })

  it('draws a stable barcode of narrow, middle and wide bars', () => {
    const bars = barcode(owner.email)
    expect(bars).toHaveLength(48)
    expect(bars.every((width) => width >= 1 && width <= 3)).toBe(true)
    expect(barcode(owner.email)).toEqual(bars)
  })
})
