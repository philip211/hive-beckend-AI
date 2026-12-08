import { Color } from 'three'

/**
 * One palette for the scene and the interface.
 * The scene uses linear values (the renderer converts them), the CSS uses the same hexes.
 * Glacier is work, ember is failure, honey is the tremble dance and the queen,
 * dusk is sleep in winter, ice is the cold cast winter puts over the whole hive.
 */
export const palette = {
  abyss: '#02070d',
  deep: '#0a2134',
  glacier: '#5be7ff',
  frost: '#e4faff',
  tide: '#2b6f86',
  ember: '#ff5b3a',
  honey: '#ffb547',
  dusk: '#5566ff',
  ice: '#b9e9ff',
  slate: '#33444f',
} as const

const linear = (hex: string) => new Color(hex)

export const sceneColors = {
  active: linear(palette.glacier),
  error: linear(palette.ember),
  hot: linear(palette.frost),
  honey: linear(palette.honey),
  sleep: linear(palette.dusk),
  ice: linear(palette.ice),
  backdropInner: linear('#0b2236'),
  backdropOuter: linear(palette.abyss),
}
