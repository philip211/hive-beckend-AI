import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { HiveState } from '@hive/contracts'
import { queenLook } from '../hive/queenLook'
import { useHiveStore } from '../state/hiveStore'
import { currentLayers, type Layers } from '../state/screens'
import { BroodMark } from './BroodMark'
import { formatInteger, formatPercent } from './format'
import { AttentionPanel } from './AttentionPanel'
import { ChangesPanel } from './ChangesPanel'
import { HiveNow } from './HiveNow'
import { useAnimatedNumber, useSampled } from './hooks'
import { Inspector } from './inspector/Inspector'
import { STATUS_LABEL } from './labels'
import { JournalPanel, JournalSummary } from './JournalScreen'
import { Legend } from './Legend'
import { MechanismDetail, MechanismList } from './MechanismsScreen'
import { ScenarioTimeline } from './ScenarioTimeline'
import { ServiceStrip } from './ServiceStrip'
import { Sparkline } from './Sparkline'
import { useDisplayedCells } from '../state/displayClock'
import { SkeletonLines } from './Skeleton'
import { countCells, countGroups, restOfHive } from './totals'

const Vitals = () => {
  const cells = useDisplayedCells()
  const counts = useMemo(() => countCells(Object.values(cells)), [cells])
  const rpsHistory = useSampled(() => countCells(Object.values(useHiveStore.getState().cells)).rps)
  const rps = useAnimatedNumber(counts.rps)

  if (!counts.total) {
    return (
      <section className="vitals" aria-label="Работа улья">
        <SkeletonLines className="skeleton--vitals" widths={['96px', '62%', '40%']} label="Улей загружается" />
      </section>
    )
  }

  return (
    <section className="vitals" aria-label="Работа улья">
      {/* Exact, not animated: it must match the group list below at every moment. */}
      <p className="vitals__headline">
        <span className="numeral numeral--xl">{formatInteger(counts.active)}</span>
        <span className="vitals__of">
          из {formatInteger(counts.total)} сот работают
          <span className="vitals__rest">{restOfHive(counts)}</span>
        </span>
      </p>
      <div className="vitals__row">
        {counts.rpsReported ? (
          <>
            <div>
              <span className="numeral numeral--md">{formatInteger(rps)}</span>
              <span className="caption">запросов в секунду</span>
            </div>
            <Sparkline values={rpsHistory} width={120} height={34} label="Запросы в секунду за последние полторы минуты" />
          </>
        ) : (
          // Zero would be a claim; no cell measuring its request rate is a gap, and it is shown as one.
          <div>
            <span className="numeral numeral--md">—</span>
            <span className="caption">запросов в секунду: соты пока их не считают</span>
          </div>
        )}
      </div>
    </section>
  )
}

const Groups = () => {
  const cells = useDisplayedCells()
  const { focused, pinned, previewGroupOn, togglePinnedGroup } = useHiveStore(
    useShallow((state) => ({
      focused: state.previewGroup ?? state.pinnedGroup,
      pinned: state.pinnedGroup,
      previewGroupOn: state.previewGroupOn,
      togglePinnedGroup: state.togglePinnedGroup,
    })),
  )

  const groups = useMemo(() => countGroups(Object.values(cells)), [cells])

  if (!groups.length) return null

  return (
    <section className="groups" aria-labelledby="groups-title">
      <h2 id="groups-title" className="section-title">
        Группы
        <span className="section-title__hint">нажмите, чтобы разобрать</span>
      </h2>
      <ul onMouseLeave={() => previewGroupOn(null)}>
        {groups.map((group, i) => {
          const asleep = group.asleep > 0 && group.asleep >= group.total - group.failing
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
                  <span className="group__error" style={{ width: `${(group.failing / group.total) * 100}%` }} />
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

/** What the queen is doing, in the words of the hover tip over her core. */
const queenDoing = (hive: HiveState) => {
  if (hive.queen.state === 'electing') return 'выборы'
  if (hive.queen.state === 'silent') return 'молчит'
  const look = queenLook(hive)
  if (look.awaiting) return 'ждёт подтверждения'
  if (look.crystal) return 'планы из библиотеки'
  if (look.thinking) return 'думает над планом'
  return 'спокойна'
}

/** A small label that follows the pointer over the sphere: a cell, or the queen at its centre. */
const HoverCard = () => {
  const { cell, isSelected, queen } = useHiveStore(
    useShallow((state) => ({
      cell: state.hoveredId ? state.cells[state.hoveredId] : undefined,
      isSelected: state.hoveredId !== null && state.hoveredId === state.selectedId,
      queen: state.coreHovered ? queenDoing(state.hive) : null,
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

  const visible = (!!cell && !isSelected) || !!queen
  const working = cell?.status === 'active' || cell?.status === 'idle'
  return (
    <div ref={card} className="hover-card" data-visible={visible} aria-hidden="true">
      {queen ? (
        <>
          <span className="status-dot status-dot--queen" />
          <b>Матка</b>
          <span>{queen}</span>
        </>
      ) : cell && (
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

/** hive.alarm (8) pulses along the screen's edge once: true for the length of that pulse after each alarm. */
const useAlarmFlash = (enabled: boolean) => {
  const alarm = useHiveStore((state) => state.pulses.alarm)
  const [flashing, setFlashing] = useState(false)
  useEffect(() => {
    if (!Number.isFinite(alarm) || !enabled) return
    setFlashing(true)
    const timer = window.setTimeout(() => setFlashing(false), 700)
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

type HudScreen = 'overview' | 'groups' | 'mechanisms' | 'journal'

const LEFT: Record<HudScreen, () => ReactElement> = {
  overview: () => (
    <>
      <Vitals />
      <HiveNow />
      <ServiceStrip />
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

const RIGHT: Record<HudScreen, () => ReactElement> = {
  overview: () => (
    <>
      <AttentionPanel />
      <div className="hud__side">
        <ChangesPanel />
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
  const alarm = useAlarmFlash(layers.alarm > 0.5)
  const booting = useBooting()
  const Left = LEFT[screen as HudScreen] ?? LEFT.overview
  const Right = RIGHT[screen as HudScreen] ?? RIGHT.overview

  return (
    <div className="hud" data-alarm={alarm} data-screen={screen} data-inspecting={inspecting} data-booting={booting}>
      <div className="hud__column">
        <div className="screen-pane" key={screen}>
          <Left />
        </div>
      </div>
      <div className="hud__right screen-pane" key={screen} aria-hidden={screen === 'groups' && inspecting}>
        <Right />
      </div>
      {screen === 'groups' && <Inspector />}
      {screen === 'mechanisms' && <ScenarioTimeline />}
      <HoverCard />
      <HintAndLegend layers={layers} />
    </div>
  )
}
