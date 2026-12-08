import { useEffect, useState } from 'react'
import { useReducedMotion } from './useReducedMotion'

const GLYPHS = '01<>/\#+=*:%ЖЯЩФЭ'
const MS_PER_CHAR = 28
const MAX_DURATION = 750

const scramble = (rest: string) =>
  [...rest].map((char) => (char === ' ' ? ' ' : GLYPHS[Math.floor(Math.random() * GLYPHS.length)])).join('')

/**
 * New information arrives like a decoded transmission: characters settle left to right.
 * Plays once per new text; screen readers get the real text straight away.
 */
export const DecodeText = ({ text }: { text: string }) => {
  const reducedMotion = useReducedMotion()
  const [shown, setShown] = useState(text)

  useEffect(() => {
    if (reducedMotion) {
      setShown(text)
      return
    }
    const duration = Math.min(MAX_DURATION, text.length * MS_PER_CHAR + 200)
    const start = performance.now()
    let frame = 0
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration)
      const settled = Math.floor(t * text.length)
      setShown(text.slice(0, settled) + scramble(text.slice(settled)))
      if (t < 1) frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [text, reducedMotion])

  return (
    <>
      <span aria-hidden="true">{shown}</span>
      <span className="visually-hidden">{text}</span>
    </>
  )
}
