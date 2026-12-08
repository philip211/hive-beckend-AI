import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import { currentLayers, type Layers, type Screen } from '../state/screens'
import type { HiveCell } from '@hive/contracts'
import { BroodMark } from './BroodMark'
import { EventList } from './EventList'
import { formatInteger, formatPercent } from './format'
import { AttentionPanel } from './AttentionPanel'
import { DecodeText } from './DecodeText'
import { HiveNow } from './HiveNow'
import { useAnimatedNumber, useSampled } from './hooks'
import { Inspector } from './inspector/Inspector'
import { CONNECTION_LABEL, STATUS_LABEL } from './labels'
import { JournalPanel, JournalSummary } from './JournalScreen'
import { Legend } from './Legend'
import { MechanismDetail, MechanismList } from './MechanismsScreen'
import { ScenarioTimeline } from './ScenarioTimeline'
import { ScreenNav } from './ScreenNav'
import { Sparkline } from './Sparkline'

const HexMark = () => (
  <svg className="brand__mark" viewBox="0 0 32 32" aria-hidden="true">
    <path d="M16 2.5 27.7 9.25v13.5L16 29.5 4.3 22.75V9.25Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <path d="M16 10.2 21 13.1v5.8L16 21.8 11 18.9v-5.8Z" fill="currentColor" />
  </svg>
)

const Brand = () => {
  const connection = useHiveStore((state) => state.connection)
  return (
    <header className="brand">
      <HexMark />
      <span className="brand__name">
        <DecodeText text="Улей" />
      </span>
      <span className={`signal signal--${connection}`}>
        <i aria-hidden="true" />
        {CONNECTION_LABEL[connection]}
      </span>
    </header>
  )
}

const totals = (cells: HiveCell[]) => {
  let active = 0
  let rps = 0
  for (const cell of cells) {
    if (cell.status === 'active') active += 1
    rps += cell.rps ?? 0
  }
  return { active, rps, total: cells.length }
}

const Vitals = () => {
  const cells = useHiveStore((state) => state.cells)
  const summary = useMemo(() => totals(Object.values(cells)), [cells])
  const rpsHistory = useSampled(() => totals(Object.values(useHiveStore.getState().cells)).rps)
  const active = useAnimatedNumber(summary.active)
  const rps = useAnimatedNumber(summary.rps)

  return (
    <section className="vitals" aria-label="Работа улья">
      <p className="vitals__headline">
        <span className="numeral numeral--xl">{formatInteger(active)}</span>
        <span className="vitals__of">из {formatInteger(summary.total)} сот работают</span>
      </p>
      <div className="vitals__row">
        <div>
          <span className="numeral numeral--md">{formatInteger(rps)}</span>
          <span className="caption">запросов в секунду</span>
        </div>
        <Sparkline values={rpsHistory} width={120} height={34} label="Запросы в секунду за последние полторы минуты" />
      </div>
    </section>
  )
}

type GroupStats = { name: string; total: number; active: number; error: number; asleep: number; brood: boolean; tier: HiveCell['tier'] }

const Groups = () => {
  const cells = useHiveStore((state) => state.cells)
  const { focused, pinned, previewGroupOn, togglePinnedGroup } = useHiveStore(
    useShallow((state) => ({
      focused: state.previewGroup ?? state.pinnedGroup,
      pinned: state.pinnedGroup,
      previewGroupOn: state.previewGroupOn,
      togglePinnedGroup: state.togglePinnedGroup,
    })),
  )

  const groups = useMemo(() => {
    const byName = new Map<string, GroupStats>()
    for (const cell of Object.values(cells)) {
      const stats = byName.get(cell.group) ?? {
        name: cell.group,
        total: 0,
        active: 0,
        error: 0,
        asleep: 0,
        brood: cell.brood,
        tier: cell.tier,
      }
      stats.total += 1
      if (cell.status === 'active') stats.active += 1
      if (cell.status === 'error' || cell.status === 'quarantine') stats.error += 1
      if (cell.status === 'asleep') stats.asleep += 1
      byName.set(cell.group, stats)
    }
    // Core first, then mantle: the order the hive gives up in winter.
    return [...byName.values()].sort((a, b) => (a.tier === b.tier ? a.name.localeCompare(b.name) : a.tier === 'core' ? -1 : 1))
  }, [cells])

  if (!groups.length) return null

  return (
    <section className="groups" aria-labelledby="groups-title">
      <h2 id="groups-title" className="section-title">
        Группы
        <span className="section-title__hint">нажмите, чтобы разобрать</span>
      </h2>
      <ul onMouseLeave={() => previewGroupOn(null)}>
        {groups.map((group, i) => {
          const asleep = group.asleep > 0 && group.asleep >= group.total - group.error
          const firstMantle = group.tier === 'mantle' && groups[i - 1]?.tier === 'core'
          return (
            <li key={group.name} className={firstMantle ? 'groups__divider' : undefined}>
              {firstMantle && <span className="groups__tier">Мантия засыпает первой</span>}
              <button
                type="button"
                className="group"
                data-dimmed={!!focused && focused !== group.name}
                data-asleep={asleep}
                aria-pressed={pinned === group.name}
                onMouseEnter={() => previewGroupOn(group.name)}
                onFocus={() => previewGroupOn(group.name)}
                onBlur={() => previewGroupOn(null)}
                onClick={() => togglePinnedGroup(group.name)}
              >
                <span className="group__name">
                  {group.name}
                  {group.brood && <BroodMark />}
                </span>
                <span className="group__bar" aria-hidden="true">
                  <span className="group__active" style={{ width: `${(group.active / group.total) * 100}%` }} />
                  <span className="group__error" style={{ width: `${(group.error / group.total) * 100}%` }} />
                </span>
                <span className="group__count">
                  {asleep ? (
                    'спит'
                  ) : (
                    <>
                      {group.active}
                      <span>/{group.total}</span>
                    </>
                  )}
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

const EventFeed = () => {
  const events = useHiveStore((state) => state.events).slice(0, 6)
  return (
    <section className="feed" aria-labelledby="feed-title">
      {/* Stigmergy (11): cells coordinate through traces left in a shared journal, not through orders. */}
      <h2 id="feed-title" className="section-title">
        Журнал улья
        <span className="section-title__hint">следы вместо приказов</span>
      </h2>
      {events.length === 0 ? (
        <p className="feed__empty">Пока всё спокойно: ни одна сота не падала и не отключалась.</p>
      ) : (
        <EventList events={events} live />
      )}
    </section>
  )
}

/** A small label that follows the pointer over the sphere. */
const HoverCard = () => {
  const { cell, isSelected } = useHiveStore(
    useShallow((state) => ({
      cell: state.hoveredId ? state.cells[state.hoveredId] : undefined,
      isSelected: state.hoveredId !== null && state.hoveredId === state.selectedId,
    })),
  )
  const card = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const move = (event: PointerEvent) => {
      if (card.current) card.current.style.transform = `translate(${event.clientX + 18}px, ${event.clientY + 18}px)`
    }
    window.addEventListener('pointermove', move)
    return () => window.removeEventListener('pointermove', move)
  }, [])

  const visible = !!cell && !isSelected
  const working = cell?.status === 'active' || cell?.status === 'idle'
  return (
    <div ref={card} className="hover-card" data-visible={visible} aria-hidden="true">
      {cell && (
        <>
          <span className={`status-dot status-dot--${cell.trembling ? 'tremble' : cell.status}`} />
          <b>{cell.name}</b>
          <span>{cell.trembling ? 'тремор' : working ? formatPercent(cell.load) : STATUS_LABEL[cell.status].toLowerCase()}</span>
        </>
      )}
    </div>
  )
}

/** The interaction hint shows first; once the person has touched the hive, the legend takes its place. */
const HintAndLegend = ({ layers }: { layers: Layers }) => {
  const [hinting, setHinting] = useState(true)
  useEffect(() => {
    const done = () => setHinting(false)
    const timer = window.setTimeout(done, 8000)
    window.addEventListener('pointerdown', done, { once: true })
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointerdown', done)
    }
  }, [])
  return (
    <div className="footer-note">
      <p className="hint" data-visible={hinting}>
        Тяните, чтобы вращать улей, колесом приближайте. Нажмите на соту, чтобы открыть её.
      </p>
      <Legend visible={!hinting} layers={layers} />
    </div>
  )
}

/** hive.alarm (8) shakes the instruments too: true for a moment after each alarm. */
const useAlarmFlash = (enabled: boolean) => {
  const alarm = useHiveStore((state) => state.pulses.alarm)
  const [flashing, setFlashing] = useState(false)
  useEffect(() => {
    if (!Number.isFinite(alarm) || !enabled) return
    setFlashing(true)
    const timer = window.setTimeout(() => setFlashing(false), 900)
    return () => window.clearTimeout(timer)
    // Only a new alarm starts a flash; turning the layer on later does not replay an old one.
  }, [alarm])
  return flashing
}

/** The layers of the current screen, for the legend and the instruments. */
const useLayers = () => useHiveStore(useShallow(currentLayers))

/** True while the instruments switch on for the first time; afterwards screens change quickly. */
const useBooting = () => {
  const [booting, setBooting] = useState(true)
  useEffect(() => {
    const timer = window.setTimeout(() => setBooting(false), 2600)
    return () => window.clearTimeout(timer)
  }, [])
  return booting
}

/** While nothing is open, the groups screen says how to open something. */
const GroupsHint = () => (
  <section className="groups-hint">
    <h2 className="section-title">Разбор</h2>
    <p>
      Выберите группу в списке слева или подпись под ульем, чтобы увидеть её соты, пороги и следы. Нажмите на соту на сфере,
      чтобы разобрать её отдельно.
    </p>
  </section>
)

const LEFT: Record<Screen, () => ReactElement> = {
  overview: () => (
    <>
      <Vitals />
      <HiveNow />
    </>
  ),
  groups: () => (
    <>
      <Vitals />
      <Groups />
    </>
  ),
  mechanisms: () => <MechanismList />,
  journal: () => (
    <>
      <Vitals />
      <JournalSummary />
    </>
  ),
}

const RIGHT: Record<Screen, () => ReactElement> = {
  overview: () => (
    <>
      <AttentionPanel />
      <div className="hud__side">
        <EventFeed />
      </div>
    </>
  ),
  groups: () => <GroupsHint />,
  mechanisms: () => <MechanismDetail />,
  journal: () => <JournalPanel />,
}

export const Hud = () => {
  const screen = useHiveStore((state) => state.screen)
  const inspecting = useHiveStore((state) => state.selectedId !== null || state.pinnedGroup !== null)
  const layers = useLayers()
  const alarm = useAlarmFlash(layers.glitch > 0.5)
  const booting = useBooting()
  const Left = LEFT[screen]
  const Right = RIGHT[screen]

  return (
    <div className="hud" data-alarm={alarm} data-screen={screen} data-inspecting={inspecting} data-booting={booting}>
      <div className="hud__column">
        <Brand />
        <div className="screen-pane" key={screen}>
          <Left />
        </div>
      </div>
      <div className="hud__right screen-pane" key={screen} aria-hidden={screen === 'groups' && inspecting}>
        <Right />
      </div>
      {screen === 'groups' && <Inspector />}
      <ScreenNav />
      {screen === 'mechanisms' && <ScenarioTimeline />}
      <HoverCard />
      <HintAndLegend layers={layers} />
    </div>
  )
}
