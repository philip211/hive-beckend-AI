import { useFrame, useThree } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { AdditiveBlending, BufferAttribute, BufferGeometry, ShaderMaterial, Vector3 } from 'three'
import { useHiveStore } from '../state/hiveStore'
import { sceneColors } from '../theme'
import { useReducedMotion } from '../ui/useReducedMotion'
import { SPHERE_RADIUS, sphereLayout } from './layout'
import { layerMix } from './sceneLayers'
import { danceFragmentShader, danceVertexShader, headVertexShader, spriteFragmentShader } from './shaders'

/** Arcs drawn at once: a dance recruits up to five instances, and a few dances can overlap. */
const SLOTS = 30
const SEGMENTS = 36
/** Seconds the comet takes from the dancer to the recruit. */
const TRAVEL = 1.15
/** Recruits of one dance are reached one after another, not all at once. */
const STAGGER = 0.09

type Arc = { from: Vector3; to: Vector3; angle: number; lift: number; birth: number }

const pointOnArc = (arc: Arc, t: number, out: Vector3) => {
  const sin = Math.sin(arc.angle)
  if (sin < 1e-4) out.copy(arc.to)
  else
    out
      .copy(arc.from)
      .multiplyScalar(Math.sin((1 - t) * arc.angle) / sin)
      .addScaledVector(arc.to, Math.sin(t * arc.angle) / sin)
  return out.multiplyScalar(SPHERE_RADIUS * (1.025 + arc.lift * Math.sin(Math.PI * t)))
}

const travelled = (age: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, age / TRAVEL)), 2.2)

/**
 * The dance floor in 3D (2): a busy instance dances, and honey comets fly along the hive's surface
 * to every idle instance it recruited. The dancer itself sends out a honey ripple (see HiveSphere).
 */
export const DanceArcs = () => {
  const dpr = useThree((state) => state.viewport.dpr)
  const reducedMotion = useRef(false)
  reducedMotion.current = useReducedMotion()

  const { lines, heads, arcs } = useMemo(() => {
    const lines = new BufferGeometry()
    const vertices = SLOTS * SEGMENTS * 2
    lines.setAttribute('position', new BufferAttribute(new Float32Array(vertices * 3), 3))
    lines.setAttribute('aT', new BufferAttribute(new Float32Array(vertices), 1))
    lines.setAttribute('aBirth', new BufferAttribute(new Float32Array(vertices).fill(-1000), 1))
    const heads = new BufferGeometry()
    heads.setAttribute('position', new BufferAttribute(new Float32Array(SLOTS * 3), 3))
    heads.setAttribute('aAlpha', new BufferAttribute(new Float32Array(SLOTS), 1))
    const arcs: (Arc | null)[] = Array.from({ length: SLOTS }, () => null)
    return { lines, heads, arcs }
  }, [])

  const lineMaterial = useMemo(
    () =>
      new ShaderMaterial({
        vertexShader: danceVertexShader,
        fragmentShader: danceFragmentShader,
        uniforms: { uTime: { value: 0 }, uColor: { value: sceneColors.honey }, uTravel: { value: TRAVEL }, uStrength: { value: 2.3 } },
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    [],
  )
  const headMaterial = useMemo(
    () =>
      new ShaderMaterial({
        vertexShader: headVertexShader,
        fragmentShader: spriteFragmentShader,
        uniforms: { uColor: { value: sceneColors.honey.clone().multiplyScalar(2.4) }, uSize: { value: 0 } },
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    [],
  )

  const cursor = useRef({ next: 0, seen: -1 })
  const scratch = useMemo(() => new Vector3(), [])

  const addArc = (from: Vector3, to: Vector3, birth: number) => {
    const slot = cursor.current.next
    cursor.current.next = (slot + 1) % SLOTS
    const angle = Math.acos(Math.min(1, Math.max(-1, from.dot(to))))
    const arc: Arc = { from, to, angle, lift: 0.03 + angle * 0.24, birth }
    arcs[slot] = arc

    const position = lines.getAttribute('position') as BufferAttribute
    const along = lines.getAttribute('aT') as BufferAttribute
    const born = lines.getAttribute('aBirth') as BufferAttribute
    for (let s = 0; s < SEGMENTS; s++) {
      for (let end = 0; end < 2; end++) {
        const t = (s + end) / SEGMENTS
        const vertex = (slot * SEGMENTS + s) * 2 + end
        pointOnArc(arc, t, scratch)
        position.setXYZ(vertex, scratch.x, scratch.y, scratch.z)
        along.setX(vertex, t)
        born.setX(vertex, birth)
      }
    }
    position.needsUpdate = true
    along.needsUpdate = true
    born.needsUpdate = true
  }

  useFrame(({ clock }) => {
    const time = clock.elapsedTime
    lineMaterial.uniforms.uTime.value = time
    lineMaterial.uniforms.uStrength.value = 2.3 * layerMix.dance
    headMaterial.uniforms.uSize.value = 46 * dpr * layerMix.dance

    // New dances since the last frame become arcs; the store keeps them newest first.
    const { dances, order } = useHiveStore.getState()
    const seen = cursor.current.seen
    // Off screen, dances still advance the cursor, so turning the layer on does not replay old ones.
    dances
      .filter((dance) => dance.key > seen && layerMix.dance > 0.5)
      .reverse()
      .forEach((dance) => {
        const from = sphereLayout.centers[order.indexOf(dance.from)]
        if (!from) return
        dance.to.forEach((id, i) => {
          const to = sphereLayout.centers[order.indexOf(id)]
          // With reduced motion the path appears whole and simply fades.
          if (to) addArc(from, to, reducedMotion.current ? time - TRAVEL : time + i * STAGGER)
        })
      })
    cursor.current.seen = dances[0]?.key ?? seen

    const position = heads.getAttribute('position') as BufferAttribute
    const alpha = heads.getAttribute('aAlpha') as BufferAttribute
    arcs.forEach((arc, slot) => {
      const age = arc ? time - arc.birth : -1
      if (!arc || age < 0 || age > TRAVEL + 1.8 || reducedMotion.current) {
        alpha.setX(slot, 0)
        return
      }
      pointOnArc(arc, travelled(age), scratch)
      position.setXYZ(slot, scratch.x, scratch.y, scratch.z)
      // In flight the head is steady; on arrival it flares once as the recruit joins.
      alpha.setX(slot, age < TRAVEL ? 0.85 : 1.6 * Math.exp(-(age - TRAVEL) * 3.2))
    })
    position.needsUpdate = true
    alpha.needsUpdate = true
  })

  return (
    <group>
      <lineSegments geometry={lines} material={lineMaterial} frustumCulled={false} raycast={() => null} renderOrder={3} />
      <points geometry={heads} material={headMaterial} frustumCulled={false} raycast={() => null} renderOrder={3} />
    </group>
  )
}
