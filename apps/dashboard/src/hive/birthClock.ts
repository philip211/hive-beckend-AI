/**
 * Replays the hive's birth on the sphere: every cell grows out of the core again, latitude by latitude,
 * over as many seconds as the launch takes. The birth screen restarts it; the sphere reads it each frame.
 */
export const birthClock = { nonce: 0, seconds: 0 }

export const replayBirth = (seconds: number) => {
  birthClock.seconds = Math.max(2, seconds)
  birthClock.nonce += 1
}
