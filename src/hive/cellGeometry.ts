import { BufferAttribute, BufferGeometry, ExtrudeGeometry, Path, Shape, Vector2 } from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'

/** Width of the glowing rim, as a share of the cell radius. */
export const RIM_WIDTH = 0.13

/** Corners of a regular polygon in the XY plane, the first one on +X. */
const polygonPoints = (sides: number, radius: number) =>
  Array.from({ length: sides }, (_, i) => {
    const angle = (i / sides) * Math.PI * 2
    return new Vector2(Math.cos(angle) * radius, Math.sin(angle) * radius)
  })

/**
 * "Polygon radius" of a point: 0 at the centre, 1 on the outline of the unit polygon.
 * Unlike plain distance it is constant along each edge, so gradients follow the cell's shape.
 */
const polygonRadius = (x: number, y: number, sides: number) => {
  const sector = (Math.PI * 2) / sides
  const angle = ((Math.atan2(y, x) % sector) + sector) % sector
  return (Math.hypot(x, y) * Math.cos(angle - sector / 2)) / Math.cos(sector / 2)
}

/** Tags every vertex with its part (0 rim, 1 pane) and polygon radius, for the cell shader. */
const tag = (geometry: BufferGeometry, part: 0 | 1, sides: number) => {
  const position = geometry.getAttribute('position')
  const edge = new Float32Array(position.count)
  for (let i = 0; i < position.count; i++) edge[i] = polygonRadius(position.getX(i), position.getY(i), sides)
  geometry.setAttribute('aEdge', new BufferAttribute(edge, 1))
  geometry.setAttribute('aPart', new BufferAttribute(new Float32Array(position.count).fill(part), 1))
  return geometry
}

/** The raised rim: a polygonal neon tube around the cell. */
const createRim = (sides: number) => {
  const shape = new Shape(polygonPoints(sides, 1))
  shape.holes.push(new Path(polygonPoints(sides, 1 - RIM_WIDTH).reverse()))
  const geometry = new ExtrudeGeometry(shape, {
    depth: 0.14,
    bevelEnabled: true,
    bevelThickness: 0.035,
    bevelSize: 0.02,
    bevelSegments: 2,
  })
  geometry.translate(0, 0, -0.07)
  return geometry
}

/** The glass pane: a fan around a centre vertex, so the shader gets a radius from 0 to the rim. */
const createPane = (sides: number) => {
  const corners = polygonPoints(sides, 1 - RIM_WIDTH * 0.5)
  const positions: number[] = []
  corners.forEach((corner, i) => {
    const next = corners[(i + 1) % sides]
    positions.push(0, 0, -0.02, corner.x, corner.y, -0.02, next.x, next.y, -0.02)
  })
  const count = positions.length / 3
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3))
  geometry.setAttribute('normal', new BufferAttribute(new Float32Array(count * 3).map((_, i) => (i % 3 === 2 ? 1 : 0)), 3))
  geometry.setAttribute('uv', new BufferAttribute(new Float32Array(count * 2), 2))
  return geometry
}

/** One geometry per cell shape: rim and pane together, drawn in a single instanced call. */
export const createCellGeometry = (sides: number) => {
  const merged = mergeGeometries([tag(createRim(sides), 0, sides), tag(createPane(sides), 1, sides)])
  if (!merged) throw new Error(`Could not build the ${sides}-sided cell geometry`)
  return merged
}

/** Only the rim, for the selection marker. */
export const createRimGeometry = (sides: number) => tag(createRim(sides), 0, sides)
