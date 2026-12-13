import { Color } from 'three'

/**
 * The queen core as a light source, shared outside React: QueenCore writes it every frame
 * and the cells read it to warm their inner faces. Strength is 0 to about 1.
 */
export const coreLight = { strength: 0, color: new Color() }
