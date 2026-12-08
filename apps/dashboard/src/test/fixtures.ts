import type { HiveCell, HiveState } from '@hive/contracts'

/** A cell with harmless defaults; tests override only what they look at. */
export const makeCell = (id: string, overrides: Partial<HiveCell> = {}): HiveCell => ({
  id,
  name: id,
  group: 'auth',
  status: 'idle',
  load: 0.1,
  tier: 'mantle',
  brood: false,
  updatedAt: 0,
  ...overrides,
})

/** A calm summer hive: queen alive, no plan, breakers closed. */
export const makeHive = (overrides: Partial<HiveState> = {}): HiveState => ({
  mode: 'summer',
  threat: 0,
  ladder: 0,
  queen: { state: 'alive', leader: 'queen-a', lastHeartbeatAt: 0 },
  plan: null,
  apps: [],
  breakers: [],
  swarm: null,
  ...overrides,
})
