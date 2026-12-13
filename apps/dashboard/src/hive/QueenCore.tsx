import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { AdditiveBlending, Color, Group, Mesh, MeshBasicMaterial, ShaderMaterial, Vector3 } from 'three'
import type { HiveState } from '@hive/contracts'
import { useHiveStore } from '../state/hiveStore'
import { sceneColors } from '../theme'
import { useReducedMotion } from '../ui/useReducedMotion'
import { coreLight } from './coreLight'
import { SPHERE_RADIUS } from './layout'
import { queenLook, type QueenLook } from './queenLook'
import { dustGeometry, dustMaterial, nodeGeometry, onRing, RING_COUNT, RINGS, wireGeometry, wireMaterial } from './queenOrbits'
import { layerMix } from './sceneLayers'
import { orbFragmentShader, pheromoneFragmentShader, plasmaFragmentShader, plasmaVertexShader, shellVertexShader } from './shaders'

const CANDIDATES = 3
const NUCLEUS_RADIUS = 0.05
const WIRE_RADIUS = 0.3
const WIRE_DETAIL = 2
const SHELL_RADIUS = 0.27
const RING_RADIUS = 0.5
const COMET_RADIUS = 0.026
/** Calm breathing: one breath every four seconds, slower in winter. */
const BREATH_SECONDS = 4
const WINTER_BREATH_SECONDS = 6.5
/** The awaiting ring: one slow pulse outwards. */
const RING_SECONDS = 2.8
/** Comets at rest: a slow patrol, faint. A check in work makes its comet bright and quick. */
const PATROL_LEVEL = 0.38
const PATROL_SPEED = 0.22
const TAU = Math.PI * 2

const additive = { transparent: true, blending: AdditiveBlending, depthWrite: false, toneMapped: false } as const

const glow = (fragmentShader: string) =>
  new ShaderMaterial({
    vertexShader: shellVertexShader,
    fragmentShader,
    uniforms: { uColor: { value: sceneColors.honey.clone() }, uStrength: { value: 0 } },
    ...additive,
  })

const plasmaMaterial = () =>
  new ShaderMaterial({
    vertexShader: plasmaVertexShader,
    fragmentShader: plasmaFragmentShader,
    uniforms: {
      uColor: { value: sceneColors.honey.clone() },
      uHot: { value: sceneColors.hot },
      uPhase: { value: 0 },
      uStrength: { value: 0 },
    },
    ...additive,
  })

const secondsSince = (moment: number) => (performance.now() - moment) / 1000

/** Looks are recomputed only when the hive state object changes, not every frame. */
const lookCache: { hive: HiveState | null; look: QueenLook | null } = { hive: null, look: null }
const currentLook = (hive: HiveState) => {
  if (lookCache.hive !== hive || !lookCache.look) {
    lookCache.hive = hive
    lookCache.look = queenLook(hive)
  }
  return lookCache.look
}

/**
 * The queen at the heart of the hive (10): a presence signal, not a commander.
 * A geodesic wire globe with a warm plasma inside and a small white-hot nucleus (the only part that
 * blooms), and around it six tilted rings of dust. Each ring carries a comet: at rest a faint slow
 * patrol, so she always reads as alive; one ring per check in work, whose comet turns bright and quick
 * and draws a hot trail through its dust. In library mode the plasma goes out and the wire globe is all
 * that is lit. A slow ring pulses while a plan waits for a person. The whole system shares one tint:
 * amber at rest, ember under threat, ice in winter.
 */
export const QueenCore = () => {
  const reducedMotion = useReducedMotion()
  const nucleus = useMemo(() => glow(orbFragmentShader), [])
  const plasma = useMemo(plasmaMaterial, [])
  const wave = useMemo(() => glow(pheromoneFragmentShader), [])
  const candidates = useMemo(() => Array.from({ length: CANDIDATES }, () => glow(orbFragmentShader)), [])
  const wires = useMemo(() => wireGeometry(WIRE_DETAIL), [])
  const nodes = useMemo(() => nodeGeometry(WIRE_DETAIL), [])
  const wireLines = useMemo(() => wireMaterial(false), [])
  const wireNodes = useMemo(() => wireMaterial(true), [])
  const dust = useMemo(dustGeometry, [])
  const dustShader = useMemo(dustMaterial, [])
  const heads = useMemo(() => Array.from({ length: RING_COUNT }, () => glow(orbFragmentShader)), [])
  const ringMaterial = useMemo(() => new MeshBasicMaterial({ color: new Color(0, 0, 0), ...additive }), [])

  const core = useRef<Group>(null)
  const shell = useRef<Mesh>(null)
  const system = useRef<Group>(null)
  const comets = useRef<Group>(null)
  const ring = useRef<Mesh>(null)
  const waveMesh = useRef<Mesh>(null)
  const orbit = useRef<Group>(null)
  // Eased moods, so every change of state is a short transition rather than a cut.
  const mood = useRef({ presence: 1, thinking: 0, awaiting: 0, threat: 0, cold: 0, crystal: 0, hover: 0, phase: 0, swirl: 0, spin: 0, flow: 0 })
  const cometLevel = useRef(new Float32Array(RING_COUNT).fill(PATROL_LEVEL))
  const cometSpeed = useRef(new Float32Array(RING_COUNT).fill(PATROL_SPEED))
  const cometAngle = useRef(Float32Array.from({ length: RING_COUNT }, (_, i) => i * 2.4))
  const tint = useMemo(() => new Color(), [])
  const point = useMemo(() => new Vector3(), [])

  useFrame(({ clock, camera, size, viewport }, delta) => {
    const time = clock.elapsedTime
    const { hive, pulses, coreHovered } = useHiveStore.getState()
    const look = currentLook(hive)
    const state = hive.queen.state
    const beat = secondsSince(pulses.heartbeat)
    const elected = secondsSince(pulses.elected)
    const calm = reducedMotion
    const motion = calm ? 0 : 1

    const m = mood.current
    const ease = (rate: number) => 1 - Math.exp(-delta * rate)
    m.presence += (look.presence - m.presence) * ease(1.5)
    m.thinking += (+look.thinking - m.thinking) * ease(2)
    m.awaiting += (+look.awaiting - m.awaiting) * ease(2)
    m.threat += (look.threat - m.threat) * ease(1.5)
    m.cold += (+look.cold - m.cold) * ease(1.2)
    m.crystal += (+look.crystal - m.crystal) * ease(1.8)
    m.hover += (+coreHovered - m.hover) * ease(8)

    // Amber at rest, towards ember as the threat rises (8), towards ice in winter (7).
    tint.copy(sceneColors.honey).lerp(sceneColors.error, m.threat * 0.85).lerp(sceneColors.ice, m.cold * 0.55)

    const period = BREATH_SECONDS + (WINTER_BREATH_SECONDS - BREATH_SECONDS) * m.cold
    m.phase += (delta / period) * motion
    const breath = calm ? 0.5 : 0.5 + 0.5 * Math.sin(m.phase * TAU)
    const depth = 0.14 - m.cold * 0.07
    const breathe = 1 + (breath - 0.5) * depth * 2

    const flicker = state === 'silent' && !calm ? 0.6 + 0.4 * Math.sin(time * 13) * Math.sin(time * 4.3) : 1
    // Whether she is there is always shown; how she beats is shown with her mechanism (10).
    const show = calm ? 0 : layerMix.queen
    const throb = Math.exp(-beat * 5) * 1.2 * show
    const coronation = Math.exp(-elected * 2.2) * 4 * show
    // Pixels per world unit at distance 1, for the points' sizes.
    const scale = size.height * viewport.dpr * 0.5 * camera.projectionMatrix.elements[5]

    // Nucleus: small and white-hot at the centre, the one part of her bright enough to bloom.
    const nucleusLevel = (1.7 + m.thinking * 1.1 + m.awaiting * 0.4 + m.threat * 0.7) * (1 - m.cold * 0.35) * (1 - m.crystal * 0.25)
    nucleus.uniforms.uColor.value.copy(tint).lerp(sceneColors.hot, 0.35)
    nucleus.uniforms.uStrength.value = (nucleusLevel * breathe + throb) * m.presence * flicker + coronation

    // Plasma inside the globe: faster and brighter while she thinks; gone in library mode.
    m.swirl += delta * (0.1 + m.thinking * 0.5 + m.threat * 0.12) * (1 - m.cold * 0.5) * motion
    const plasmaLevel = (0.22 + m.thinking * 0.24 + m.awaiting * 0.08 + m.threat * 0.12 + m.hover * 0.1) * (1 - m.cold * 0.4)
    plasma.uniforms.uColor.value.copy(tint)
    plasma.uniforms.uPhase.value = m.swirl
    plasma.uniforms.uStrength.value = plasmaLevel * (1 - m.crystal) * m.presence * (0.9 + breath * depth)
    if (shell.current) {
      shell.current.visible = m.crystal < 0.98 && m.presence > 0.01
      shell.current.scale.setScalar(SHELL_RADIUS * (0.55 + 0.45 * Math.min(1, m.presence)) * (1 + (breath - 0.5) * 0.04))
      shell.current.rotation.y += delta * 0.05 * (1 + m.thinking * 2) * motion
    }

    // The wire globe: warm white lines that breathe; crisp and brighter when she runs on the library.
    m.spin += delta * (1 + m.thinking * 1.5) * motion
    if (core.current) {
      core.current.rotation.set(Math.sin(m.spin * 0.05) * 0.25, -m.spin * 0.08, 0)
      core.current.scale.setScalar(WIRE_RADIUS * (1 + (breath - 0.5) * depth * 0.35))
    }
    const wireLevel = (0.5 + m.thinking * 0.15 + m.hover * 0.25 + m.crystal * 0.45) * m.presence * flicker * (0.88 + breath * depth)
    wireLines.uniforms.uColor.value.copy(tint).lerp(sceneColors.hot, 0.42)
    wireLines.uniforms.uStrength.value = wireLevel
    wireNodes.uniforms.uColor.value.copy(tint).lerp(sceneColors.hot, 0.7)
    wireNodes.uniforms.uStrength.value = wireLevel * 1.15
    wireNodes.uniforms.uScale.value = scale
    wireNodes.uniforms.uPoint.value = 0.011

    // Comets: one ring per check in work (or rival still voting); the rest patrol, faint and slow.
    const levels = cometLevel.current
    const speeds = cometSpeed.current
    const angles = cometAngle.current
    const quiet = m.presence * (1 - m.crystal * 0.6) * (1 - m.cold * 0.4)
    for (let i = 0; i < RING_COUNT; i += 1) {
      const orbiter = look.orbiters[i]
      const level = orbiter ? (orbiter.busy ? 1 : 0.55) : PATROL_LEVEL
      const speed = orbiter ? (orbiter.busy ? 1.1 : 0.55) : PATROL_SPEED
      levels[i] += (level - levels[i]) * ease(3)
      speeds[i] += (speed * (1 - m.cold * 0.5) - speeds[i]) * ease(2)
      angles[i] = (angles[i] + delta * speeds[i] * motion) % TAU
      dustShader.uniforms.uComet.value[i] = angles[i]
      dustShader.uniforms.uCometLevel.value[i] = levels[i] * quiet * flicker
    }
    if (comets.current) {
      comets.current.children.forEach((child, i) => {
        onRing(RINGS[i], angles[i], point)
        child.position.copy(point)
        child.visible = levels[i] * quiet > 0.02
        child.scale.setScalar(0.75 + levels[i] * 0.75)
        heads[i].uniforms.uColor.value.copy(tint).lerp(sceneColors.hot, 0.5 + levels[i] * 0.3)
        heads[i].uniforms.uStrength.value = levels[i] * quiet * flicker * 3.4
      })
    }

    // Dust: drifts along its rings; the whole system turns slowly, faster while she thinks.
    m.flow += delta * (0.06 + m.thinking * 0.08) * motion
    dustShader.uniforms.uFlow.value = m.flow
    dustShader.uniforms.uScale.value = scale * 0.0075
    dustShader.uniforms.uColor.value.copy(sceneColors.hot).lerp(tint, 0.35)
    dustShader.uniforms.uHot.value.copy(tint).lerp(sceneColors.hot, 0.6)
    dustShader.uniforms.uStrength.value = (0.62 + m.thinking * 0.18 + m.hover * 0.12) * quiet * flicker
    if (system.current) {
      system.current.rotation.y += delta * (0.025 + m.thinking * 0.04) * motion
      system.current.rotation.x = Math.sin(time * 0.05) * 0.12 * motion
    }

    // Awaiting a person: a slow ring that swells outwards and fades, facing the camera.
    if (ring.current) {
      const cycle = calm ? 0 : (time % RING_SECONDS) / RING_SECONDS
      const level = m.awaiting * m.presence * (calm ? 0.7 : 1.05 * Math.pow(1 - cycle, 1.3))
      ring.current.visible = level > 0.005
      ring.current.quaternion.copy(camera.quaternion)
      ring.current.scale.setScalar(1 + cycle * 0.35)
      ringMaterial.color.copy(tint).multiplyScalar(level)
    }

    // The cells read her as a light source: warm inner faces, gone when she is silent or a crystal.
    coreLight.strength = m.presence * (1 - m.crystal * 0.7) * (0.65 + m.thinking * 0.25 + m.threat * 0.15) * (0.9 + breath * depth)
    coreLight.color.copy(tint)

    // Pheromone wave: from the core to the cells in about half a second.
    if (waveMesh.current) {
      const progress = Math.min(1, beat / 0.55)
      const visible = state === 'alive' && show > 0.5 && beat < 0.6
      waveMesh.current.visible = visible
      waveMesh.current.scale.setScalar(0.2 + progress * SPHERE_RADIUS * 0.95)
      wave.uniforms.uColor.value.copy(tint)
      wave.uniforms.uStrength.value = visible ? (1 - progress) * 0.45 : 0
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
        material.uniforms.uStrength.value = 1.6 * shimmer * fadeOut * show
      })
      const radius = electing ? 0.55 : 0.55 * Math.max(0, 1 - elected / 1.2)
      orbit.current.children.forEach((child, i) => {
        const angle = (i / CANDIDATES) * TAU
        child.position.set(Math.cos(angle) * radius, Math.sin(angle * 2) * 0.12, Math.sin(angle) * radius)
      })
    }
  })

  return (
    <group>
      <mesh material={nucleus} raycast={() => null} renderOrder={1}>
        <sphereGeometry args={[NUCLEUS_RADIUS, 32, 32]} />
      </mesh>
      <mesh ref={shell} material={plasma} raycast={() => null} renderOrder={1}>
        <sphereGeometry args={[1, 64, 64]} />
      </mesh>
      <group ref={core}>
        <lineSegments geometry={wires} material={wireLines} raycast={() => null} renderOrder={1} />
        <points geometry={nodes} material={wireNodes} raycast={() => null} renderOrder={1} />
      </group>
      <group ref={system}>
        <points geometry={dust} material={dustShader} raycast={() => null} renderOrder={1} frustumCulled={false} />
        <group ref={comets}>
          {heads.map((material, i) => (
            <mesh key={i} material={material} raycast={() => null} renderOrder={1}>
              <sphereGeometry args={[COMET_RADIUS, 16, 16]} />
            </mesh>
          ))}
        </group>
      </group>
      <mesh ref={ring} material={ringMaterial} raycast={() => null} renderOrder={1} visible={false}>
        <ringGeometry args={[RING_RADIUS, RING_RADIUS + 0.02, 96]} />
      </mesh>
      <mesh ref={waveMesh} material={wave} raycast={() => null} renderOrder={1} visible={false}>
        <sphereGeometry args={[1, 48, 48]} />
      </mesh>
      <group ref={orbit} visible={false}>
        {candidates.map((material, i) => (
          <mesh key={i} material={material} raycast={() => null} renderOrder={1}>
            <sphereGeometry args={[0.08, 24, 24]} />
          </mesh>
        ))}
      </group>
    </group>
  )
}
