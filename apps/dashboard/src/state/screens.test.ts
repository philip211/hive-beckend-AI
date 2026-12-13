import { describe, expect, it } from 'vitest'
import { currentLayers, focusedMechanism, hashOf, layerTargets, parseHash } from './screens'

describe('layerTargets', () => {
  it('keeps the overview calm: only a faint plate', () => {
    const layers = layerTargets('overview', null)
    expect(layers.plate).toBe(0.35)
    expect(Object.entries(layers).filter(([key, value]) => key !== 'plate' && value > 0)).toEqual([])
  })

  it('shows the plate, labels and structure on the groups screen', () => {
    expect(layerTargets('groups', null)).toMatchObject({ plate: 1, labels: 1, structure: 1, dance: 0, queen: 0 })
  })

  it('shows traces on the journal screen', () => {
    expect(layerTargets('journal', null)).toMatchObject({ traces: 1, structure: 0 })
  })

  it('turns on only the layer of the mechanism being looked at', () => {
    expect(layerTargets('mechanisms', 2)).toMatchObject({ dance: 1, hygiene: 0, queen: 0 })
    expect(layerTargets('mechanisms', 9)).toMatchObject({ hygiene: 1, dance: 0 })
    expect(layerTargets('mechanisms', 10)).toMatchObject({ queen: 1, alarm: 0 })
    expect(layerTargets('mechanisms', 8)).toMatchObject({ alarm: 1, queen: 0 })
  })
})

describe('focusedMechanism', () => {
  it('prefers the pinned mechanism', () => {
    expect(focusedMechanism(7, [{ kind: 'alarm' }])).toBe(7)
  })

  it('follows the newest journal line that belongs to a mechanism', () => {
    expect(focusedMechanism(null, [{ kind: 'error' }, { kind: 'quarantine' }, { kind: 'alarm' }])).toBe(9)
  })

  it('falls back to the first mechanism', () => {
    expect(focusedMechanism(null, [{ kind: 'error' }])).toBe(1)
  })
})

describe('parseHash and hashOf', () => {
  it('round-trips a screen and a mechanism', () => {
    expect(parseHash(hashOf('mechanisms', 9))).toEqual({ screen: 'mechanisms', mechanism: 9, param: null })
    expect(parseHash(hashOf('journal', null))).toEqual({ screen: 'journal', mechanism: null, param: null })
  })

  it('drops a mechanism outside the mechanisms screen', () => {
    expect(hashOf('groups', 4)).toBe('#/groups')
    expect(parseHash('#/groups/4').mechanism).toBeNull()
  })

  it('falls back to the overview for anything unknown', () => {
    expect(parseHash('')).toEqual({ screen: 'overview', mechanism: null, param: null })
    expect(parseHash('#/nowhere')).toEqual({ screen: 'overview', mechanism: null, param: null })
    expect(parseHash('#/mechanisms/13')).toEqual({ screen: 'mechanisms', mechanism: null, param: null })
  })

  it('carries a group and cell, a project and its tab, a settings section', () => {
    expect(parseHash('#/groups/cache/cell-0508')).toEqual({ screen: 'groups', mechanism: null, param: 'cache/cell-0508' })
    expect(parseHash(hashOf('project', null, 'Мафия/evolution'))).toEqual({ screen: 'project', mechanism: null, param: 'Мафия/evolution' })
    expect(hashOf('project', null, 'Мафия')).toBe('#/projects/%D0%9C%D0%B0%D1%84%D0%B8%D1%8F')
    expect(parseHash('#/projects')).toEqual({ screen: 'projects', mechanism: null, param: null })
    expect(parseHash('#/settings/sound')).toEqual({ screen: 'settings', mechanism: null, param: 'sound' })
  })
})

describe('currentLayers', () => {
  it('uses the followed mechanism only on the mechanisms screen', () => {
    const events = [{ kind: 'queen-silent' }]
    expect(currentLayers({ screen: 'mechanisms', mechanismPin: null, events }).queen).toBe(1)
    expect(currentLayers({ screen: 'overview', mechanismPin: null, events }).queen).toBe(0)
  })
})
