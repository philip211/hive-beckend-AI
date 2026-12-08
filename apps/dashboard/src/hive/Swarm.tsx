import { Html } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AdditiveBlending,
  BufferAttribute,
  BufferGeometry,
  Group,
  InstancedBufferAttribute,
  InstancedMesh,
  ShaderMaterial,
  Vector3,
} from 'three'
import { useHiveStore } from '../state/hiveStore'
import { sceneColors } from '../theme'
import { formatInteger, formatPercent } from '../ui/format'
import { useReducedMotion } from '../ui/useReducedMotion'
import { createCellGeometry } from './cellGeometry'
import { createCellMaterial, setUpCellInstances } from './cellInstances'
import { buildGoldbergCells } from './goldberg'
import { DAUGHTER_DISTANCE, DAUGHTER_RADIUS, SPHERE_RADIUS, swarmLayout } from './layout'
import { beeVertexShader, orbFragmentShader, shellVertexShader, spriteFragmentShader } from './shaders'

const DAUGHTER_FREQUENCY = 3
const GROW_SPREAD = 1.6
const BEES = 180

const easeTowards = (value: number, target: number, rate: number, delta: number) => value + (target - value) * (1 - Math.exp(-delta * rate))

/** On the right of the current view, a little above the equator and towards the camera. */
const anchorFromCamera = (cameraPosition: Vector3) => {
  const toCamera = cameraPosition.clone().setY(0).normalize()
  const right = new Vector3(0, 1, 0).cross(toCamera).normalize()
  return right.multiplyScalar(DAUGHTER_DISTANCE).addScaledVector(toCamera, 0.5).add(new Vector3(0, 0.45, 0))
}

/**
 * Swarming (12): the app that outgrew the shared hive moves into its own.
 * A daughter hive grows cell by cell from the side facing the old one while a stream of bees
 * carries the app over; once settled it stays, glowing quietly, until the next cycle.
 */
export const Swarm = () => {
  const camera = useThree((state) => state.camera)
  const dpr = useThree((state) => state.viewport.dpr)
  const reducedMotion = useRef(false)
  reducedMotion.current = useReducedMotion()
  const root = useRef<Group>(null)
  const meshRefs = useRef<(InstancedMesh | null)[]>([])
  const shown = useRef(0)
  const beeStrength = useRef(0)
  const [visible, setVisible] = useState(false)

  const groups = useMemo(() => {
    const cells = buildGoldbergCells(DAUGHTER_FREQUENCY)
    return [cells.filter((cell) => cell.sides === 6), cells.filter((cell) => cell.sides === 5)]
  }, [])
  const geometries = useMemo(() => [createCellGeometry(6), createCellGeometry(5)], [])
  const material = useMemo(createCellMaterial, [])
  const queen = useMemo(
    () =>
      new ShaderMaterial({
        vertexShader: shellVertexShader,
        fragmentShader: orbFragmentShader,
        uniforms: { uColor: { value: sceneColors.honey }, uStrength: { value: 0 } },
        transparent: true,
        blending: AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    [],
  )

  const bees = useMemo(() => {
    const geometry = new BufferGeometry()
    const start = new Float32Array(BEES * 3)
    const bend = new Float32Array(BEES * 3)
    const end = new Float32Array(BEES * 3)
    const flight = new Float32Array(BEES * 2)
    const random = () => new Vector3(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1)
    for (let i = 0; i < BEES; i++) {
      random().normalize().multiplyScalar(0.9).toArray(end, i * 3)
      random().multiplyScalar(0.9).add(new Vector3(0, 0.6, 0)).toArray(bend, i * 3)
      flight[i * 2] = Math.random()
      flight[i * 2 + 1] = 0.22 + Math.random() * 0.2
    }
    geometry.setAttribute('position', new BufferAttribute(new Float32Array(BEES * 3), 3))
    geometry.setAttribute('aStart', new BufferAttribute(start, 3))
    geometry.setAttribute('aBend', new BufferAttribute(bend, 3))
    geometry.setAttribute('aEnd', new BufferAttribute(end, 3))
    geometry.setAttribute('aFlight', new BufferAttribute(flight, 2))
    const material = new ShaderMaterial({
      vertexShader: beeVertexShader,
      fragmentShader: spriteFragmentShader,
      uniforms: {
        uTime: { value: 0 },
        uStrength: { value: 0 },
        uSize: { value: 0 },
        uTarget: { value: new Vector3() },
        uColor: { value: sceneColors.honey.clone().multiplyScalar(1.25) },
      },
      transparent: true,
      blending: AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    })
    return { geometry, material }
  }, [])

  /** Bees leave from the hemisphere of the old hive that faces the new one. */
  const aimBees = (anchor: Vector3) => {
    const toward = anchor.clone().normalize()
    const start = bees.geometry.getAttribute('aStart') as BufferAttribute
    const point = new Vector3()
    for (let i = 0; i < BEES; i++) {
      do point.set(Math.random() * 2 - 1, Math.random() * 2 - 1, Math.random() * 2 - 1).normalize()
      while (point.dot(toward) < 0.15)
      point.multiplyScalar(SPHERE_RADIUS * 1.02)
      start.setXYZ(i, point.x, point.y, point.z)
    }
    start.needsUpdate = true
    bees.material.uniforms.uTarget.value.copy(anchor)
  }

  /** Cells grow in from the side facing the old hive, where the bees arrive. */
  const placeCells = (anchor: Vector3) => {
    const homeward = anchor.clone().negate().normalize()
    groups.forEach((cells, g) => {
      const mesh = meshRefs.current[g]
      if (mesh) setUpCellInstances(mesh, cells, DAUGHTER_RADIUS, (cell) => ((1 - cell.center.dot(homeward)) / 2) * GROW_SPREAD)
    })
  }

  useLayoutEffect(() => {
    groups.forEach((cells, g) => {
      const mesh = meshRefs.current[g]
      if (mesh) setUpCellInstances(mesh, cells, DAUGHTER_RADIUS, () => 99)
    })
  }, [groups])

  const label = useRef<HTMLDivElement>(null)

  useFrame(({ clock }, delta) => {
    const time = clock.elapsedTime
    const calm = reducedMotion.current
    const swarm = useHiveStore.getState().hive.swarm

    if (swarm && !swarmLayout.anchor) {
      swarmLayout.anchor = anchorFromCamera(camera.position)
      placeCells(swarmLayout.anchor)
      aimBees(swarmLayout.anchor)
      setVisible(true)
    }
    const anchor = swarmLayout.anchor
    if (!anchor) return

    // The shown progress follows the stream's steps smoothly; with no swarm the hive folds away.
    const target = swarm ? Math.max(0.04, swarm.progress) : 0
    shown.current = calm ? target : easeTowards(shown.current, target, swarm ? 2.2 : 1.6, delta)
    swarmLayout.presence = Math.min(1, shown.current * 3)
    if (!swarm && shown.current < 0.003) {
      swarmLayout.anchor = null
      swarmLayout.presence = 0
      shown.current = 0
      setVisible(false)
      return
    }

    root.current?.position.copy(anchor)
    if (root.current) root.current.rotation.y = calm ? 0 : time * 0.12

    const uniforms = material.uniforms
    uniforms.uTime.value = time
    uniforms.uIntro.value = shown.current * (GROW_SPREAD + 1.05)
    queen.uniforms.uStrength.value = swarmLayout.presence * (1.1 + (calm ? 0 : 0.35 * Math.sin(time * 3)))

    const migrating = swarm?.stage === 'migrating'
    groups.forEach((cells, g) => {
      const geometry = meshRefs.current[g]?.geometry
      const state = geometry?.getAttribute('aState') as InstancedBufferAttribute | undefined
      const flags = geometry?.getAttribute('aFlags') as InstancedBufferAttribute | undefined
      const meta = geometry?.getAttribute('aMeta') as InstancedBufferAttribute | undefined
      if (!state || !flags || !meta) return
      const stateArray = state.array as Float32Array
      const flagsArray = flags.array as Float32Array
      const metaArray = meta.array as Float32Array
      for (let i = 0; i < cells.length; i++) {
        const phase = metaArray[i * 4]
        // A young hive works hard while the move is on, then settles to an even glow.
        const work = migrating ? 0.75 + 0.35 * Math.sin(time * 2.4 + phase * 3) : 0.55 + 0.15 * Math.sin(time * 1.1 + phase * 3)
        stateArray[i * 4] = work * 1.25
        stateArray[i * 4 + 1] = work * 0.12
        stateArray[i * 4 + 2] = 0
        stateArray[i * 4 + 3] = 0
        flagsArray[i * 4] = 0
        flagsArray[i * 4 + 1] = 1
        flagsArray[i * 4 + 2] = 0
        flagsArray[i * 4 + 3] = 0
        metaArray[i * 4 + 2] = 0
        metaArray[i * 4 + 3] = 0
      }
      state.needsUpdate = true
      flags.needsUpdate = true
      meta.needsUpdate = true
    })

    beeStrength.current = easeTowards(beeStrength.current, migrating && !calm ? 1 : 0, 2, delta)
    bees.material.uniforms.uTime.value = time
    bees.material.uniforms.uStrength.value = beeStrength.current
    bees.material.uniforms.uSize.value = 34 * dpr

    if (label.current && swarm) {
      label.current.dataset.stage = swarm.stage
      const detail = label.current.querySelector('span')
      if (detail)
        detail.textContent =
          swarm.stage === 'migrating' ? `переезжает: ${formatPercent(swarm.progress)}` : `свой улей, ${formatInteger(swarm.cells)} экз.`
      const name = label.current.querySelector('b')
      if (name) name.textContent = swarm.app
    }
    if (label.current) label.current.style.opacity = String(swarmLayout.presence)
  })

  return (
    <>
      <group ref={root} visible={visible}>
        {groups.map((cells, g) => (
          <instancedMesh
            key={g}
            ref={(mesh) => {
              meshRefs.current[g] = mesh
            }}
            args={[geometries[g], material, cells.length]}
            raycast={() => null}
            frustumCulled={false}
            renderOrder={2}
          />
        ))}
        <mesh material={queen} raycast={() => null} renderOrder={1}>
          <sphereGeometry args={[0.07, 24, 24]} />
        </mesh>
        {visible && (
          <Html position={[0, -DAUGHTER_RADIUS - 0.28, 0]} center zIndexRange={[5, 0]} style={{ pointerEvents: 'none' }}>
            <div ref={label} className="swarm-label">
              <b />
              <span />
            </div>
          </Html>
        )}
      </group>
      <points geometry={bees.geometry} material={bees.material} frustumCulled={false} raycast={() => null} renderOrder={3} visible={visible} />
    </>
  )
}
