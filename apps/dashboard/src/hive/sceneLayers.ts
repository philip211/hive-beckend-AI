import { useFrame } from '@react-three/fiber'
import { useHiveStore } from '../state/hiveStore'
import { currentLayers, type LayerKey, type Layers } from '../state/screens'

/**
 * How much of each animation layer the scene shows right now, 0 to 1. Eased towards the current
 * screen's targets, so switching screens fades layers in and out instead of popping them.
 * Read by the scene components every frame; written only by LayerMixer.
 */
export const layerMix: Layers = { plate: 0.35, labels: 0, structure: 0, dance: 0, shake: 0, hygiene: 0, queen: 0, glitch: 0, traces: 0 }

/** Seconds a layer takes to settle, roughly. */
const RATE = 3.5

export const LayerMixer = () => {
  useFrame((_, delta) => {
    const targets = currentLayers(useHiveStore.getState())
    const k = 1 - Math.exp(-delta * RATE)
    for (const key of Object.keys(layerMix) as LayerKey[]) layerMix[key] += (targets[key] - layerMix[key]) * k
  })
  return null
}
