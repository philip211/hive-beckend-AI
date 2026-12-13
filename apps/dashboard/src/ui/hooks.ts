import { useEffect, useRef, useState } from 'react'
import { useReducedMotion } from './useReducedMotion'

/**
 * A number that rolls to its new value instead of jumping, so live figures stay readable. 300 ms: done well
 * before the next display tick (DISPLAY_MS), so the figure rests between changes instead of always moving.
 */
export const useAnimatedNumber = (value: number, duration = 300) => {
  const reducedMotion = useReducedMotion()
  const [display, setDisplay] = useState(value)
  const from = useRef(value)
  const shown = useRef(value)

  useEffect(() => {
    if (reducedMotion) {
      shown.current = value
      setDisplay(value)
      return
    }
    from.current = shown.current
    const start = performance.now()
    let frame = 0
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration)
      const eased = 1 - Math.pow(1 - t, 3)
      shown.current = from.current + (value - from.current) * eased
      setDisplay(shown.current)
      if (t < 1) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [value, duration, reducedMotion])

  return display
}

/**
 * Keeps a closing thing on screen for its exit animation: `mounted` stays true for `exitMs` after `open`
 * turns false, with `leaving` set, so the CSS can play it out instead of the element vanishing mid-frame.
 */
export const usePresence = (open: boolean, exitMs = 170) => {
  const reducedMotion = useReducedMotion()
  const [mounted, setMounted] = useState(open)
  useEffect(() => {
    if (open) {
      setMounted(true)
      return
    }
    if (reducedMotion) {
      setMounted(false)
      return
    }
    const timer = window.setTimeout(() => setMounted(false), exitMs)
    return () => window.clearTimeout(timer)
  }, [open, exitMs, reducedMotion])
  return { mounted: open || mounted, leaving: !open && mounted }
}

/** Current time, refreshed every `intervalMs`, for "12 s ago" labels. */
export const useNow = (intervalMs = 1000) => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [intervalMs])
  return now
}

/** Samples `read()` every `intervalMs` and keeps the last `length` values. */
export const useSampled = (read: () => number, length = 90, intervalMs = 1000) => {
  const [samples, setSamples] = useState<number[]>([])
  const reader = useRef(read)
  reader.current = read

  useEffect(() => {
    const sample = () => setSamples((previous) => [...previous, reader.current()].slice(-length))
    sample()
    const timer = window.setInterval(sample, intervalMs)
    return () => window.clearInterval(timer)
  }, [length, intervalMs])

  return samples
}
