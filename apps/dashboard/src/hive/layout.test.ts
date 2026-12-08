import { beforeAll, describe, expect, it } from 'vitest'
import { buildGoldbergCells } from './goldberg'
import { computeDistricts, sphereLayout } from './layout'

const GROUPS = ['gateway', 'auth', 'payments', 'users']

describe('computeDistricts', () => {
  beforeAll(() => {
    sphereLayout.centers = buildGoldbergCells(9).map((cell) => cell.center)
  })

  const order = Array.from({ length: 812 }, (_, i) => `cell-${i}`)
  const groupOf = (id: string) => {
    const index = Number(id.split('-')[1])
    return { group: GROUPS[Math.floor(index / 203)], status: index % 10 === 0 ? 'active' : index % 97 === 0 ? 'error' : 'idle' }
  }

  it('gives each run of cells one district, covering the full circle in order', () => {
    const districts = computeDistricts(order, groupOf)
    expect(districts.map((district) => district.group)).toEqual(GROUPS)
    expect(districts[0].start).toBe(-Math.PI)
    expect(districts.at(-1)?.end).toBe(Math.PI)
    districts.slice(1).forEach((district, i) => expect(district.start).toBeCloseTo(districts[i].end))
    districts.forEach((district) => expect(district.end).toBeGreaterThan(district.start))
  })

  it('counts working and failing cells per district', () => {
    const [first] = computeDistricts(order, groupOf)
    expect(first.total).toBe(203)
    expect(first.active).toBe(21)
    expect(first.failing).toBe(2)
  })
})
