/**
 * Who leads (10). Several queens may run; one leads, the rest are reserves. The lease is one message
 * on a subject that keeps only its latest message and forgets it after 15 s. Writing it requires
 * naming the sequence of the message it replaces:
 * - the leader renews every 5 s, naming its own last sequence;
 * - a reserve may write only into an empty subject (sequence 0), which happens once the leader has
 *   been silent for 15 s;
 * - so two queens never both lead, and the sequence of the winning write is the term: terms only grow.
 */

export type Lease = { id: string; term?: number }

/** The bus as the election needs it; the NATS version is in main.ts, a fake one in the tests. */
export type LeaseBus = {
  /** Writes the lease if the subject's last sequence is `expected`; the new sequence, or null if it was not. */
  claim: (lease: Lease, expected: number) => Promise<number | null>
  /** The lease as it stands, or null when the subject is empty. */
  current: () => Promise<{ seq: number; lease: Lease } | null>
}

export type Standing = { role: 'leader' | 'reserve'; leader: string | null; term: number | null }

export const createElection = ({ bus, id }: { bus: LeaseBus; id: string }) => {
  let held: { seq: number; term: number } | null = null

  return {
    /** One round, every 5 s: renew if leading, take over if the lease is empty, else follow. */
    step: async (): Promise<Standing> => {
      if (held) {
        const seq = await bus.claim({ id, term: held.term }, held.seq)
        if (seq !== null) {
          held = { seq, term: held.term }
          return { role: 'leader', leader: id, term: held.term }
        }
        // Someone else holds it now: we were too slow to renew.
        held = null
      }
      const current = await bus.current()
      if (!current) {
        const seq = await bus.claim({ id }, 0)
        if (seq !== null) {
          held = { seq, term: seq }
          return { role: 'leader', leader: id, term: seq }
        }
        const winner = await bus.current()
        return { role: 'reserve', leader: winner?.lease.id ?? null, term: winner ? (winner.lease.term ?? winner.seq) : null }
      }
      return { role: 'reserve', leader: current.lease.id, term: current.lease.term ?? current.seq }
    },
    /** Steps down at shutdown: the lease simply expires, and a reserve takes over within 15 s. */
    resign: () => {
      held = null
    },
  }
}
