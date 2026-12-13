import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useConsole } from '../../state/console'
import { useDisplayedCells } from '../../state/displayClock'
import { useHiveStore } from '../../state/hiveStore'
import { SCREENS, screenInfo, type NavSection, type Screen } from '../../state/screens'
import { attentionItems } from '../attention'
import { plural } from '../format'
import { Icon, type IconName } from '../kit/icons'
import { HexSpinner, Kbd } from '../kit/kit'
import { ProfileBadge } from './ProfilePass'
import { sourceLabel } from '../labels'
import { waitingStorage } from '../storage'
import { go } from '../ScreenNav'

const SECTIONS: { id: NavSection; label: string }[] = [
  { id: 'hive', label: 'Улей' },
  { id: 'projects', label: 'Проекты' },
  { id: 'system', label: 'Система' },
]

/** Hidden from the menu: a project opens from the list, setup screens run once. */
const HIDDEN: Screen[] = ['project']

/** What needs a person: alarms (failures, the guard) and decisions (plans, storage changes). */
export const useCounters = () => {
  const cells = useDisplayedCells()
  const hive = useHiveStore((state) => state.hive)
  return useMemo(() => {
    const items = attentionItems(hive, Object.values(cells))
    const alarms = items.filter((item) => item.tone === 'ember').length
    const plans = (hive.plan?.status === 'voting' ? 1 : 0) + waitingStorage(hive.storage).length
    return { alarms, plans, items }
  }, [cells, hive])
}

/**
 * The one highlight of the rail glides to the active link on a spring, instead of one link going dark and
 * another lighting up: the eye follows the move and knows where it is without reading.
 */
const useRailIndicator = (active: string, wide: boolean) => {
  const nav = useRef<HTMLElement>(null)
  const mark = useRef<HTMLSpanElement>(null)
  const [ready, setReady] = useState(false)
  useLayoutEffect(() => {
    const rail = nav.current
    const indicator = mark.current
    if (!rail || !indicator) return
    const place = () => {
      const link = rail.querySelector<HTMLElement>('.nav-rail__link[aria-current="page"]')
      indicator.style.opacity = link ? '1' : '0'
      if (!link) return
      const top = link.getBoundingClientRect().top - rail.getBoundingClientRect().top + rail.scrollTop
      indicator.style.setProperty('--y', `${top}px`)
      indicator.style.height = `${link.offsetHeight}px`
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(rail)
    return () => observer.disconnect()
  }, [active, wide])
  // The first placement jumps; after it, every move is animated.
  useEffect(() => {
    const timer = window.setTimeout(() => setReady(true), 60)
    return () => window.clearTimeout(timer)
  }, [])
  return { nav, mark, ready }
}

/** Navigation in three groups; 56px of icons, or 232px with names. The width is remembered. */
export const NavRail = () => {
  const screen = useHiveStore((state) => state.screen)
  const counters = useCounters()
  const wide = useConsole((state) => (state.layout.navWide ?? 1) === 1)
  const setLayout = useConsole((state) => state.setLayout)
  const active = screen === 'project' ? 'projects' : screen
  const { nav, mark, ready } = useRailIndicator(active, wide)

  return (
    <nav className="nav-rail" data-wide={wide} aria-label="Разделы" ref={nav}>
      <span className="nav-rail__indicator" ref={mark} data-ready={ready} aria-hidden="true" />
      <a className="nav-rail__brand" href="#/overview" aria-label="Улей: обзор">
        <svg viewBox="0 0 32 32" width="22" height="22" aria-hidden="true">
          <path d="M16 2.5 27.7 9.25v13.5L16 29.5 4.3 22.75V9.25Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <circle cx="16" cy="16" r="3.4" className="nav-rail__core" />
        </svg>
        {wide && <span className="nav-rail__word">улей</span>}
      </a>
      {SECTIONS.map((section) => (
        <div className="nav-rail__group" key={section.id}>
          {wide && <span className="nav-rail__section">{section.label}</span>}
          <ul>
            {SCREENS.filter((item) => item.section === section.id && !HIDDEN.includes(item.id)).map((item) => {
              const badge = item.id === 'plans' ? counters.plans : item.id === 'overview' ? counters.alarms : 0
              return (
                <li key={item.id}>
                  <a
                    href={`#/${item.id}`}
                    className="nav-rail__link"
                    aria-current={active === item.id ? 'page' : undefined}
                    title={wide ? `${item.question}${item.key ? ` · G ${item.key.toUpperCase()}` : ''}` : `${item.label}${item.key ? ` · G ${item.key.toUpperCase()}` : ''}`}
                    onClick={(event) => {
                      event.preventDefault()
                      go(item.id)
                    }}
                  >
                    <Icon name={item.id as IconName} />
                    {wide && <span>{item.label}</span>}
                    {badge > 0 && (
                      <span className={`nav-rail__badge nav-rail__badge--${item.id === 'overview' ? 'alarm' : 'core'}`} aria-label={`${badge} ждут`}>
                        {badge}
                      </span>
                    )}
                  </a>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
      <button type="button" className="nav-rail__fold" onClick={() => setLayout('navWide', wide ? 0 : 1)} aria-label={wide ? 'Свернуть меню' : 'Развернуть меню'} title={wide ? 'Свернуть меню' : 'Развернуть меню'}>
        <Icon name={wide ? 'chevronLeft' : 'chevronRight'} size={16} />
      </button>
    </nav>
  )
}

/** One phrase for the state of the hive: the first thing read on every screen. */
const statePhrase = (alarms: number, decisions: number, events: number, connection: string) => {
  if (connection === 'reconnecting' || connection === 'connecting') return 'Связь с ульём восстанавливается'
  if (alarms > 0) return `${alarms} ${plural(alarms, ['тревога', 'тревоги', 'тревог'])} · откройте Обзор`
  if (decisions > 0) return `Улей здоров · ${decisions} ${plural(decisions, ['решение ждёт', 'решения ждут', 'решений ждут'])} вас`
  return `Улей здоров · ${events} ${plural(events, ['событие', 'события', 'событий'])} за час`
}

/** The 40px line on every screen: name and environment, the state in words, counters, on air, search, profile. */
export const StatusBar = () => {
  const { connection, scripted, events } = useHiveStore(
    useShallow((state) => ({ connection: state.connection, scripted: state.scenario !== null, events: state.events })),
  )
  const name = useConsole((state) => state.setup.hive?.name ?? 'Улей')
  const openPalette = useConsole((state) => state.openPalette)
  const counters = useCounters()
  const [hourAgo, setHourAgo] = useState(() => Date.now() - 3_600_000)
  useEffect(() => {
    const timer = window.setInterval(() => setHourAgo(Date.now() - 3_600_000), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  const lastHour = events.filter((event) => event.at >= hourAgo).length
  const environment = scripted || connection === 'mock' ? 'Демо' : 'Локальный'
  const onAir = connection === 'live' || connection === 'mock'

  return (
    <header className="status-bar">
      <span className="status-bar__name">
        {name}
        <span className={`env env--${environment === 'Демо' ? 'demo' : 'local'}`} title={sourceLabel(connection, scripted)}>
          {environment}
        </span>
      </span>
      <span className="status-bar__phrase" aria-live="polite">
        {statePhrase(counters.alarms, counters.plans, lastHour, connection)}
      </span>
      <span className="status-bar__counters">
        {counters.alarms > 0 && (
          <button type="button" className="counter counter--alarm" onClick={() => go('overview')}>
            {counters.alarms} {plural(counters.alarms, ['тревога', 'тревоги', 'тревог'])}
          </button>
        )}
        {counters.plans > 0 && (
          <button type="button" className="counter counter--core" onClick={() => go('plans')}>
            {counters.plans} на подтверждение
          </button>
        )}
      </span>
      <span className={`on-air on-air--${onAir ? 'live' : 'off'}`}>
        <i aria-hidden="true" />
        {onAir ? 'В эфире' : 'Нет связи'}
      </span>
      <button type="button" className="status-bar__search" onClick={() => openPalette(true)}>
        <Icon name="search" size={16} />
        <span>Поиск и команды</span>
        <Kbd>Ctrl K</Kbd>
      </button>
      <ProfileBadge />
    </header>
  )
}

/**
 * Lost connection: a thin amber line under the status bar with the age of what is shown and when the next
 * try is. The sphere loses its colour, so frozen data never looks alive.
 */
export const OfflineBar = () => {
  const connection = useHiveStore((state) => state.connection)
  const [since, setSince] = useState<number | null>(null)
  const [, tick] = useState(0)
  const lost = connection === 'reconnecting'
  useEffect(() => {
    if (!lost) {
      setSince(null)
      return
    }
    setSince((value) => value ?? Date.now())
    const timer = window.setInterval(() => tick((value) => value + 1), 1000)
    return () => window.clearInterval(timer)
  }, [lost])
  if (!lost || since === null) return null
  const clock = new Date(since).toLocaleTimeString('ru', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const next = 5 - (Math.floor((Date.now() - since) / 1000) % 5)
  return (
    <div className="offline-bar" role="status">
      <HexSpinner />
      Связь с ульём потеряна · данные на {clock} · переподключение через {next} с
      <span className="offline-bar__left" aria-hidden="true" />
    </div>
  )
}

/** On a phone the console is three screens: summary, alarms, plans, with tabs under the thumb. */
export const MobileTabs = () => {
  const screen = useHiveStore((state) => state.screen)
  const counters = useCounters()
  const tabs: { id: Screen; label: string; icon: IconName; badge: number }[] = [
    { id: 'overview', label: 'Сводка', icon: 'overview', badge: 0 },
    { id: 'groups', label: 'Тревоги', icon: 'bell', badge: counters.alarms },
    { id: 'plans', label: 'Планы', icon: 'plans', badge: counters.plans },
  ]
  return (
    <nav className="mobile-tabs" aria-label="Разделы">
      {tabs.map((tab) => (
        <button key={tab.id} type="button" aria-current={screen === tab.id ? 'page' : undefined} onClick={() => go(tab.id)}>
          <Icon name={tab.icon} />
          <span>{tab.label}</span>
          {tab.badge > 0 && <span className="mobile-tabs__badge">{tab.badge}</span>}
        </button>
      ))}
    </nav>
  )
}

/** The tab shows the count and the screen: «(2) Улей · Обзор»; the favicon's dot turns red on an alarm. */
export const useDocumentTitle = () => {
  const screen = useHiveStore((state) => state.screen)
  const counters = useCounters()
  const name = useConsole((state) => state.setup.hive?.name ?? 'Улей')
  useEffect(() => {
    const waiting = counters.alarms + counters.plans
    document.title = `${waiting ? `(${waiting}) ` : ''}${name} · ${screenInfo(screen).label}`
    const dot = counters.alarms ? '%23F0574A' : '%23F2A93B'
    const svg = `data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M16 2.5 27.7 9.25v13.5L16 29.5 4.3 22.75V9.25Z" fill="none" stroke="%234FD1E0" stroke-width="2"/><circle cx="16" cy="16" r="4.5" fill="${dot}"/></svg>`
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
    if (!link) {
      link = document.createElement('link')
      link.rel = 'icon'
      document.head.appendChild(link)
    }
    link.href = svg
  }, [screen, counters.alarms, counters.plans, name])
}
