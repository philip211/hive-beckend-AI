import { useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import type { ScenarioChapter } from '@hive/contracts'

const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

const chapterAt = (chapters: ScenarioChapter[], second: number) =>
  chapters.reduce<ScenarioChapter | null>((current, chapter) => (chapter.at <= second ? chapter : current), null)

/**
 * The demo scenario as a timeline: one mark per chapter, labelled with its mechanism numbers,
 * and a playhead. Clicking a mark calms the hive and plays that chapter now, for every dashboard
 * on the same stream. Shown only while the stream reports a scenario, so never for a real hive.
 */
export const ScenarioTimeline = () => {
  const { scenario, control } = useHiveStore(useShallow((state) => ({ scenario: state.scenario, control: state.control })))
  const root = useRef<HTMLElement>(null)
  const [current, setCurrent] = useState<ScenarioChapter | null>(null)
  const [hovered, setHovered] = useState<ScenarioChapter | null>(null)
  const time = useRef<HTMLSpanElement>(null)

  // The stream reports the position once a second; the playhead runs smoothly in between.
  useEffect(() => {
    if (!scenario) return
    let frame = 0
    const step = () => {
      const second = (scenario.second + (performance.now() - scenario.receivedAt) / 1000) % scenario.cycleSeconds
      root.current?.style.setProperty('--progress', String(second / scenario.cycleSeconds))
      if (time.current) time.current.textContent = `${clock(second)} из ${clock(scenario.cycleSeconds)}`
      const chapter = chapterAt(scenario.chapters, second)
      setCurrent((previous) => (previous?.at === chapter?.at ? previous : chapter))
      frame = requestAnimationFrame(step)
    }
    frame = requestAnimationFrame(step)
    return () => cancelAnimationFrame(frame)
  }, [scenario])

  if (!scenario) return null
  const canJump = scenario.controllable && !!control
  const offered = canJump && hovered && hovered.at !== current?.at ? hovered : null
  const caption = offered ? `Сыграть сейчас: ${offered.title}` : (current?.title ?? 'Обычный день улья')

  return (
    <nav ref={root} className="timeline" aria-label="Сценарий демо">
      <div className="timeline__track">
        <span className="timeline__played" aria-hidden="true" />
        {scenario.chapters.map((chapter) => (
          <button
            key={chapter.at}
            type="button"
            className="timeline__chapter"
            style={{ left: `${(chapter.at / scenario.cycleSeconds) * 100}%` }}
            data-current={current?.at === chapter.at}
            disabled={!canJump}
            aria-label={canJump ? `Сыграть сейчас: ${chapter.title}` : chapter.title}
            onPointerEnter={() => setHovered(chapter)}
            onPointerLeave={() => setHovered(null)}
            onFocus={() => setHovered(chapter)}
            onBlur={() => setHovered(null)}
            onClick={() => control?.({ type: 'jump', at: chapter.at })}
          >
            <span>{chapter.mechanisms.join(', ')}</span>
          </button>
        ))}
        <span className="timeline__head" aria-hidden="true" />
      </div>
      <p className="timeline__caption">
        <span className="timeline__title">{caption}</span>
        <span ref={time} className="timeline__time" />
      </p>
    </nav>
  )
}
