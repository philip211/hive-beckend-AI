import type { HiveState, QuorumPlan } from '@hive/contracts'
import { describe, expect, it } from 'vitest'
import { queenLook } from './queenLook'

const calm: HiveState = {
  mode: 'summer',
  threat: 0,
  ladder: 0,
  queen: { state: 'alive', leader: 'queen-a', lastHeartbeatAt: 0 },
  plan: null,
  apps: [],
  breakers: [],
  swarm: null,
}

const plan = (checks: QuorumPlan['checks'], extra: Partial<QuorumPlan> = {}): QuorumPlan => ({
  id: 'p1',
  title: 'Раздвоить каталог',
  checks,
  status: 'voting',
  proposedAt: 0,
  ...extra,
})

describe('queenLook', () => {
  it('is calm by default: present, no plan, no orbiters', () => {
    expect(queenLook(calm)).toEqual({
      presence: 1,
      thinking: false,
      awaiting: false,
      threat: 0,
      cold: false,
      crystal: false,
      orbiters: [],
    })
  })

  it('thinks while machines vote and puts one orbiter on every check not yet passed', () => {
    const look = queenLook({
      ...calm,
      plan: plan([
        { key: 'policy', state: 'passed' },
        { key: 'dry-run', state: 'running' },
        { key: 'reviewer', state: 'pending' },
      ]),
    })
    expect(look.thinking).toBe(true)
    expect(look.awaiting).toBe(false)
    expect(look.orbiters).toEqual([
      { key: 'dry-run', busy: true },
      { key: 'reviewer', busy: false },
    ])
  })

  it('waits for a person instead of thinking once the human check runs', () => {
    const look = queenLook({
      ...calm,
      plan: plan([
        { key: 'canary', state: 'passed' },
        { key: 'human', state: 'running' },
      ]),
    })
    expect(look).toMatchObject({ thinking: false, awaiting: true, orbiters: [{ key: 'human', busy: true }] })
  })

  it('adds a rival that is still voting, and drops everything once the plan is decided', () => {
    const voting = plan([{ key: 'policy', state: 'running' }], { rival: { title: 'Ждать', state: 'voting' } })
    expect(queenLook({ ...calm, plan: voting }).orbiters.map((orbiter) => orbiter.key)).toEqual(['policy', 'rival'])
    const approved = { ...voting, status: 'approved' as const }
    expect(queenLook({ ...calm, plan: approved })).toMatchObject({ thinking: false, awaiting: false, orbiters: [] })
  })

  it('maps threat, winter, library mode and silence', () => {
    const look = queenLook({ ...calm, threat: 2, mode: 'winter', queen: { ...calm.queen, state: 'silent', mind: 'library' } })
    expect(look).toMatchObject({ threat: 2 / 3, cold: true, crystal: true, presence: 0.12 })
    expect(queenLook({ ...calm, queen: { ...calm.queen, state: 'electing' } }).presence).toBe(0.06)
  })
})
