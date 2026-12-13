import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { cssVariables, palette, STATES } from './theme'

const css = readFileSync(join(import.meta.dirname, 'styles.css'), 'utf8')
/** Set per element from components (style={{ '--load': … }}), not in the theme or the stylesheet. */
const SET_INLINE = ['--load']

describe('theme', () => {
  it('is the only place colours are defined', () => {
    const definedInCss = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => match[1]))
    for (const name of Object.keys(cssVariables())) expect(definedInCss.has(name), `${name} is defined in styles.css too`).toBe(false)
  })

  it('defines every custom property styles.css uses', () => {
    const fromTheme = new Set(Object.keys(cssVariables()))
    const definedInCss = new Set([...css.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((match) => match[1]))
    const used = new Set([...css.matchAll(/var\((--[a-z0-9-]+)/g)].map((match) => match[1]))
    const missing = [...used].filter((name) => !fromTheme.has(name) && !definedInCss.has(name) && !SET_INLINE.includes(name))
    expect(missing).toEqual([])
  })

  it('gives every state a colour of the palette and a variable', () => {
    const variables = cssVariables()
    for (const [key, state] of Object.entries(STATES)) {
      expect(palette[state.tone]).toBeDefined()
      expect(variables[`--state-${key}`]).toBe(palette[state.tone])
    }
  })

  it('spells out no colour of the palette in styles.css', () => {
    const hexes = Object.values(palette).map((hex) => hex.toLowerCase())
    const spelled = [...css.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((match) => match[0].toLowerCase())
    expect(spelled.filter((hex) => hexes.includes(hex))).toEqual([])
  })
})
