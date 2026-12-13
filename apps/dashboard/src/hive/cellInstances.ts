import { AdditiveBlending, Color, DoubleSide, InstancedBufferAttribute, InstancedMesh, Matrix4, ShaderMaterial, Vector2, Vector3, Vector4 } from 'three'
import { sceneColors } from '../theme'
import { RIM_WIDTH } from './cellGeometry'
import type { SphereCell } from './goldberg'
import { cellFragmentShader, cellVertexShader, MAX_RIPPLES } from './shaders'

/** Share of a cell's footprint the cell fills; the rest is the dark seam between neighbours. */
const CELL_GAP = 0.93

/** The material every hive draws its cells with: the main hive and a daughter hive after swarming. */
export const createCellMaterial = () =>
  new ShaderMaterial({
    vertexShader: cellVertexShader,
    fragmentShader: cellFragmentShader,
    uniforms: {
      uTime: { value: 0 },
      uIntro: { value: 0 },
      uWinter: { value: 0 },
      uThreat: { value: 0 },
      uAlarm: { value: 99 },
      uCoreLight: { value: 0 },
      uCoreColor: { value: new Color() },
      uCoreFocus: { value: 0 },
      uHeartbeat: { value: 99 },
      uShake: { value: 1 },
      uScan: { value: new Vector2(2, 0) },
      uRimWidth: { value: RIM_WIDTH },
      uRipples: { value: Array.from({ length: MAX_RIPPLES }, () => new Vector4(0, 1, 0, -100)) },
      uRippleKind: { value: new Array(MAX_RIPPLES).fill(0) },
      uActive: { value: sceneColors.active },
      uError: { value: sceneColors.error },
      uHot: { value: sceneColors.hot },
      uHoney: { value: sceneColors.honey },
      uSleep: { value: sceneColors.sleep },
      uIce: { value: sceneColors.ice },
    },
    transparent: true,
    blending: AdditiveBlending,
    depthWrite: false,
    side: DoubleSide,
    toneMapped: false,
  })

/**
 * Instance attributes for cells of one shape: placement plus the values the shader animates.
 * `birth` gives each cell the moment it grows in on the material's uIntro timeline.
 */
export const setUpCellInstances = (
  mesh: InstancedMesh,
  cells: SphereCell[],
  radius: number,
  birth: (cell: SphereCell) => number,
) => {
  const count = cells.length
  const centers = new Float32Array(count * 3)
  const meta = new Float32Array(count * 4)
  const matrix = new Matrix4()
  const scale = new Vector3()

  cells.forEach((cell, i) => {
    const size = cell.radius * radius * CELL_GAP
    matrix.copy(cell.basis).scale(scale.set(size, size, size))
    matrix.setPosition(cell.center.clone().multiplyScalar(radius))
    mesh.setMatrixAt(i, matrix)
    cell.center.toArray(centers, i * 3)
    meta[i * 4] = Math.random() * Math.PI * 2
    meta[i * 4 + 1] = birth(cell) + Math.random() * 0.25
  })

  mesh.instanceMatrix.needsUpdate = true
  const attribute = (array: Float32Array, size: number) => new InstancedBufferAttribute(array, size)
  mesh.geometry.setAttribute('aCenter', attribute(centers, 3))
  mesh.geometry.setAttribute('aMeta', attribute(meta, 4))
  mesh.geometry.setAttribute('aState', attribute(new Float32Array(count * 4), 4))
  mesh.geometry.setAttribute('aFlags', attribute(new Float32Array(count * 4).fill(1), 4))
  mesh.geometry.setAttribute('aSleep', attribute(new Float32Array(count), 1))
}
