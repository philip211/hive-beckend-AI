import { describe, expect, it } from 'vitest'
import { DEFAULT_PREFS, migratePrefs } from './console'

describe('migratePrefs', () => {
  it('gives a first visit the defaults: interface, events and alarms on', () => {
    expect(migratePrefs(null)).toEqual(DEFAULT_PREFS)
    expect(DEFAULT_PREFS.sound).toMatchObject({ ui: true, events: true, alarms: true, hum: false })
  })

  it('moves choices saved under the old sound set to the new defaults once, keeping volume, alarms and hum', () => {
    const stored = { density: 'compact' as const, sound: { master: 0.8, ui: false, events: false, alarms: false, hum: true } }
    const prefs = migratePrefs(stored)
    expect(prefs.sound).toEqual({ master: 0.8, ui: true, events: true, alarms: false, hum: true })
    expect(prefs.soundSet).toBe(2)
    expect(prefs.density).toBe('compact')
  })

  it('leaves choices made under the new sound set alone', () => {
    const stored = { soundSet: 2, sound: { master: 0.3, ui: false, events: false, alarms: true, hum: false } }
    expect(migratePrefs(stored).sound).toEqual(stored.sound)
  })
})
