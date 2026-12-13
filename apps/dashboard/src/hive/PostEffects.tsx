import { Bloom, EffectComposer, Noise, ToneMapping, Vignette } from '@react-three/postprocessing'
import { BlendFunction, ToneMappingMode } from 'postprocessing'

/**
 * The glow budget. Bloom catches only what is brighter than plain work: hot and selected cells, the
 * queen, alarms, so the glow means something where it shows. No colour split, no glitch: the alarm is
 * one pulse over the sphere (the cell shader) and one along the screen's edge (the HUD).
 * A little grain keeps the dark gradients from banding on cheap screens.
 */
export const PostEffects = () => (
  <EffectComposer multisampling={4}>
    <Bloom intensity={0.75} luminanceThreshold={0.85} luminanceSmoothing={0.25} radius={0.6} mipmapBlur />
    <ToneMapping mode={ToneMappingMode.ACES_FILMIC} />
    <Vignette offset={0.28} darkness={0.72} />
    <Noise opacity={0.03} blendFunction={BlendFunction.SOFT_LIGHT} />
  </EffectComposer>
)
