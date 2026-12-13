import { useSyncExternalStore } from 'react'
import type { HiveCell } from '@hive/contracts'
import { useHiveStore } from './hiveStore'

/**
 * The pace at which panels show the hive. Data may arrive five times a second; a figure that changes that
 * often cannot be read. So the panels read one snapshot of the cells, taken three times a second, all of
 * them the same snapshot: the headline and the group list below it still add up at every moment, because
 * they never look at different moments.
 *
 * The sphere does not use this: it reads the store every frame and stays as live as the data.
 */
export const DISPLAY_MS = 333

/**
 * A clock that hands out snapshots of `read()`: a new one at most every `ms`, and only when it changed.
 * Runs while someone listens; the first listener gets a fresh snapshot at once.
 */
export const createDisplayClock = <T>(read: () => T, ms: number) => {
  let snapshot: { value: T } | null = null
  let timer: ReturnType<typeof setInterval> | undefined
  const listeners = new Set<() => void>()

  const subscribe = (listener: () => void) => {
    if (!listeners.size) {
      snapshot = { value: read() }
      timer = setInterval(() => {
        const value = read()
        if (snapshot && Object.is(value, snapshot.value)) return
        snapshot = { value }
        listeners.forEach((notify) => notify())
      }, ms)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size) return
      clearInterval(timer)
      timer = undefined
      snapshot = null
    }
  }

  return { subscribe, current: () => (snapshot ? snapshot.value : read()) }
}

const cellsClock = createDisplayClock(() => useHiveStore.getState().cells, DISPLAY_MS)

/** The cells as the panels show them: the last snapshot of the display clock. */
export const useDisplayedCells = (): Record<string, HiveCell> => useSyncExternalStore(cellsClock.subscribe, cellsClock.current)
