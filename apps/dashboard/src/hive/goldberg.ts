import { Matrix4, Vector3 } from 'three'

/**
 * One cell of a Goldberg polyhedron (the dual of a geodesic icosphere).
 * Every cell is a hexagon except exactly 12 pentagons, at the icosahedron's vertices.
 */
export type SphereCell = {
  index: number
  /** Unit vector from the sphere centre to the cell centre. */
  center: Vector3
  /** Corners on the unit sphere, ordered counter-clockwise seen from outside. */
  corners: Vector3[]
  sides: 5 | 6
  /** Mean distance from centre to corners, in the tangent plane. */
  radius: number
  /** Places a flat polygon built in the XY plane (first corner on +X) onto the sphere. */
  basis: Matrix4
}

const PHI = (1 + Math.sqrt(5)) / 2

const ICOSAHEDRON_VERTICES: [number, number, number][] = [
  [-1, PHI, 0], [1, PHI, 0], [-1, -PHI, 0], [1, -PHI, 0],
  [0, -1, PHI], [0, 1, PHI], [0, -1, -PHI], [0, 1, -PHI],
  [PHI, 0, -1], [PHI, 0, 1], [-PHI, 0, -1], [-PHI, 0, 1],
]

const ICOSAHEDRON_FACES: [number, number, number][] = [
  [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
  [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
  [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
  [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
]

/** Number of cells for a given subdivision frequency: 10·n² + 2. */
export const cellCountForFrequency = (frequency: number) => 10 * frequency * frequency + 2

/** Smallest frequency whose sphere holds at least `count` cells. */
export const frequencyForCellCount = (count: number) =>
  Math.max(1, Math.ceil(Math.sqrt(Math.max(0, count - 2) / 10)))

type Geodesic = { vertices: Vector3[]; triangles: [number, number, number][] }

const buildGeodesic = (frequency: number): Geodesic => {
  const vertices: Vector3[] = []
  const indexByKey = new Map<string, number>()
  const triangles: [number, number, number][] = []

  const vertexIndex = (point: Vector3) => {
    const unit = point.clone().normalize()
    const key = `${unit.x.toFixed(5)},${unit.y.toFixed(5)},${unit.z.toFixed(5)}`
    const known = indexByKey.get(key)
    if (known !== undefined) return known
    vertices.push(unit)
    indexByKey.set(key, vertices.length - 1)
    return vertices.length - 1
  }

  for (const [ia, ib, ic] of ICOSAHEDRON_FACES) {
    const a = new Vector3(...ICOSAHEDRON_VERTICES[ia])
    const ab = new Vector3(...ICOSAHEDRON_VERTICES[ib]).sub(a).divideScalar(frequency)
    const ac = new Vector3(...ICOSAHEDRON_VERTICES[ic]).sub(a).divideScalar(frequency)
    const pointAt = (i: number, j: number) =>
      vertexIndex(a.clone().addScaledVector(ab, i).addScaledVector(ac, j))

    for (let i = 0; i < frequency; i++) {
      for (let j = 0; j < frequency - i; j++) {
        triangles.push([pointAt(i, j), pointAt(i + 1, j), pointAt(i, j + 1)])
        if (i + j < frequency - 1) {
          triangles.push([pointAt(i + 1, j), pointAt(i + 1, j + 1), pointAt(i, j + 1)])
        }
      }
    }
  }

  return { vertices, triangles }
}

/**
 * Orders cells by longitude, then top to bottom. Consecutive slots then form a meridian
 * wedge, so cells that arrive together (one service's cells, say) share a district of the hive.
 */
const byLongitudeThenLatitude = (a: SphereCell, b: SphereCell) => {
  const longitude = (cell: SphereCell) => Math.round(Math.atan2(cell.center.z, cell.center.x) * 1000)
  return longitude(a) - longitude(b) || b.center.y - a.center.y
}

const cache = new Map<number, SphereCell[]>()

/** Cells of the Goldberg sphere for a frequency; built once and shared. */
export const buildGoldbergCells = (frequency: number): SphereCell[] => {
  const cached = cache.get(frequency)
  if (cached) return cached
  const cells = generateCells(frequency)
  cache.set(frequency, cells)
  return cells
}

const generateCells = (frequency: number): SphereCell[] => {
  const { vertices, triangles } = buildGeodesic(frequency)

  const centroids = triangles.map(([a, b, c]) =>
    vertices[a].clone().add(vertices[b]).add(vertices[c]).normalize(),
  )
  const trianglesAtVertex: number[][] = vertices.map(() => [])
  triangles.forEach((triangle, t) => triangle.forEach((v) => trianglesAtVertex[v].push(t)))

  const cells = vertices.map((center, v): SphereCell => {
    const tangentX = new Vector3()
    const tangentY = new Vector3()
    const helper = Math.abs(center.y) < 0.9 ? new Vector3(0, 1, 0) : new Vector3(1, 0, 0)
    tangentX.crossVectors(helper, center).normalize()
    tangentY.crossVectors(center, tangentX)

    const corners = trianglesAtVertex[v]
      .map((t) => centroids[t])
      .map((corner) => {
        const offset = corner.clone().sub(center)
        return { corner, angle: Math.atan2(offset.dot(tangentY), offset.dot(tangentX)) }
      })
      .sort((p, q) => p.angle - q.angle)
      .map(({ corner }) => corner)

    const inPlane = (corner: Vector3) => {
      const offset = corner.clone().sub(center)
      return offset.addScaledVector(center, -offset.dot(center))
    }
    const radius = corners.reduce((sum, corner) => sum + inPlane(corner).length(), 0) / corners.length

    const axisX = inPlane(corners[0]).normalize()
    const axisY = new Vector3().crossVectors(center, axisX)
    const basis = new Matrix4().makeBasis(axisX, axisY, center)

    return { index: v, center, corners, sides: corners.length === 5 ? 5 : 6, radius, basis }
  })

  return cells.sort(byLongitudeThenLatitude).map((cell, index) => ({ ...cell, index }))
}
