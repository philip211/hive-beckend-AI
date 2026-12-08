import type { Vector3 } from 'three'

export const SPHERE_RADIUS = 2

/**
 * The current sphere layout, shared outside React so the camera rig can find a cell
 * without re-rendering anything. `centers[slot]` is the unit direction of that slot.
 */
export const sphereLayout: { centers: Vector3[] } = { centers: [] }

/** Index of the slot whose centre is closest to a direction from the sphere's centre. */
export const nearestSlot = (direction: Vector3) => {
  let best = -1
  let bestDot = -Infinity
  sphereLayout.centers.forEach((center, slot) => {
    const dot = center.dot(direction)
    if (dot > bestDot) {
      bestDot = dot
      best = slot
    }
  })
  return best
}

/** Daughter hive after swarming (12): radius, and where it hangs while visible. */
export const DAUGHTER_RADIUS = 0.72
export const DAUGHTER_DISTANCE = 3.55

/**
 * Where the daughter hive hangs. Set when a swarm starts, on the right of the current view,
 * and kept fixed in the world after that so the hive can still be orbited.
 */
export const swarmLayout: { anchor: Vector3 | null; presence: number } = { anchor: null, presence: 0 }

/** The projector plate under the hive: its height, and the radius group labels sit at. */
export const PLATE_Y = -2.24
export const LABEL_RADIUS = 2.66

/** One group's district: a run of slots that, sorted by longitude, spans these angles. */
export type District = {
  group: string
  /** Longitude range, radians from -PI to PI, as atan2(z, x). */
  start: number
  end: number
  total: number
  active: number
  failing: number
  asleep: number
}

/** Districts of the current layout, refreshed by the projector; others read it without re-rendering. */
export const districtLayout: { districts: District[] } = { districts: [] }

const longitudeOf = (center: Vector3) => Math.atan2(center.z, center.x)

/**
 * Cells of one group arrive in a row and slots are sorted by longitude, so each group
 * owns a band of longitudes. Borders sit halfway between neighbouring bands.
 */
export const computeDistricts = (
  order: string[],
  groupOf: (id: string) => { group: string; status: string } | undefined,
): District[] => {
  const centers = sphereLayout.centers
  const runs: (District & { first: number; last: number })[] = []
  order.forEach((id, slot) => {
    const center = centers[slot]
    const cell = groupOf(id)
    if (!center || !cell) return
    let run = runs[runs.length - 1]
    if (!run || run.group !== cell.group) {
      run = { group: cell.group, start: 0, end: 0, total: 0, active: 0, failing: 0, asleep: 0, first: slot, last: slot }
      runs.push(run)
    }
    run.last = slot
    run.total += 1
    if (cell.status === 'active') run.active += 1
    else if (cell.status === 'error' || cell.status === 'quarantine' || cell.status === 'offline') run.failing += 1
    else if (cell.status === 'asleep') run.asleep += 1
  })
  return runs.map(({ first, last, ...run }, i) => {
    const previous = runs[i - 1]
    const next = runs[i + 1]
    const start = previous ? (longitudeOf(centers[previous.last]) + longitudeOf(centers[first])) / 2 : -Math.PI
    const end = next ? (longitudeOf(centers[last]) + longitudeOf(centers[next.first])) / 2 : Math.PI
    return { ...run, start, end }
  })
}

/**
 * The hygiene pass (9): a band that sweeps the hive from pole to pole, the way hygienic bees
 * inspect the comb. `y` is the band's height on the unit sphere, `strength` 0 between passes.
 */
export const scanState = { y: 2, strength: 0 }
