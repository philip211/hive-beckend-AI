import { Sparkles } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { AdditiveBlending, BackSide, ShaderMaterial, Vector2 } from 'three'
import { useHiveStore } from '../state/hiveStore'
import { palette, sceneColors } from '../theme'
import { useReducedMotion } from '../ui/useReducedMotion'
import { SPHERE_RADIUS } from './layout'
import { backdropFragmentShader, coreFragmentShader, haloFragmentShader, shellVertexShader } from './shaders'

const glowMaterial = (fragmentShader: string, uniforms: Record<string, { value: unknown }>, back = false) =>
  new ShaderMaterial({
    vertexShader: shellVertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    ...(back ? { side: BackSide } : {}),
    toneMapped: false,
  })

/** Share of cells at work, 0 to 1: the halo and the core brighten with it. */
const activityOf = () => {
  const { cells, order } = useHiveStore.getState()
  if (!order.length) return 0
  let active = 0
  for (const id of order) if (cells[id]?.status === 'active') active += 1
  return active / order.length
}

/** Deep-sea gradient behind everything, fixed to the screen. */
const Backdrop = () => {
  const size = useThree((state) => state.size)
  const dpr = useThree((state) => state.viewport.dpr)
  const material = useMemo(
    () =>
      new ShaderMaterial({
        vertexShader: /* glsl */ `void main() { gl_Position = vec4(position.xy, 0.9999, 1.0); }`,
        fragmentShader: backdropFragmentShader,
        uniforms: {
          uResolution: { value: new Vector2() },
          uInner: { value: sceneColors.backdropInner },
          uOuter: { value: sceneColors.backdropOuter },
        },
        depthWrite: false,
        depthTest: false,
        toneMapped: false,
      }),
    [],
  )
  material.uniforms.uResolution.value.set(size.width * dpr, size.height * dpr)

  return (
    <mesh material={material} renderOrder={-10} frustumCulled={false}>
      <planeGeometry args={[2, 2]} />
    </mesh>
  )
}

export const Atmosphere = () => {
  const reducedMotion = useReducedMotion()
  const winter = useHiveStore((state) => state.hive.mode === 'winter')
  const halo = useMemo(
    () =>
      glowMaterial(
        haloFragmentShader,
        {
          uColor: { value: sceneColors.active.clone() },
          uRadius: { value: SPHERE_RADIUS },
          uStrength: { value: 0 },
          uAppear: { value: 0 },
        },
        true,
      ),
    [],
  )
  const core = useMemo(
    () => glowMaterial(coreFragmentShader, { uColor: { value: sceneColors.active.clone() }, uStrength: { value: 0.08 } }),
    [],
  )
  // Eased hive-wide moods: threat (0 to 1) and winter (0 to 1).
  const mood = useRef({ threat: 0, winter: 0 })

  useFrame(({ clock }, delta) => {
    const { hive } = useHiveStore.getState()
    const activity = activityOf()
    const ease = (rate: number) => 1 - Math.exp(-delta * rate)
    mood.current.threat += (hive.threat / 3 - mood.current.threat) * ease(1.5)
    mood.current.winter += ((hive.mode === 'winter' ? 1 : 0) - mood.current.winter) * ease(1.2)
    const { threat, winter: cold } = mood.current

    // The halo warms towards ember as the threat rises (8) and cools and tightens in winter (7).
    const haloTarget = (0.05 + activity * 0.2 + threat * 0.25) * (1 - cold * 0.4)
    halo.uniforms.uColor.value.copy(sceneColors.active).lerp(sceneColors.error, threat * 0.7).lerp(sceneColors.ice, cold * 0.5)
    halo.uniforms.uAppear.value = reducedMotion ? 1 : Math.min(1, Math.max(0, (clock.elapsedTime - 0.8) / 2.2))
    halo.uniforms.uStrength.value += (haloTarget - halo.uniforms.uStrength.value) * ease(2)

    // A faint inner haze only: the queen core is the light at the centre, and in winter both go dim and cool.
    const coreTarget = (0.015 + activity * 0.05) * (1 - cold * 0.4)
    core.uniforms.uColor.value.copy(sceneColors.active).lerp(sceneColors.ice, cold * 0.6)
    core.uniforms.uStrength.value += (coreTarget - core.uniforms.uStrength.value) * ease(2)
  })

  return (
    <>
      <Backdrop />
      <mesh material={halo} raycast={() => null} renderOrder={1}>
        <sphereGeometry args={[SPHERE_RADIUS * 1.6, 64, 64]} />
      </mesh>
      <mesh material={core} raycast={() => null} renderOrder={1}>
        <sphereGeometry args={[SPHERE_RADIUS * 0.9, 64, 64]} />
      </mesh>
      {/* Snow falls only in winter (7): the particles mean something, so in summer there are none. */}
      {winter && (
        <Sparkles count={110} scale={[11, 8, 11]} size={2} speed={reducedMotion ? 0 : 0.08} opacity={0.5} color={palette.ice} noise={0.6} />
      )}
    </>
  )
}
