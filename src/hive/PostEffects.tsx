import { useFrame } from '@react-three/fiber'
import { Bloom, ChromaticAberration, EffectComposer, Noise, ToneMapping, Vignette } from '@react-three/postprocessing'
import { BlendFunction, ToneMappingMode, type ChromaticAberrationEffect } from 'postprocessing'
import { useMemo, useRef } from 'react'
import { Vector2 } from 'three'
import { useHiveStore } from '../state/hiveStore'
import { useReducedMotion } from '../ui/useReducedMotion'
import { layerMix } from './sceneLayers'

/** A lens that splits colour only towards the edges, like an instrument's optics. */
const RESTING_OFFSET = 0.0007
/** hive.alarm (8) hits the picture itself: a short burst of colour split and jitter. */
const ALARM_OFFSET = 0.007
const ALARM_SECONDS = 0.9

const AlarmGlitch = ({ effect }: { effect: React.RefObject<ChromaticAberrationEffect | null> }) => {
  const reducedMotion = useRef(false)
  reducedMotion.current = useReducedMotion()
  useFrame(({ clock }) => {
    const lens = effect.current
    if (!lens) return
    const since = (performance.now() - useHiveStore.getState().pulses.alarm) / 1000
    const burst = reducedMotion.current || since > ALARM_SECONDS || layerMix.glitch < 0.5 ? 0 : Math.pow(1 - since / ALARM_SECONDS, 2)
    // Jitter in steps, not smoothly: a signal breaking up, not a wobble.
    const step = Math.floor(clock.elapsedTime * 24)
    const jitter = burst ? Math.sin(step * 12.9898) * 0.5 + 0.5 : 0
    const amount = RESTING_OFFSET + burst * ALARM_OFFSET * (0.4 + jitter)
    lens.offset.set(amount, amount * (jitter - 0.5) * 0.6)
  })
  return null
}

export const PostEffects = () => {
  const lens = useRef<ChromaticAberrationEffect>(null)
  const offset = useMemo(() => new Vector2(RESTING_OFFSET, 0), [])
  return (
    <>
      <AlarmGlitch effect={lens} />
      <EffectComposer multisampling={4}>
        <Bloom intensity={1.0} luminanceThreshold={0.5} luminanceSmoothing={0.35} radius={0.7} mipmapBlur />
        <ChromaticAberration ref={lens} offset={offset} radialModulation modulationOffset={0.35} />
        <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
        <Vignette offset={0.28} darkness={0.72} />
        <Noise opacity={0.035} blendFunction={BlendFunction.SOFT_LIGHT} />
      </EffectComposer>
    </>
  )
}
