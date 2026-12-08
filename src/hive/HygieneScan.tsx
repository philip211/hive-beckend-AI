import { Html } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { AdditiveBlending, DoubleSide, Group, ShaderMaterial, Vector3 } from 'three'
import { useHiveStore } from '../state/hiveStore'
import { sceneColors } from '../theme'
import { useReducedMotion } from '../ui/useReducedMotion'
import { holoVertexShader, scanRingFragmentShader } from './holoShaders'
import { scanState, SPHERE_RADIUS, sphereLayout } from './layout'
import { layerMix } from './sceneLayers'

/** One pass every this many seconds; the sweep itself takes SWEEP of them. */
const PERIOD = 15
const SWEEP = 5.5
/** A pass starts this soon after the hygiene mechanism comes on screen. */
const FIRST_PASS = 0.6
const RING_LIFT = 1.05

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2)

/**
 * The hygiene pass (9): hygienic bees inspect the comb and pull out what is sick. A band sweeps
 * the hive from pole to pole; every rim it crosses brightens, failing and quarantined cells flare,
 * and the readout beside the ring counts what this pass has found so far.
 */
export const HygieneScan = () => {
  const camera = useThree((state) => state.camera)
  const reducedMotion = useRef(false)
  reducedMotion.current = useReducedMotion()
  const ring = useRef<Group>(null)
  const readout = useRef<Group>(null)
  const text = useRef<HTMLDivElement>(null)
  const startedAt = useRef<number | null>(null)
  const found = useRef(-1)
  const side = useMemo(() => new Vector3(), [])

  const material = useMemo(
    () =>
      new ShaderMaterial({
        vertexShader: holoVertexShader,
        fragmentShader: scanRingFragmentShader,
        uniforms: { uTime: { value: 0 }, uStrength: { value: 0 }, uColor: { value: sceneColors.active }, uHot: { value: sceneColors.hot } },
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
        side: DoubleSide,
      }),
    [],
  )

  useFrame(({ clock }) => {
    const time = clock.elapsedTime
    // The pass belongs to the hygiene mechanism (9): its clock starts when that layer comes on.
    const on = layerMix.hygiene > 0.5
    if (!on) startedAt.current = null
    else startedAt.current ??= time
    const since = startedAt.current === null ? -1 : time - startedAt.current - FIRST_PASS
    const phase = since >= 0 ? since % PERIOD : -1
    const sweeping = !reducedMotion.current && phase >= 0 && phase < SWEEP
    const progress = sweeping ? phase / SWEEP : 0
    const y = 1.08 - easeInOut(progress) * 2.16
    // Fade in at the pole and out at the other one.
    const strength = sweeping ? Math.sin(Math.PI * progress) ** 0.35 * layerMix.hygiene : 0

    scanState.y = y
    scanState.strength = strength
    material.uniforms.uTime.value = time
    material.uniforms.uStrength.value = strength

    const winter = useHiveStore.getState().hive.mode === 'winter' ? 0.94 : 1
    const height = Math.max(-1, Math.min(1, y))
    const radius = Math.sqrt(1 - height * height) * SPHERE_RADIUS * RING_LIFT * winter
    if (ring.current) {
      ring.current.visible = strength > 0.001
      ring.current.position.y = height * SPHERE_RADIUS * winter
      ring.current.scale.set(Math.max(radius, 0.01), 1, Math.max(radius, 0.01))
    }

    // The readout hangs at the ring's right edge as the camera sees it.
    if (readout.current && text.current) {
      side.set(0, 1, 0).cross(camera.position.clone().setY(0).normalize()).normalize()
      readout.current.position.copy(side).multiplyScalar(radius + 0.12)
      readout.current.position.y = height * SPHERE_RADIUS * winter
      text.current.style.opacity = String(strength)

      if (sweeping) {
        const { order, cells } = useHiveStore.getState()
        let count = 0
        order.forEach((id, slot) => {
          const status = cells[id]?.status
          if ((status === 'error' || status === 'quarantine') && (sphereLayout.centers[slot]?.y ?? -2) > y) count += 1
        })
        if (count !== found.current) {
          found.current = count
          const value = text.current.querySelector('span')
          if (value) value.textContent = count ? `найдено: ${count}` : 'чисто'
          text.current.dataset.found = String(count > 0)
        }
      } else {
        found.current = -1
      }
    }
  })

  return (
    <>
      <group ref={ring} visible={false}>
        {/* A short open cylinder rather than a flat ring, so it reads as a line from any height. */}
        <mesh material={material} raycast={() => null} renderOrder={3}>
          <cylinderGeometry args={[1, 1, 0.022, 160, 1, true]} />
        </mesh>
      </group>
      <group ref={readout}>
        <Html zIndexRange={[3, 0]} style={{ pointerEvents: 'none' }}>
          <div ref={text} className="scan-readout" style={{ opacity: 0 }}>
            обход гигиены
            <span>чисто</span>
          </div>
        </Html>
      </group>
    </>
  )
}
