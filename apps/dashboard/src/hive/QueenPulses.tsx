import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { AdditiveBlending, InstancedBufferAttribute, InstancedMesh, ShaderMaterial, SphereGeometry } from 'three'
import { useHiveStore, type QueenPulse } from '../state/hiveStore'
import { sceneColors } from '../theme'
import { useReducedMotion } from '../ui/useReducedMotion'
import { SPHERE_RADIUS, sphereLayout } from './layout'
import { queenPulseFragmentShader, queenPulseVertexShader } from './shaders'

/** Seconds a pulse takes between the core and a cell. */
const TRAVEL = 1.1
/** A head and two fading motes behind it. */
const MOTES = 3
const MAX_TARGETS = 24
const MAX_PULSES = 8
const CAPACITY = MAX_PULSES * MAX_TARGETS * MOTES

/**
 * Pulses between the queen and the cells (10): a decision sends warm motes out to the cells it
 * reaches; a trembling cell sends one back in. One instanced draw; the shader moves every mote,
 * so the CPU writes a pulse once, when it arrives.
 */
export const QueenPulses = () => {
  const reducedMotion = useReducedMotion()
  const mesh = useRef<InstancedMesh>(null)
  const seen = useRef<QueenPulse[] | null>(null)

  const geometry = useMemo(() => {
    const sphere = new SphereGeometry(0.018, 8, 8)
    sphere.setAttribute('aTarget', new InstancedBufferAttribute(new Float32Array(CAPACITY * 3), 3))
    sphere.setAttribute('aTiming', new InstancedBufferAttribute(new Float32Array(CAPACITY * 3), 3))
    return sphere
  }, [])
  const material = useMemo(
    () =>
      new ShaderMaterial({
        vertexShader: queenPulseVertexShader,
        fragmentShader: queenPulseFragmentShader,
        uniforms: {
          uTime: { value: 0 },
          uTravel: { value: TRAVEL },
          uColor: { value: sceneColors.honey },
          uStrength: { value: 0.75 },
        },
        transparent: true,
        depthWrite: false,
        blending: AdditiveBlending,
        toneMapped: false,
      }),
    [],
  )

  useFrame(({ clock }) => {
    const time = clock.elapsedTime
    material.uniforms.uTime.value = time
    const target = mesh.current
    if (!target) return
    target.visible = !reducedMotion
    const { queenPulses, order } = useHiveStore.getState()
    if (queenPulses === seen.current) return
    seen.current = queenPulses

    // Rewrite every live pulse: there are few of them, and it keeps the buffer simple.
    const targets = geometry.getAttribute('aTarget') as InstancedBufferAttribute
    const timings = geometry.getAttribute('aTiming') as InstancedBufferAttribute
    const now = performance.now()
    let count = 0
    for (const pulse of queenPulses) {
      const start = time - (now - pulse.at) / 1000
      if (time - start > TRAVEL + 0.5) continue
      for (const id of pulse.cellIds.slice(0, MAX_TARGETS)) {
        const center = sphereLayout.centers[order.indexOf(id)]
        if (!center) continue
        for (let mote = 0; mote < MOTES && count < CAPACITY; mote++) {
          targets.setXYZ(count, center.x * SPHERE_RADIUS * 0.97, center.y * SPHERE_RADIUS * 0.97, center.z * SPHERE_RADIUS * 0.97)
          timings.setXYZ(count, start, pulse.direction === 'out' ? 1 : -1, mote)
          count += 1
        }
      }
    }
    targets.needsUpdate = true
    timings.needsUpdate = true
    target.count = count
  })

  return <instancedMesh ref={mesh} args={[geometry, material, CAPACITY]} raycast={() => null} frustumCulled={false} renderOrder={3} />
}
