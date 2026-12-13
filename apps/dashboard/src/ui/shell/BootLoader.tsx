import { useEffect, useState } from 'react'
import { useHiveStore } from '../../state/hiveStore'

/**
 * The console finding its hive. Seven cells draw themselves one by one around the queen, then fill with
 * light, and one line says what is actually happening, step by step: the real states of the connection,
 * not a percentage invented to look busy.
 *
 * Loader rules: nothing for the first 280 ms (a quick start never flashes a screen), at least 900 ms once
 * shown (so it does not blink away), a reason after 6 s, and it leaves by opening outward into the console.
 */

const SHOW_AFTER_MS = 280
const MIN_SHOWN_MS = 900
const SLOW_AFTER_MS = 6000

/** The cells of the mark: the centre, then the ring, clockwise from the top. */
const CELLS = [
  [0, 0],
  [0, -1],
  [0.866, -0.5],
  [0.866, 0.5],
  [0, 1],
  [-0.866, 0.5],
  [-0.866, -0.5],
] as const

/** A flat-topped hexagon: its edges face the neighbours of CELLS, which sit at 30° + 60°·k. */
const hexPath = (cx: number, cy: number, r: number) =>
  Array.from({ length: 6 }, (_, index) => {
    const angle = (Math.PI / 3) * index
    return `${index ? 'L' : 'M'}${(cx + r * Math.cos(angle)).toFixed(2)} ${(cy + r * Math.sin(angle)).toFixed(2)}`
  }).join(' ') + 'Z'

type Phase = 'hidden' | 'shown' | 'leaving' | 'gone'

export const BootLoader = () => {
  const connection = useHiveStore((state) => state.connection)
  const cells = useHiveStore((state) => state.order.length)
  const ready = (connection === 'live' || connection === 'mock') && cells > 0
  const [phase, setPhase] = useState<Phase>('hidden')
  const [shownAt, setShownAt] = useState(0)
  const [slow, setSlow] = useState(false)
  const [settled, setSettled] = useState(false)

  // A live hive with no cells yet is still ready after a moment: the empty state says the rest.
  useEffect(() => {
    if (connection !== 'live' && connection !== 'mock') return
    const timer = window.setTimeout(() => setSettled(true), 1500)
    return () => window.clearTimeout(timer)
  }, [connection])

  const done = ready || settled

  useEffect(() => {
    if (phase !== 'hidden' || done) return
    const show = window.setTimeout(() => {
      setShownAt(performance.now())
      setPhase('shown')
    }, SHOW_AFTER_MS)
    return () => window.clearTimeout(show)
  }, [phase, done])

  useEffect(() => {
    if (phase === 'hidden' && done) setPhase('gone')
    if (phase !== 'shown') return
    const late = window.setTimeout(() => setSlow(true), SLOW_AFTER_MS)
    if (!done) return () => window.clearTimeout(late)
    const leave = window.setTimeout(() => setPhase('leaving'), Math.max(0, MIN_SHOWN_MS - (performance.now() - shownAt)))
    return () => {
      window.clearTimeout(late)
      window.clearTimeout(leave)
    }
  }, [phase, done, shownAt])

  useEffect(() => {
    if (phase !== 'leaving') return
    const timer = window.setTimeout(() => setPhase('gone'), 700)
    return () => window.clearTimeout(timer)
  }, [phase])

  if (phase === 'hidden' || phase === 'gone') return null

  const line =
    connection === 'incompatible'
      ? 'Поток другой версии: обновите консоль'
      : connection === 'reconnecting'
        ? 'Улей не отвечает, пробуем ещё раз'
        : connection === 'connecting'
          ? 'Ищем улей'
          : cells > 0
            ? `Соты на месте: ${cells}`
            : 'Связь есть, получаем соты'

  return (
    <div className="boot" data-phase={phase} role="status" aria-live="polite" aria-label={line}>
      <div className="boot__card">
        <svg className="boot__mark" viewBox="-60 -60 120 120" width="132" height="132" aria-hidden="true">
          <defs>
            <radialGradient id="boot-core" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#ffe2a8" />
              <stop offset="55%" stopColor="#ffb547" />
              <stop offset="100%" stopColor="#ffb547" stopOpacity="0" />
            </radialGradient>
          </defs>
          {CELLS.map(([x, y], index) => (
            <path
              key={index}
              className="boot__cell"
              d={hexPath(x * 30, y * 30, 16)}
              pathLength={100}
              style={{ animationDelay: `${index * 110}ms, ${700 + index * 90}ms` }}
            />
          ))}
          <circle className="boot__core" r="9" fill="url(#boot-core)" />
          <circle className="boot__orbit" r="52" pathLength={100} />
        </svg>
        <p className="boot__word">улей</p>
        <p className="boot__line" key={line}>
          {line}
        </p>
        <span className="boot__bar" aria-hidden="true" />
        {slow && connection !== 'live' && connection !== 'mock' && (
          <p className="boot__hint">Долго нет ответа. Проверьте, что поток улья запущен: npm run console -- --live</p>
        )}
      </div>
    </div>
  )
}
