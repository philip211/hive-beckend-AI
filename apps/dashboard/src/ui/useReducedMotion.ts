import { useSyncExternalStore } from 'react'

const query = '(prefers-reduced-motion: reduce)'

const subscribe = (onChange: () => void) => {
  const media = window.matchMedia(query)
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

export const prefersReducedMotion = () => window.matchMedia(query).matches

/** True when the person asked the system for less motion. */
export const useReducedMotion = () => useSyncExternalStore(subscribe, prefersReducedMotion, () => false)
