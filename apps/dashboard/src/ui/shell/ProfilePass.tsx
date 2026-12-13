import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type RefObject } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { PEOPLE } from '../../demo/demo'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { usePresence } from '../hooks'
import { Icon } from '../kit/icons'
import { Button } from '../kit/kit'
import { prefersReducedMotion } from '../useReducedMotion'
import { barcode, clearanceFor, initialsOf, machineZone, passNumber, ZONES, type Person } from './pass'
import { playSound } from './sound'

/**
 * The profile as a service pass: the round avatar in the status bar becomes a hex badge with initials,
 * and a click draws the pass out of its holder under it. The card answers «who am I here and what may I
 * do»: name and role, clearance, the zones the role opens, how this session signed in. It tilts a little
 * under the pointer and its foil catches the light; on opening a reader line passes over it once and the
 * pass is confirmed. Closes on Esc, a click outside, or the badge again; focus goes back to the badge.
 */

const ISSUED_KEY = 'hive.console.pass-issued'
/** When the console was opened: the session line on the pass. */
const SESSION_START = new Date()
const VERIFY_MS = 900
/** The badge's edge in the clearance's metal. */
const LEVEL_LINE = { A: 'brass-line', B: 'steel-line', C: 'silver-strong' } as const

/** The date the pass was first shown on this machine, kept so it does not change on every open. */
const issuedDate = () => {
  try {
    const stored = Number(localStorage.getItem(ISSUED_KEY))
    if (stored > 0) return new Date(stored)
    const now = Date.now()
    localStorage.setItem(ISSUED_KEY, String(now))
    return new Date(now)
  } catch {
    return SESSION_START
  }
}

/** Who is signed in: the first-run administrator if there is one, otherwise the demo owner. */
const useCurrentPerson = (): Person => {
  const admin = useConsole((state) => state.setup.admin)
  return useMemo(() => {
    if (admin?.name) return { name: admin.name, email: admin.email || 'admin@улей', role: 'владелец', passkey: admin.method === 'passkey' }
    const owner = PEOPLE[0]
    return { name: owner.name, email: owner.email, role: owner.role, passkey: owner.passkey }
  }, [admin])
}

const day = (date: Date) => date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' })
const clock = (date: Date) => date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })

const HEX = 'M16 1.5 28.6 8.75v14.5L16 30.5 3.4 23.25V8.75Z'

/** The hex badge: initials in a cut-glass hexagon, the same shape as the cells. */
const HexMonogram = ({ initials, className }: { initials: string; className: string }) => (
  <svg className={className} viewBox="0 0 32 32" aria-hidden="true">
    <path d={HEX} className={`${className}__hex`} />
    <text x="16" y="16.5" textAnchor="middle" dominantBaseline="central" className={`${className}__text`} style={{ fontSize: initials.length > 1 ? 11 : 13 }}>
      {initials}
    </text>
  </svg>
)

/** The contact chip, drawn: honey plate with its contact lines. */
const Chip = () => (
  <svg className="pass__chip" viewBox="0 0 40 30" aria-hidden="true">
    <rect x="0.5" y="0.5" width="39" height="29" rx="5" className="pass__chip-plate" />
    <path d="M0.5 10h11v10h-11M39.5 10h-11v10h11M14 0.5v8a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3v-8M14 29.5v-8a3 3 0 0 1 3-3h6a3 3 0 0 1 3 3v8M11.5 15h17" className="pass__chip-lines" />
  </svg>
)

const Barcode = ({ email }: { email: string }) => {
  const bars = useMemo(() => {
    let x = 0
    return barcode(email).map((width, index) => {
      const bar = { x, width: index % 2 === 0 ? width : 0 }
      x += width + 1
      return bar
    })
  }, [email])
  const total = bars.at(-1)!.x + 3
  return (
    <svg className="pass__barcode" viewBox={`0 0 ${total} 20`} preserveAspectRatio="none" aria-hidden="true">
      {bars.filter((bar) => bar.width).map((bar) => <rect key={bar.x} x={bar.x} y="0" width={bar.width} height="20" />)}
    </svg>
  )
}

type PassProps = { person: Person; leaving: boolean; onClose: (returnFocus: boolean) => void; badge: RefObject<HTMLButtonElement | null> }

const Pass = ({ person, leaving, onClose, badge }: PassProps) => {
  const hiveName = useConsole((state) => state.setup.hive?.name ?? 'Улей')
  const motion = useConsole((state) => state.prefs.motion) && !prefersReducedMotion()
  const { connection, scripted } = useHiveStore(useShallow((state) => ({ connection: state.connection, scripted: state.scenario !== null })))
  const environment = scripted || connection === 'mock' ? 'Демо' : 'Локальный'
  const onAir = connection === 'live' || connection === 'mock'
  const clearance = clearanceFor(person.role)
  const issued = useMemo(issuedDate, [])
  const [lineOne, lineTwo] = machineZone(person, environment, issued)
  const [verified, setVerified] = useState(!motion)
  const root = useRef<HTMLDivElement>(null)
  const card = useRef<HTMLDivElement>(null)

  useEffect(() => {
    root.current?.focus({ preventScroll: true })
    if (verified) return
    const timer = window.setTimeout(() => setVerified(true), VERIFY_MS)
    return () => window.clearTimeout(timer)
  }, [verified])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose(true)
      }
    }
    const onDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (root.current?.contains(target) || badge.current?.contains(target)) return
      onClose(false)
    }
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointerdown', onDown, true)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointerdown', onDown, true)
    }
  }, [onClose, badge])

  // A few degrees of tilt and a moving glint: transform only, and only while the pointer is over the card.
  const tilt = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!motion || event.pointerType !== 'mouse' || !card.current) return
    const box = card.current.getBoundingClientRect()
    const x = (event.clientX - box.left) / box.width
    const y = (event.clientY - box.top) / box.height
    card.current.style.setProperty('--rx', `${(0.5 - y) * 7}deg`)
    card.current.style.setProperty('--ry', `${(x - 0.5) * 9}deg`)
    card.current.style.setProperty('--gx', `${x * 100}%`)
    card.current.style.setProperty('--gy', `${y * 100}%`)
  }
  const settle = () => {
    for (const name of ['--rx', '--ry', '--gx', '--gy']) card.current?.style.removeProperty(name)
  }

  const go = (section?: string) => {
    useHiveStore.getState().setScreen('settings', undefined, section)
    onClose(false)
  }

  return (
    <div className="pass-pop" role="dialog" aria-label={`Служебный пропуск: ${person.name}`} ref={root} tabIndex={-1} data-leaving={leaving}>
      <div className="pass-pop__holder" aria-hidden="true" />
      <div className="pass" ref={card} onPointerMove={tilt} onPointerLeave={settle} data-level={clearance.level} data-verified={verified}>
        <span className="pass__slot" aria-hidden="true" />
        <header className="pass__head">
          <svg className="pass__mark" viewBox="0 0 32 32" aria-hidden="true">
            <path d={HEX} />
            <circle cx="16" cy="16" r="3.6" />
          </svg>
          <span className="pass__org">
            улей
            <small>{hiveName === 'Улей' ? 'служба улья' : `служба улья · ${hiveName}`}</small>
          </span>
          <span className="pass__no">
            <small>№</small>
            {passNumber(person.email)}
          </span>
        </header>
        <div className="pass__kind">
          <span>Служебный пропуск</span>
          <span className={`pass__env pass__env--${environment === 'Демо' ? 'demo' : 'local'}`}>{environment.toLowerCase()}</span>
        </div>

        <div className="pass__id">
          <div className="pass__photo">
            <HexMonogram initials={initialsOf(person.name)} className="pass__monogram" />
            <span className="pass__presence" data-on={onAir} title={onAir ? 'в эфире' : 'нет связи'} />
          </div>
          <div className="pass__who">
            <span className="pass__name">{person.name}</span>
            <span className="pass__role">{clearance.role}</span>
            <span className="pass__mail">{person.email}</span>
          </div>
          <Chip />
        </div>

        <div className="pass__clearance">
          <b className="pass__level">{clearance.level}</b>
          <span className="pass__clearance-text">
            <small>Допуск</small>
            <strong>{clearance.title}</strong>
            <span>{clearance.scope}</span>
          </span>
        </div>

        <dl className="pass__facts">
          <div>
            <dt>Вход</dt>
            <dd>{person.passkey ? 'passkey' : <span className="text-warn">пароль</span>}</dd>
          </div>
          <div>
            <dt>Выдан</dt>
            <dd>{day(issued)}</dd>
          </div>
          <div>
            <dt>Сессия</dt>
            <dd>с {clock(SESSION_START)}</dd>
          </div>
          <div>
            <dt>Срок</dt>
            <dd>бессрочно</dd>
          </div>
        </dl>

        <div className="pass__access">
        <ul className="pass__zones" aria-label="Зоны доступа">
          {ZONES.map((zone) => {
            const open = clearance.zones.includes(zone.id)
            return (
              <li key={zone.id} data-open={open} title={`${zone.label}: ${open ? 'доступ есть' : 'нет доступа'}`}>
                <Icon name={open ? zone.icon : 'lock'} size={14} />
                <span className="sr-only">{`${zone.label}: ${open ? 'доступ есть' : 'нет доступа'}`}</span>
              </li>
            )
          })}
        </ul>
          <span className="pass__access-count">
            зоны
            <br />
            {clearance.zones.length} из {ZONES.length}
          </span>
        </div>

        <div className="pass__machine" aria-hidden="true">
          <span>{lineOne}</span>
          <span>{lineTwo}</span>
        </div>
        <Barcode email={person.email} />

        <span className="pass__foil" aria-hidden="true" />
        {motion && <span className="pass__scan" aria-hidden="true" />}
      </div>

      <p className="pass-pop__status" data-verified={verified} aria-live="polite">
        <i aria-hidden="true" />
        {verified ? (person.passkey ? 'Подтверждён · вход по ключу доступа' : 'Подтверждён · вход по паролю; ключ доступа надёжнее') : 'Проверка…'}
      </p>
      <div className="pass-pop__actions">
        <Button kind="quiet" icon="user" onClick={() => go('people')}>
          Люди и роли
        </Button>
        <Button kind="quiet" icon="settings" onClick={() => go()}>
          Настройки
        </Button>
      </div>
    </div>
  )
}

/** The status bar's badge and, under it, the pass. */
export const ProfileBadge = () => {
  const person = useCurrentPerson()
  const [open, setOpen] = useState(false)
  const { mounted, leaving } = usePresence(open, 220)
  const badge = useRef<HTMLButtonElement>(null)

  const toggle = () => {
    playSound(open ? 'close' : 'open')
    setOpen(!open)
  }
  const close = useCallback((returnFocus: boolean) => {
    playSound('close')
    setOpen(false)
    if (returnFocus) badge.current?.focus()
  }, [])

  return (
    <>
      <button
        type="button"
        ref={badge}
        className="status-bar__profile"
        data-sound="own"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`Пропуск: ${person.name}`}
        title={`${person.name} · ${clearanceFor(person.role).role}`}
        onClick={toggle}
        style={{ '--level': `var(--${LEVEL_LINE[clearanceFor(person.role).level]})` } as CSSProperties}
      >
        <HexMonogram initials={initialsOf(person.name)} className="badge-hex" />
      </button>
      {mounted && <Pass person={person} leaving={leaving} onClose={close} badge={badge} />}
    </>
  )
}
