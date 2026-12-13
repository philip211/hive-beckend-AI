import { describe, expect, it } from 'vitest'
import { createElection, type Lease, type LeaseBus } from './election.ts'

/** The subject as JetStream keeps it: the latest message, its sequence, and expiry after 15 s. */
const fakeBus = () => {
  let seq = 0
  let message: { seq: number; lease: Lease } | null = null
  const bus: LeaseBus = {
    claim: async (lease, expected) => {
      if ((message?.seq ?? 0) !== expected) return null
      seq += 1
      message = { seq, lease }
      return seq
    },
    current: async () => message,
  }
  return { bus, expire: () => (message = null) }
}

describe('the election', () => {
  it('lets one queen lead and keeps the others in reserve', async () => {
    const { bus } = fakeBus()
    const first = createElection({ bus, id: 'q1' })
    const second = createElection({ bus, id: 'q2' })
    expect(await first.step()).toEqual({ role: 'leader', leader: 'q1', term: 1 })
    expect(await second.step()).toEqual({ role: 'reserve', leader: 'q1', term: 1 })
    // renewing keeps the term
    expect(await first.step()).toEqual({ role: 'leader', leader: 'q1', term: 1 })
    expect(await second.step()).toEqual({ role: 'reserve', leader: 'q1', term: 1 })
  })

  it('hands over once the leader falls silent, with a higher term', async () => {
    const { bus, expire } = fakeBus()
    const first = createElection({ bus, id: 'q1' })
    const second = createElection({ bus, id: 'q2' })
    await first.step()
    await first.step()
    expire()
    const takeover = await second.step()
    expect(takeover).toMatchObject({ role: 'leader', leader: 'q2' })
    expect(takeover.term).toBeGreaterThan(1)
    // the old leader comes back and finds it has lost: it must not speak again
    expect(await first.step()).toEqual({ role: 'reserve', leader: 'q2', term: takeover.term })
  })

  it('never lets two queens take an empty lease at once', async () => {
    const { bus } = fakeBus()
    const queens = ['q1', 'q2', 'q3'].map((id) => createElection({ bus, id }))
    const standings = await Promise.all(queens.map((queen) => queen.step()))
    expect(standings.filter((standing) => standing.role === 'leader')).toHaveLength(1)
  })
})
