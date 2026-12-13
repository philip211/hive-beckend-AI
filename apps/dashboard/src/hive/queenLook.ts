import type { HiveState } from '@hive/contracts'

/** One orbiting mote: a plan check still in work, or a rival plan still voting. */
export type Orbiter = { key: string; busy: boolean }

/**
 * What the queen core should look like for a hive state. Pure, so the scene only eases towards it.
 * Calm is the default: brightness and motion come only from something happening.
 */
export type QueenLook = {
  /** 0 to 1: alive 1, silent a faint ember, electing almost dark. */
  presence: number
  /** A plan is being voted on: the plasma swirls faster and brighter. */
  thinking: boolean
  /** A plan waits for a person: a slow ring pulses around the core and the interface says so. */
  awaiting: boolean
  /** 0 to 1, from the threat level: shifts the core from amber towards red. */
  threat: number
  /** Winter: dim, cool, slower breathing. */
  cold: boolean
  /** The model is off and she plans from the library: no plasma, only the crystal. */
  crystal: boolean
  orbiters: Orbiter[]
}

const PRESENCE = { alive: 1, silent: 0.12, electing: 0.06 } as const

export const queenLook = (hive: HiveState): QueenLook => {
  const plan = hive.plan
  const voting = plan?.status === 'voting'
  const awaiting = voting && plan.checks.some((check) => check.key === 'human' && check.state === 'running')
  const orbiters: Orbiter[] = voting
    ? plan.checks.filter((check) => check.state !== 'passed').map((check) => ({ key: check.key, busy: check.state === 'running' }))
    : []
  if (voting && plan.rival?.state === 'voting') orbiters.push({ key: 'rival', busy: false })

  return {
    presence: PRESENCE[hive.queen.state],
    thinking: voting && !awaiting,
    awaiting,
    threat: hive.threat / 3,
    cold: hive.mode === 'winter',
    crystal: hive.queen.mind === 'library',
    orbiters,
  }
}
