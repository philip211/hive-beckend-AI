import { Html } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useMemo, useRef, useState } from 'react'
import { AdditiveBlending, BufferAttribute, BufferGeometry, DoubleSide, ShaderMaterial, Vector3, Vector4 } from 'three'
import { selectFocusedGroup, useHiveStore } from '../state/hiveStore'
import { sceneColors } from '../theme'
import { useReducedMotion } from '../ui/useReducedMotion'
import {
  beamFragmentShader,
  graticuleFragmentShader,
  graticuleVertexShader,
  holoVertexShader,
  MAX_DISTRICTS,
  plateFragmentShader,
} from './holoShaders'
import { computeDistricts, districtLayout, LABEL_RADIUS, PLATE_Y, SPHERE_RADIUS, type District } from './layout'
import { layerMix } from './sceneLayers'

const GRATICULE_RADIUS = SPHERE_RADIUS * 1.075
const MERIDIAN_SEGMENTS = 48
/** How often district borders and shares are recounted, in seconds. */
const RECOUNT = 0.5
/** The projector switches on after the cells start assembling. */
const APPEAR_DELAY = 0.6
const APPEAR_TIME = 2.4
/** The projection light rises from the plate into the hive's lower cap. */
const BEAM_TOP = -1.72
const BEAM_HEIGHT = BEAM_TOP - PLATE_Y

const additive = (vertexShader: string, fragmentShader: string, uniforms: Record<string, { value: unknown }>) =>
  new ShaderMaterial({
    vertexShader,
    fragmentShader,
    uniforms,
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
    side: DoubleSide,
  })

/** Borders between districts: a meridian over the hive, then a drop line down to the plate. */
const buildGraticule = (districts: District[]) => {
  const positions: number[] = []
  const sides: number[] = []
  const along: number[] = []
  const push = (point: Vector3, t: number, left: number, right: number) => {
    positions.push(point.x, point.y, point.z)
    sides.push(left, right)
    along.push(t)
  }
  districts.forEach((district, i) => {
    const angle = district.start
    const left = i === 0 ? districts.length - 1 : i - 1
    const point = (polar: number) =>
      new Vector3(Math.sin(polar) * Math.cos(angle), Math.cos(polar), Math.sin(polar) * Math.sin(angle)).multiplyScalar(GRATICULE_RADIUS)
    for (let s = 0; s < MERIDIAN_SEGMENTS; s++) {
      const a = (s / MERIDIAN_SEGMENTS) * Math.PI
      const b = ((s + 1) / MERIDIAN_SEGMENTS) * Math.PI
      // The line is drawn top to bottom during the intro: 0 at the pole, 0.8 at the south pole.
      push(point(a), (s / MERIDIAN_SEGMENTS) * 0.8, left, i)
      push(point(b), ((s + 1) / MERIDIAN_SEGMENTS) * 0.8, left, i)
    }
    // From the equator down to the border tick on the plate.
    push(point(Math.PI / 2), 0.4, left, i)
    push(new Vector3(Math.cos(angle) * 2.1, PLATE_Y, Math.sin(angle) * 2.1), 0.75, left, i)
  })
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  geometry.setAttribute('aSides', new BufferAttribute(new Float32Array(sides), 2))
  geometry.setAttribute('aT', new BufferAttribute(new Float32Array(along), 1))
  return geometry
}

const signatureOf = (districts: District[]) => districts.map((d) => `${d.group}:${d.start.toFixed(3)}`).join('|')

/**
 * The holographic projector the hive floats over. Every group owns the sector right under its
 * district: the bar shows how much of the group works, fails or sleeps, a label names it,
 * and the district's borders run up over the sphere. Hovering or pinning a group lights all three.
 */
export const HoloBase = () => {
  const camera = useThree((state) => state.camera)
  const reducedMotion = useRef(false)
  reducedMotion.current = useReducedMotion()
  const previewGroupOn = useHiveStore((state) => state.previewGroupOn)
  const togglePinnedGroup = useHiveStore((state) => state.togglePinnedGroup)
  const [districts, setDistricts] = useState<District[]>([])
  const signature = useRef('')
  const lastCount = useRef(-Infinity)
  const startedAt = useRef<number | null>(null)
  const labels = useRef<(HTMLButtonElement | null)[]>([])

  const plate = useMemo(
    () =>
      additive(holoVertexShader, plateFragmentShader, {
        uTime: { value: 0 },
        uAppear: { value: 0 },
        uLevel: { value: 0.35 },
        uHeartbeat: { value: 99 },
        uThreat: { value: 0 },
        uWinter: { value: 0 },
        uCenter: { value: new Vector3(0, PLATE_Y, 0) },
        uActive: { value: sceneColors.active },
        uError: { value: sceneColors.error },
        uSleep: { value: sceneColors.sleep },
        uHot: { value: sceneColors.hot },
        uIce: { value: sceneColors.ice },
        uCount: { value: 0 },
        uStart: { value: new Array(MAX_DISTRICTS).fill(0) },
        uEnd: { value: new Array(MAX_DISTRICTS).fill(0) },
        uStats: { value: Array.from({ length: MAX_DISTRICTS }, () => new Vector4()) },
      }),
    [],
  )
  const beam = useMemo(
    () => additive(holoVertexShader, beamFragmentShader, { uTime: { value: 0 }, uAppear: { value: 0 }, uColor: { value: sceneColors.active } }),
    [],
  )
  const graticuleMaterial = useMemo(
    () =>
      additive(graticuleVertexShader, graticuleFragmentShader, {
        uFocus: { value: -1 },
        uAppear: { value: 0 },
        uLevel: { value: 0 },
        uColor: { value: sceneColors.active },
        uHot: { value: sceneColors.hot },
      }),
    [],
  )
  const graticule = useMemo(() => buildGraticule(districts), [districts])
  const stats = useRef<Float32Array>(new Float32Array(MAX_DISTRICTS * 4))
  const toCamera = useMemo(() => new Vector3(), [])

  useFrame(({ clock }, delta) => {
    const time = clock.elapsedTime
    const calm = reducedMotion.current
    startedAt.current ??= time
    const appear = calm ? 1 : Math.min(1, Math.max(0, (time - startedAt.current - APPEAR_DELAY) / APPEAR_TIME))
    const state = useHiveStore.getState()
    const ease = (rate: number) => 1 - Math.exp(-delta * rate)

    if (time - lastCount.current > RECOUNT) {
      lastCount.current = time
      const next = computeDistricts(state.order, (id) => state.cells[id]).slice(0, MAX_DISTRICTS)
      districtLayout.districts = next
      const nextSignature = signatureOf(next)
      if (nextSignature !== signature.current) {
        signature.current = nextSignature
        setDistricts(next)
      }
    }

    const current = districtLayout.districts
    const focused = selectFocusedGroup(state)
    const focusIndex = current.findIndex((district) => district.group === focused)
    const uniforms = plate.uniforms
    uniforms.uTime.value = time
    uniforms.uAppear.value = appear
    // The plate is full on the groups screen and a faint disc elsewhere; the queen's ring only with her mechanism.
    uniforms.uLevel.value = layerMix.plate
    uniforms.uHeartbeat.value = calm || layerMix.queen < 0.5 ? 99 : Math.min(99, (performance.now() - state.pulses.heartbeat) / 1000)
    uniforms.uThreat.value += (state.hive.threat / 3 - uniforms.uThreat.value) * ease(1.5)
    uniforms.uWinter.value += ((state.hive.mode === 'winter' ? 1 : 0) - uniforms.uWinter.value) * ease(1.2)
    uniforms.uCount.value = current.length
    current.forEach((district, i) => {
      uniforms.uStart.value[i] = district.start
      uniforms.uEnd.value[i] = district.end
      // Shares ease, so a bar slides rather than jumps when a few cells change state.
      const target = [
        district.active / district.total,
        district.failing / district.total,
        district.asleep / district.total > 0.5 ? 1 : 0,
        i === focusIndex ? 1 : 0,
      ]
      const values = stats.current
      for (let k = 0; k < 4; k++) values[i * 4 + k] += (target[k] - values[i * 4 + k]) * ease(k === 3 ? 10 : 3)
      uniforms.uStats.value[i].fromArray(values, i * 4)
    })

    beam.uniforms.uTime.value = time
    beam.uniforms.uAppear.value = appear
    graticuleMaterial.uniforms.uAppear.value = calm ? 1 : Math.min(1, appear * 1.3)
    graticuleMaterial.uniforms.uLevel.value = layerMix.labels
    graticuleMaterial.uniforms.uFocus.value = focusIndex

    // Labels on the far side of the plate fade back, so the near ones read first.
    toCamera.copy(camera.position).setY(0).normalize()
    current.forEach((district, i) => {
      const label = labels.current[i]
      if (!label) return
      const mid = (district.start + district.end) / 2
      const facing = Math.cos(mid) * toCamera.x + Math.sin(mid) * toCamera.z
      const visibility = (0.45 + 0.55 * Math.max(0, Math.min(1, (facing + 0.2) / 0.8))) * appear * layerMix.labels
      label.style.opacity = String(i === focusIndex ? Math.max(visibility, 0.9 * appear * layerMix.labels) : visibility)
      // Hidden labels must not catch clicks meant for the hive.
      label.style.pointerEvents = layerMix.labels > 0.5 ? 'auto' : 'none'
      label.dataset.focused = String(i === focusIndex)
      label.dataset.asleep = String(district.asleep / district.total > 0.5)
    })
  })

  return (
    <group>
      <mesh material={plate} position={[0, PLATE_Y, 0]} rotation-x={-Math.PI / 2} raycast={() => null} renderOrder={0}>
        <circleGeometry args={[2.85, 128]} />
      </mesh>
      <mesh material={beam} position={[0, PLATE_Y + BEAM_HEIGHT / 2, 0]} raycast={() => null} renderOrder={0}>
        <cylinderGeometry args={[1.0, 2.05, BEAM_HEIGHT, 96, 1, true]} />
      </mesh>
      <lineSegments geometry={graticule} material={graticuleMaterial} frustumCulled={false} raycast={() => null} renderOrder={1} />
      {districts.map((district, i) => {
        const mid = (district.start + district.end) / 2
        // A group can lie in two runs of the sphere (a live instance added later sits at the end of the
        // order), so the key counts the group's runs before this one.
        const run = districts.slice(0, i).filter((other) => other.group === district.group).length
        return (
          <Html
            key={`${district.group}:${run}`}
            position={[Math.cos(mid) * LABEL_RADIUS, PLATE_Y, Math.sin(mid) * LABEL_RADIUS]}
            center
            zIndexRange={[3, 0]}
          >
            <button
              ref={(element) => {
                labels.current[i] = element
              }}
              type="button"
              className="district-label"
              style={{ opacity: 0 }}
              onPointerEnter={() => previewGroupOn(district.group)}
              onPointerLeave={() => previewGroupOn(null)}
              onClick={() => togglePinnedGroup(district.group)}
            >
              {district.group}
            </button>
          </Html>
        )
      })}
    </group>
  )
}
