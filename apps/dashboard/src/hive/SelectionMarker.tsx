import { Html } from '@react-three/drei'
import { useFrame } from '@react-three/fiber'
import { useMemo, useRef } from 'react'
import { AdditiveBlending, DoubleSide, Group, Matrix4, Quaternion, ShaderMaterial } from 'three'
import { useHiveStore } from '../state/hiveStore'
import { sceneColors } from '../theme'
import { formatPercent } from '../ui/format'
import { STATUS_LABEL } from '../ui/labels'
import { useReducedMotion } from '../ui/useReducedMotion'
import { createRimGeometry } from './cellGeometry'
import { buildGoldbergCells, frequencyForCellCount } from './goldberg'
import { SPHERE_RADIUS } from './layout'
import { markerFragmentShader } from './shaders'

const SONAR_PERIOD = 1.8

const markerMaterial = () =>
  new ShaderMaterial({
    vertexShader: /* glsl */ `void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: markerFragmentShader,
    uniforms: { uColor: { value: sceneColors.hot }, uOpacity: { value: 0 } },
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    side: DoubleSide,
    toneMapped: false,
  })

/**
 * Target lock: the selected cell gets a bright outline and a sonar ring in 3D, and screen-aligned
 * brackets that close in on it with a leader line out to a short tag.
 */
export const SelectionMarker = () => {
  const selectedId = useHiveStore((state) => state.selectedId)
  const slot = useHiveStore((state) => (state.selectedId ? state.order.indexOf(state.selectedId) : -1))
  const cellCount = useHiveStore((state) => state.order.length)
  const reducedMotion = useReducedMotion()
  const cellData = useHiveStore((state) => (state.selectedId ? state.cells[state.selectedId] : undefined))

  const frequency = Math.max(6, frequencyForCellCount(cellCount))
  const cells = useMemo(() => buildGoldbergCells(frequency), [frequency])
  const cell = slot >= 0 ? cells[slot] : undefined

  const geometry = useMemo(() => (cell?.sides === 5 ? createRimGeometry(5) : createRimGeometry(6)), [cell?.sides])
  const outline = useMemo(markerMaterial, [])
  const sonar = useMemo(markerMaterial, [])
  const group = useRef<Group>(null)
  const appearedAt = useRef(0)

  const placement = useMemo(() => {
    if (!cell) return null
    const size = cell.radius * SPHERE_RADIUS
    const rotation = new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(cell.basis))
    return { size, rotation, position: cell.center.clone().multiplyScalar(SPHERE_RADIUS + 0.18) }
  }, [cell])

  useFrame(({ clock }) => {
    const time = clock.elapsedTime
    if (!group.current || !placement) return
    if (group.current.userData.id !== selectedId) {
      group.current.userData.id = selectedId
      appearedAt.current = time
    }

    const sinceSelect = time - appearedAt.current
    const enter = Math.min(1, sinceSelect / 0.35)
    outline.uniforms.uOpacity.value = enter * (reducedMotion ? 1.4 : 1.2 + 0.3 * Math.sin(time * 4))

    const [outlineMesh, sonarMesh] = group.current.children
    outlineMesh.scale.setScalar(placement.size * (1.08 + (1 - enter) * 0.4))

    if (reducedMotion) {
      sonar.uniforms.uOpacity.value = 0
      return
    }
    const wave = (sinceSelect % SONAR_PERIOD) / SONAR_PERIOD
    sonarMesh.scale.setScalar(placement.size * (1.1 + wave * 1.3))
    sonar.uniforms.uOpacity.value = enter * Math.pow(1 - wave, 2) * 0.9
  })

  if (!placement) return null

  const failing = cellData?.status === 'error' || cellData?.status === 'quarantine'
  const working = cellData?.status === 'active' || cellData?.status === 'idle'

  return (
    <>
      <group ref={group} position={placement.position} quaternion={placement.rotation}>
        <mesh geometry={geometry} material={outline} raycast={() => null} renderOrder={3} />
        <mesh geometry={geometry} material={sonar} raycast={() => null} renderOrder={3} position-z={-0.04} />
      </group>
      <Html position={placement.position} center zIndexRange={[4, 0]} style={{ pointerEvents: 'none' }}>
        {/* Re-keyed per cell so the lock-on plays again for every new selection. */}
        <div key={selectedId} className="lock" data-tone={failing ? 'ember' : cellData?.trembling ? 'honey' : 'glacier'}>
          <svg className="lock__brackets" viewBox="-40 -40 80 80" aria-hidden="true">
            <path d="M-30 -16V-30H-16M16 -30H30V-16M30 16V30H16M-16 30H-30V16" />
          </svg>
          <svg className="lock__leader" viewBox="0 0 120 60" aria-hidden="true">
            <path d="M0 60 34 26H120" pathLength={1} />
          </svg>
          {cellData && (
            // The same plate as the hover tip, so a picked cell reads like a pointed one, only pinned.
            <div className="lock__tag">
              <span className={`status-dot status-dot--${cellData.trembling ? 'tremble' : cellData.status}`} aria-hidden="true" />
              <b>
                <span className="arrive" key={cellData.name}>{cellData.name}</span>
              </b>
              <span>
                {cellData.trembling ? 'тремор' : working ? formatPercent(cellData.load) : STATUS_LABEL[cellData.status].toLowerCase()}
              </span>
            </div>
          )}
        </div>
      </Html>
    </>
  )
}
