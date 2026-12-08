import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { AdditiveBlending, Group, Mesh, ShaderMaterial } from 'three'
import { useHiveStore } from '../state/hiveStore'
import { sceneColors } from '../theme'
import { useReducedMotion } from '../ui/useReducedMotion'
import { SPHERE_RADIUS } from './layout'
import { layerMix } from './sceneLayers'
import { orbFragmentShader, pheromoneFragmentShader, shellVertexShader } from './shaders'

const CANDIDATES = 3

const glow = (fragmentShader: string) =>
  new ShaderMaterial({
    vertexShader: shellVertexShader,
    fragmentShader,
    uniforms: { uColor: { value: sceneColors.honey }, uStrength: { value: 0 } },
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  })

const secondsSince = (moment: number) => (performance.now() - moment) / 1000

/**
 * The queen at the heart of the hive (10). She is a presence signal, not a commander:
 * a golden core that beats with hive.queen.heartbeat and sends a pheromone wave to the cells.
 * Silent, she fades; during an election the reserve candidates circle the centre until one wins.
 */
export const QueenCore = () => {
  const reducedMotion = useReducedMotion()
  const queen = useMemo(() => glow(orbFragmentShader), [])
  const wave = useMemo(() => glow(pheromoneFragmentShader), [])
  const candidates = useMemo(() => Array.from({ length: CANDIDATES }, () => glow(orbFragmentShader)), [])
  const waveMesh = useRef<Mesh>(null)
  const orbit = useRef<Group>(null)
  const presence = useRef(1)

  useFrame(({ clock }, delta) => {
    const time = clock.elapsedTime
    const { hive, pulses } = useHiveStore.getState()
    const state = hive.queen.state
    const beat = secondsSince(pulses.heartbeat)
    const elected = secondsSince(pulses.elected)

    // Presence eases towards 1 while she answers, towards a faint ember while silent.
    const target = state === 'alive' ? 1 : state === 'silent' ? 0.12 : 0.06
    presence.current += (target - presence.current) * (1 - Math.exp(-delta * 1.5))

    const flicker = state === 'silent' && !reducedMotion ? 0.6 + 0.4 * Math.sin(time * 13) * Math.sin(time * 4.3) : 1
    // Whether she is there is always shown; how she beats is shown with her mechanism (10).
    const show = reducedMotion ? 0 : layerMix.queen
    const throb = Math.exp(-beat * 5) * 1.6 * show
    const coronation = Math.exp(-elected * 2.2) * 5 * show
    queen.uniforms.uStrength.value = (1.4 + throb) * presence.current * flicker + coronation

    // Pheromone wave: from the core to the cells in about half a second.
    if (waveMesh.current) {
      const progress = Math.min(1, beat / 0.55)
      const visible = state === 'alive' && show > 0.5 && beat < 0.6
      waveMesh.current.visible = visible
      waveMesh.current.scale.setScalar(0.2 + progress * SPHERE_RADIUS * 0.95)
      wave.uniforms.uStrength.value = visible ? (1 - progress) * 0.55 : 0
    }

    // Election: the candidates circle the centre, each flickering for attention.
    if (orbit.current) {
      const electing = state === 'electing'
      orbit.current.visible = show > 0.05 && (electing || elected < 1.2)
      orbit.current.rotation.y = time * 1.4
      orbit.current.rotation.x = Math.sin(time * 0.7) * 0.4
      candidates.forEach((material, i) => {
        const shimmer = 0.55 + 0.45 * Math.sin(time * (5 + i * 1.7) + i * 2)
        const fadeOut = electing ? 1 : Math.max(0, 1 - elected / 1.2)
        material.uniforms.uStrength.value = 1.9 * shimmer * fadeOut * show
      })
      const radius = state === 'electing' ? 0.55 : 0.55 * Math.max(0, 1 - elected / 1.2)
      orbit.current.children.forEach((child, i) => {
        const angle = (i / CANDIDATES) * Math.PI * 2
        child.position.set(Math.cos(angle) * radius, Math.sin(angle * 2) * 0.12, Math.sin(angle) * radius)
      })
    }
  })

  return (
    <group>
      <mesh material={queen} raycast={() => null} renderOrder={1}>
        <sphereGeometry args={[0.15, 32, 32]} />
      </mesh>
      <mesh ref={waveMesh} material={wave} raycast={() => null} renderOrder={1} visible={false}>
        <sphereGeometry args={[1, 48, 48]} />
      </mesh>
      <group ref={orbit} visible={false}>
        {candidates.map((material, i) => (
          <mesh key={i} material={material} raycast={() => null} renderOrder={1}>
            <sphereGeometry args={[0.095, 24, 24]} />
          </mesh>
        ))}
      </group>
    </group>
  )
}
