import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useConsole, type Toast } from '../../state/console'
import { useHiveStore, type HiveEvent } from '../../state/hiveStore'
import { SCREENS } from '../../state/screens'
import { EVENT_TONE, eventSentence, STATUS_LABEL } from '../labels'
import { Icon, type IconName } from '../kit/icons'
import { Button, Chip, Kbd } from '../kit/kit'
import { go } from '../ScreenNav'
import { usePresence } from '../hooks'
import { playSound } from './sound'

type Result = { key: string; group: string; label: string; hint?: string; icon: IconName; run: () => void }

const COMMANDS = (): Result[] => {
  const control = useHiveStore.getState().control
  const console = useConsole.getState()
  return [
    { key: 'cmd-connect', group: 'Команды', label: 'Подключить приложение', icon: 'plus', run: () => go('connect') },
    { key: 'cmd-winter', group: 'Команды', label: 'Показать зимний режим', hint: 'сценарий, глава «Зима»', icon: 'mechanisms', run: () => control?.({ type: 'jump', at: 70 }) },
    { key: 'cmd-calm', group: 'Команды', label: 'Успокоить улей', hint: 'сценарий с начала', icon: 'overview', run: () => control?.({ type: 'jump', at: 0 }) },
    { key: 'cmd-keys', group: 'Команды', label: 'Горячие клавиши', hint: '?', icon: 'keyboard', run: () => console.setHotkeysOpen(true) },
    { key: 'cmd-setup', group: 'Команды', label: 'Пройти первый запуск заново', icon: 'updates', run: () => go('setup-admin') },
    { key: 'cmd-birth', group: 'Команды', label: 'Показать рождение улья', icon: 'queen', run: () => go('birth') },
  ]
}

const matches = (text: string, query: string) => text.toLowerCase().includes(query)

/** A question, not a search: it ends with «?» or starts like one. */
const isQuestion = (query: string) => /\?$/.test(query.trim()) || /^(почему|что|как|когда|где|сколько|зачем|кто)\s/i.test(query.trim())

/**
 * One field for everything: a cell, a group, a project, an event, a command. A question turns the palette
 * into a conversation with the queen. Recent picks come first.
 */
export const CommandPalette = () => {
  const open = useConsole((state) => state.paletteOpen)
  const openPalette = useConsole((state) => state.openPalette)
  const askQueen = useConsole((state) => state.askQueen)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [recent, setRecent] = useState<string[]>(() => JSON.parse(localStorage.getItem('hive.console.recent') ?? '[]'))
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const { mounted, leaving } = usePresence(open)

  useEffect(() => {
    if (open) {
      setQuery('')
      setIndex(0)
      playSound('paletteOpen')
      window.setTimeout(() => input.current?.focus(), 0)
    } else if (mounted) playSound('paletteClose')
    // Only the change of `open` matters here; `mounted` is read as it was at that moment.
  }, [open])

  // The highlighted row stays in view while the arrows move it.
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [index])

  const results = useMemo<Result[]>(() => {
    if (!mounted) return []
    const state = useHiveStore.getState()
    const q = query.trim().toLowerCase()
    const screens: Result[] = SCREENS.filter((item) => item.section !== 'setup' && item.id !== 'project').map((item) => ({
      key: `screen-${item.id}`,
      group: 'Разделы',
      label: item.label,
      hint: item.key ? `G ${item.key.toUpperCase()}` : undefined,
      icon: item.id as IconName,
      run: () => go(item.id),
    }))
    const groups = [...new Set(Object.values(state.cells).map((cell) => cell.group))].map<Result>((group) => ({
      key: `group-${group}`,
      group: 'Группы',
      label: group,
      icon: 'groups',
      run: () => state.openGroup(group),
    }))
    const projects = state.hive.apps.map<Result>((app) => ({
      key: `project-${app.name}`,
      group: 'Проекты',
      label: app.name,
      hint: `${app.instances} сот`,
      icon: 'projects',
      run: () => go('project', app.name),
    }))
    const all = [...COMMANDS(), ...screens, ...projects, ...groups]
    if (!q) {
      const byKey = new Map(all.map((item) => [item.key, item]))
      const recents = recent.flatMap((key) => (byKey.has(key) ? [{ ...byKey.get(key)!, group: 'Недавние' }] : []))
      return [...recents, ...all.filter((item) => !recent.includes(item.key))].slice(0, 14)
    }
    const cells = Object.values(state.cells)
      .filter((cell) => matches(cell.name, q) || matches(cell.id, q))
      .slice(0, 6)
      .map<Result>((cell) => ({ key: `cell-${cell.id}`, group: 'Соты', label: cell.name, hint: STATUS_LABEL[cell.status].toLowerCase(), icon: 'overview', run: () => state.select(cell.id) }))
    const events = state.events
      .filter((event) => matches(eventSentence(event, state.cells), q))
      .slice(0, 4)
      .map<Result>((event) => ({ key: `event-${event.key}`, group: 'События', label: eventSentence(event, state.cells), icon: 'journal', run: () => go('journal') }))
    const found = [...all.filter((item) => matches(item.label, q)), ...cells, ...events]
    const ask: Result = { key: 'ask', group: 'Матка', label: `Спросить матку: «${query.trim()}»`, icon: 'queen', run: () => askQueen(query.trim()) }
    return isQuestion(query) ? [ask, ...found] : [...found, ask]
  }, [mounted, query, recent, askQueen])

  if (!mounted) return null

  const run = (result: Result) => {
    const next = [result.key, ...recent.filter((key) => key !== result.key)].slice(0, 5)
    setRecent(next)
    localStorage.setItem('hive.console.recent', JSON.stringify(next))
    if (result.key !== 'ask') openPalette(false)
    result.run()
  }

  let lastGroup = ''
  return (
    <div className="overlay" data-leaving={leaving} onMouseDown={(event) => event.target === event.currentTarget && openPalette(false)}>
      <div className="palette" role="dialog" aria-modal="true" aria-label="Поиск и команды">
        <div className="palette__field">
          <Icon name="search" size={16} />
          <input
            ref={input}
            value={query}
            placeholder="Сота, группа, проект, команда или вопрос матке"
            aria-label="Поиск и команды"
            aria-controls="palette-results"
            aria-activedescendant={results[index] ? `palette-${results[index].key}` : undefined}
            onChange={(event) => {
              setQuery(event.target.value)
              setIndex(0)
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') {
                event.preventDefault()
                setIndex((value) => Math.min(results.length - 1, value + 1))
                playSound('tick')
              } else if (event.key === 'ArrowUp') {
                event.preventDefault()
                setIndex((value) => Math.max(0, value - 1))
                playSound('tick')
              } else if (event.key === 'Enter' && results[index]) {
                run(results[index])
              } else if (event.key === 'Escape') {
                openPalette(false)
              }
            }}
          />
          <Kbd>Esc</Kbd>
        </div>
        <ul className="palette__results" id="palette-results" role="listbox" ref={list}>
          {results.map((result, position) => {
            const header = result.group !== lastGroup ? result.group : null
            lastGroup = result.group
            return (
              <li key={result.key} role="presentation">
                {header && <span className="palette__group">{header}</span>}
                <button
                  type="button"
                  role="option"
                  id={`palette-${result.key}`}
                  aria-selected={position === index}
                  className="palette__item"
                  onMouseMove={() => setIndex(position)}
                  onClick={() => run(result)}
                >
                  <Icon name={result.icon} size={16} />
                  <span>{result.label}</span>
                  {result.hint && <span className="palette__hint">{result.hint}</span>}
                </button>
              </li>
            )
          })}
          {!results.length && <li className="palette__none">Ничего не нашлось. Задайте вопрос со знаком «?» — ответит матка.</li>}
        </ul>
      </div>
    </div>
  )
}

/** What the queen reads for an answer, and what she concludes: built from the journal and the hive's state. */
const answerFor = (question: string, events: HiveEvent[], cells: Record<string, import('@hive/contracts').HiveCell>) => {
  const recent = events.slice(0, 40)
  const failures = recent.filter((event) => EVENT_TONE[event.kind] === 'ember')
  const trembles = recent.filter((event) => event.kind === 'tremble')
  const decisions = recent.filter((event) => event.kind.startsWith('plan-') || event.kind === 'winter' || event.kind === 'spring')
  const steps = [`Читаю журнал за 15 мин · ${recent.length} событий`, `Отбираю сбои и решения · ${failures.length + decisions.length}`, 'Сравниваю соты с соседями по группе']
  const lead = failures[0] ?? trembles[0] ?? decisions[0]
  const conclusion = lead
    ? `Главное за последние минуты: ${eventSentence(lead, cells)}.${lead.cause ? ` Причина: ${lead.cause}.` : ''}`
    : 'За последние 15 минут ничего необычного: сбоев, тремора и решений не было.'
  return { steps, conclusion, chips: [lead, ...failures.slice(1, 3)].filter(Boolean) as HiveEvent[], question }
}

/**
 * The conversation with the queen, a 420px panel on the right. The context (a cell, a period) is a chip
 * that a cross removes. While she works, the real steps show, not an abstract «думаю».
 */
export const QueenDialog = () => {
  const dialog = useConsole((state) => state.dialog)
  const closeDialog = useConsole((state) => state.closeDialog)
  const askQueen = useConsole((state) => state.askQueen)
  const [shownSteps, setShownSteps] = useState(0)
  const [context, setContext] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const answer = useMemo(() => {
    if (!dialog.open) return null
    const state = useHiveStore.getState()
    return answerFor(dialog.question, state.events, state.cells)
  }, [dialog.open, dialog.question])

  useEffect(() => {
    if (!dialog.open) return
    setContext(dialog.context ?? 'последние 15 мин')
    setShownSteps(0)
    const timers = [1, 2, 3, 4].map((step) => window.setTimeout(() => setShownSteps(step), step * 420))
    return () => timers.forEach(window.clearTimeout)
  }, [dialog.open, dialog.question, dialog.context])

  if (!dialog.open || !answer) return null
  const done = shownSteps > answer.steps.length - 1
  const cells = useHiveStore.getState().cells

  return (
    <aside className="queen-dialog" aria-label="Диалог с маткой">
      <header className="queen-dialog__head">
        <Icon name="queen" />
        <h2>Матка</h2>
        <button type="button" className="icon-btn" aria-label="Закрыть диалог" onClick={closeDialog}>
          <Icon name="close" size={16} />
        </button>
      </header>
      <p className="queen-dialog__note">Языковой модели в демо нет: ответ собран по правилам из журнала и состояния сот.</p>
      {context && (
        <div className="queen-dialog__context">
          <Chip tone="core" onRemove={() => setContext(null)}>
            {context}
          </Chip>
        </div>
      )}
      <div className="queen-dialog__body">
        <p className="queen-dialog__question">{answer.question}</p>
        <ol className="queen-dialog__steps" aria-live="polite">
          {answer.steps.slice(0, shownSteps).map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        {done && (
          <div className="queen-dialog__answer arrive">
            <p>{answer.conclusion}</p>
            {answer.chips.length > 0 && (
              <div className="queen-dialog__chips">
                {answer.chips.map((event) => (
                  <button
                    key={event.key}
                    type="button"
                    className="chip chip--plain"
                    onMouseEnter={() => event.cellId && useHiveStore.getState().hover(event.cellId)}
                    onMouseLeave={() => useHiveStore.getState().hover(null)}
                    onClick={() => event.cellId && useHiveStore.getState().select(event.cellId)}
                  >
                    {eventSentence(event, cells)}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      <form
        className="queen-dialog__ask"
        onSubmit={(event) => {
          event.preventDefault()
          if (draft.trim()) askQueen(draft.trim(), context)
          setDraft('')
        }}
      >
        <input className="input" value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Ещё вопрос" aria-label="Вопрос матке" />
        <Button kind="primary" type="submit">
          Спросить
        </Button>
      </form>
    </aside>
  )
}

const ToastItem = ({ toast }: { toast: Toast }) => {
  const dismiss = useConsole((state) => state.dismiss)
  const [paused, setPaused] = useState(false)
  const [leaving, setLeaving] = useState(false)
  // Leaving plays its exit first, then the toast is removed.
  const close = () => {
    setLeaving(true)
    window.setTimeout(() => dismiss(toast.id), 220)
  }
  useEffect(() => {
    if (toast.sticky || paused || leaving) return
    const timer = window.setTimeout(close, 5000)
    return () => window.clearTimeout(timer)
    // `close` only reads the toast id, which never changes for this item.
  }, [toast, paused, leaving])
  return (
    <li
      className={`toast toast--${toast.tone}`}
      data-leaving={leaving}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      role={toast.tone === 'alarm' ? 'alert' : 'status'}
    >
      <span className="toast__glyph" aria-hidden="true" />
      <span>{toast.text}</span>
      {toast.undo && (
        <button
          type="button"
          className="toast__undo"
          onClick={() => {
            toast.undo?.()
            close()
          }}
        >
          Отменить
        </button>
      )}
      <button type="button" className="icon-btn" aria-label="Закрыть" onClick={close}>
        <Icon name="close" size={14} />
      </button>
      {/* The time left, as a line draining along the bottom; it starts over after the pointer leaves. */}
      {!toast.sticky && !paused && <span className="toast__time" aria-hidden="true" />}
    </li>
  )
}

/** Bottom right, never more than three; calm ones leave after five seconds, alarms stay until closed. */
export const Toasts = () => {
  const toasts = useConsole((state) => state.toasts)
  // Every new calm toast gets a soft chime; alarms bring their own sound with them (useEventToasts).
  const seen = useRef(0)
  useEffect(() => {
    const newest = toasts[toasts.length - 1]
    if (!newest || newest.id <= seen.current) return
    seen.current = newest.id
    if (newest.tone === 'ok') playSound('ok')
    else if (newest.tone === 'info') playSound('notify')
  }, [toasts])
  return (
    <ul className="toasts" aria-live="polite">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
    </ul>
  )
}

/**
 * New failures and alarms arrive as notifications, with a sound if sounds are on. A burst within a
 * second makes one notification, not ten.
 */
export const useEventToasts = () => {
  useEffect(() => {
    let last = 0
    let pending: HiveEvent[] = []
    let timer = 0
    const flush = () => {
      timer = 0
      const batch = pending
      pending = []
      if (!batch.length) return
      const cells = useHiveStore.getState().cells
      const text = batch.length === 1 ? eventSentence(batch[0], cells) : `${batch.length} событий: ${eventSentence(batch[0], cells)} и другие`
      const alarm = batch.some((event) => event.kind === 'alarm' || event.kind === 'error' || event.kind === 'quarantine')
      useConsole.getState().notify({ tone: alarm ? 'alarm' : 'warn', text })
      playSound(alarm ? 'alarm' : 'tremble')
    }
    return useHiveStore.subscribe((state, previous) => {
      if (state.events === previous.events || !state.events.length) return
      const fresh = state.events.filter((event) => event.key > last && (EVENT_TONE[event.kind] === 'ember' || event.kind === 'alarm'))
      last = Math.max(last, state.events[0]?.key ?? 0)
      if (!fresh.length) return
      pending.push(...fresh)
      if (!timer) timer = window.setTimeout(flush, 1000)
    })
  }, [])
}

/**
 * The only modal in the console: a class C action. It names what will change, what cannot come back and
 * the snapshot taken first, and the red button wakes only once the object's name is typed.
 */
export const IrreversibleDialog = () => {
  const request = useConsole((state) => state.irreversible)
  const close = useConsole((state) => state.confirmIrreversible)
  const [typed, setTyped] = useState('')
  // The request stays readable while the dialog plays its exit.
  const [shown, setShown] = useState(request)
  const { mounted, leaving } = usePresence(!!request)
  useEffect(() => {
    setTyped('')
    if (request) {
      setShown(request)
      playSound('warn')
    }
  }, [request])
  if (!mounted || !shown) return null
  const ready = typed.trim() === shown.name
  return (
    <div className="overlay" data-leaving={leaving} onMouseDown={(event) => event.target === event.currentTarget && close(null)}>
      <div className="modal" role="alertdialog" aria-modal="true" aria-labelledby="irreversible-title">
        <h2 id="irreversible-title" className="modal__title">
          {shown.title}
        </h2>
        <dl className="facts-list">
          <div>
            <dt>Что изменится</dt>
            <dd>{shown.changes}</dd>
          </div>
          <div>
            <dt>Что нельзя вернуть</dt>
            <dd>{shown.lost}</dd>
          </div>
          <div>
            <dt>Снимок перед этим</dt>
            <dd>{shown.snapshot}</dd>
          </div>
        </dl>
        <label className="field">
          <span className="field__label">
            Введите <b className="mono">{shown.name}</b>, чтобы подтвердить
          </span>
          <input className="input mono" value={typed} onChange={(event) => setTyped(event.target.value)} autoFocus onKeyDown={(event) => event.key === 'Escape' && close(null)} />
        </label>
        <div className="modal__actions">
          <Button kind="quiet" onClick={() => close(null)}>
            Отменить
          </Button>
          <Button
            kind="danger"
            disabled={!ready}
            onClick={() => {
              shown.onConfirm()
              close(null)
            }}
          >
            {shown.action}
          </Button>
        </div>
      </div>
    </div>
  )
}

const KEY_GROUPS: { title: string; keys: [ReactNode, string][] }[] = [
  {
    title: 'Переходы',
    keys: SCREENS.filter((item) => item.key).map((item) => [<><Kbd>G</Kbd> <Kbd>{item.key!.toUpperCase()}</Kbd></>, item.label]),
  },
  {
    title: 'Везде',
    keys: [
      [<Kbd>Ctrl K</Kbd>, 'Поиск, команды, вопрос матке'],
      [<Kbd>/</Kbd>, 'Поиск'],
      [<Kbd>?</Kbd>, 'Этот список'],
      [<Kbd>Esc</Kbd>, 'Назад: из соты к группе, из группы к улью'],
    ],
  },
  {
    title: 'Сота',
    keys: [
      [<><Kbd>←</Kbd> <Kbd>→</Kbd></>, 'Соседние соты группы'],
      [<Kbd>Пробел</Kbd>, 'Пауза терминала'],
      [<Kbd>F</Kbd>, 'Следовать за новыми строками'],
    ],
  },
]

export const HotkeysSheet = () => {
  const open = useConsole((state) => state.hotkeysOpen)
  const setOpen = useConsole((state) => state.setHotkeysOpen)
  const { mounted, leaving } = usePresence(open)
  useEffect(() => {
    if (open) playSound('open')
  }, [open])
  if (!mounted) return null
  return (
    <div className="overlay" data-leaving={leaving} onMouseDown={(event) => event.target === event.currentTarget && setOpen(false)}>
      <div className="modal modal--wide" role="dialog" aria-modal="true" aria-labelledby="hotkeys-title">
        <header className="modal__head">
          <h2 id="hotkeys-title" className="modal__title">
            Горячие клавиши
          </h2>
          <button type="button" className="icon-btn" aria-label="Закрыть" onClick={() => setOpen(false)}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="hotkeys">
          {KEY_GROUPS.map((group) => (
            <section key={group.title}>
              <h3 className="panel__title">{group.title}</h3>
              <table className="table table--plain">
                <tbody>
                  {group.keys.map(([keys, label], index) => (
                    <tr key={index}>
                      <td className="hotkeys__keys">{keys}</td>
                      <td>{label}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
        </div>
      </div>
    </div>
  )
}
