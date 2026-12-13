import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react'
import { useConsole } from '../../state/console'
import { playSound } from '../shell/sound'
import { formatInteger } from '../format'
import { Sparkline } from '../Sparkline'
import { Icon, type IconName } from './icons'

/**
 * The console's parts. Every page is built from these, so a table, a tile or an error looks the same
 * on every screen: 1px lines, 4px radii on controls and 6px on panels, flat surfaces, a 4px step.
 */

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ')

/** Demo data says so wherever it is shown: the interface never passes a guess off as the hive. */
export const DemoBadge = ({ what }: { what?: string }) => (
  <span className="demo-badge" title={what ? `Демо-данные: ${what}. Настоящих данных для этого раздела улей пока не собирает.` : 'Демо-данные'}>
    демо
  </span>
)

export const Page = ({ children, wide }: { children: ReactNode; wide?: boolean }) => (
  <main className={cx('page', 'ground', wide && 'page--wide')} id="main">
    {children}
  </main>
)

export const PageHeader = ({ title, lead, demo, actions, crumbs }: { title: ReactNode; lead?: ReactNode; demo?: string; actions?: ReactNode; crumbs?: ReactNode }) => (
  <header className="page-header">
    {crumbs && <nav className="crumbs" aria-label="Путь">{crumbs}</nav>}
    <div className="page-header__row">
      <h1 className="page-title">
        {title}
        {demo && <DemoBadge what={demo} />}
      </h1>
      {actions && <div className="page-header__actions">{actions}</div>}
    </div>
    {lead && <p className="page-lead">{lead}</p>}
  </header>
)

export const Panel = ({ title, aside, children, className, cut }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; cut?: boolean }) => (
  <section className={cx('panel', cut && 'panel--cut', className)}>
    {(title || aside) && (
      <header className="panel__head">
        {title && <h2 className="panel__title">{title}</h2>}
        {aside && <div className="panel__aside">{aside}</div>}
      </header>
    )}
    {children}
  </section>
)

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: 'primary' | 'secondary' | 'quiet' | 'danger'; icon?: IconName; busy?: boolean; shortcut?: string }

/** A button keeps its width while busy, and never goes silently dead: a reason shows instead. */
export const Button = ({ kind = 'secondary', icon, busy, shortcut, children, className, title, ...rest }: ButtonProps) => (
  <button type="button" className={cx('btn', `btn--${kind}`, className)} data-busy={busy || undefined} title={shortcut ? `${title ?? ''}${title ? ' · ' : ''}${shortcut}` : title} {...rest}>
    {busy ? <HexSpinner /> : icon && <Icon name={icon} size={16} />}
    <span>{children}</span>
  </button>
)

export const IconButton = ({ icon, label, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }) => (
  <button type="button" className="icon-btn" aria-label={label} title={label} {...rest}>
    <Icon name={icon} size={16} />
  </button>
)

export const Kbd = ({ children }: { children: ReactNode }) => <kbd className="kbd">{children}</kbd>

export type TabItem<Id extends string> = { id: Id; label: ReactNode; count?: number }

export const Tabs = <Id extends string>({ items, value, onChange, label }: { items: TabItem<Id>[]; value: Id; onChange: (id: Id) => void; label: string }) => (
  <div className="tabs" role="tablist" aria-label={label}>
    {items.map((item) => (
      <button
        key={item.id}
        type="button"
        role="tab"
        aria-selected={item.id === value}
        className="tabs__tab"
        onClick={() => onChange(item.id)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
          const index = items.findIndex((other) => other.id === value)
          const next = items[(index + (event.key === 'ArrowRight' ? 1 : items.length - 1)) % items.length]
          onChange(next.id)
          ;(event.currentTarget.parentElement?.querySelector(`[data-tab="${next.id}"]`) as HTMLElement | null)?.focus()
        }}
        data-tab={item.id}
        tabIndex={item.id === value ? 0 : -1}
      >
        {item.label}
        {item.count !== undefined && <span className="tabs__count">{item.count}</span>}
      </button>
    ))}
  </div>
)

export type Column<Row> = {
  key: string
  label: string
  numeric?: boolean
  render: (row: Row) => ReactNode
  sort?: (row: Row) => number | string
  width?: string
}

/** A dense table: sticky head, click a heading to sort, numbers right and text left, arrows move the row. */
export const DataTable = <Row,>({ columns, rows, rowKey, onOpen, initialSort, label, empty }: {
  columns: Column<Row>[]
  rows: Row[]
  rowKey: (row: Row) => string
  onOpen?: (row: Row) => void
  initialSort?: { key: string; descending: boolean }
  label: string
  empty?: ReactNode
}) => {
  const [sort, setSort] = useState(initialSort ?? null)
  const column = sort ? columns.find((item) => item.key === sort.key) : undefined
  const sorted = column?.sort
    ? [...rows].sort((a, b) => {
        const left = column.sort!(a)
        const right = column.sort!(b)
        const order = typeof left === 'number' && typeof right === 'number' ? left - right : String(left).localeCompare(String(right), 'ru')
        return sort!.descending ? -order : order
      })
    : rows
  if (!rows.length && empty) return <>{empty}</>
  return (
    <div className="table-wrap">
      <table className="table" aria-label={label}>
        <thead>
          <tr>
            {columns.map((item) => (
              <th key={item.key} className={cx(item.numeric && 'num')} style={{ width: item.width }} aria-sort={sort?.key === item.key ? (sort.descending ? 'descending' : 'ascending') : undefined}>
                {item.sort ? (
                  <button type="button" onClick={() => setSort({ key: item.key, descending: sort?.key === item.key ? !sort.descending : !!item.numeric })}>
                    {item.label}
                    {sort?.key === item.key && <span aria-hidden="true">{sort.descending ? ' ↓' : ' ↑'}</span>}
                  </button>
                ) : (
                  item.label
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody
          onKeyDown={(event) => {
            const row = (event.target as HTMLElement).closest('tr')
            if (!row) return
            if (event.key === 'ArrowDown') (row.nextElementSibling as HTMLElement | null)?.focus()
            if (event.key === 'ArrowUp') (row.previousElementSibling as HTMLElement | null)?.focus()
          }}
        >
          {sorted.map((row) => (
            <tr
              key={rowKey(row)}
              tabIndex={onOpen ? 0 : undefined}
              className={cx(onOpen && 'is-link')}
              onClick={onOpen ? () => onOpen(row) : undefined}
              onKeyDown={onOpen ? (event) => event.key === 'Enter' && onOpen(row) : undefined}
            >
              {columns.map((item) => (
                <td key={item.key} className={cx(item.numeric && 'num')}>
                  {item.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** A number with its unit smaller and quieter: 54 мс. */
export const Value = ({ value, unit, size = 'md' }: { value: ReactNode; unit?: string; size?: 'sm' | 'md' | 'lg' }) => (
  <span className={`value value--${size}`}>
    {typeof value === 'number' ? formatInteger(value) : value}
    {unit && <span className="value__unit">{unit}</span>}
  </span>
)

/**
 * One reading with its normal range beside it, and the last minutes as a line. A healthy tile is quiet;
 * one outside its range is the thing the eye finds first.
 */
export const Tile = ({ label, value, unit, norm, history, state = 'ok', hint }: {
  label: string
  value: ReactNode
  unit?: string
  norm?: string
  history?: number[]
  state?: 'ok' | 'warn' | 'alarm' | 'stale'
  hint?: ReactNode
}) => (
  <div className={`tile tile--${state}`}>
    <span className="tile__label">{label}</span>
    <Value value={value} unit={unit} />
    {norm && <span className="tile__norm">норма {norm}</span>}
    {history && history.length > 1 && <Sparkline values={history} width={112} height={24} label={`${label}: последние минуты`} tone={state === 'alarm' ? 'ember' : state === 'warn' ? 'honey' : 'glacier'} />}
    {hint && <span className="tile__hint">{hint}</span>}
  </div>
)

export const Toggle = ({ checked, onChange, label, hint, id }: { checked: boolean; onChange: (on: boolean) => void; label: ReactNode; hint?: ReactNode; id?: string }) => {
  const auto = useId()
  const field = id ?? auto
  return (
    <div className="toggle-row">
      <span>
        <label htmlFor={field} className="toggle-row__label">
          {label}
        </label>
        {hint && <span className="field__hint">{hint}</span>}
      </span>
      <span className="toggle-row__side">
        <SavedMark field={field} />
        <button
          id={field}
          type="button"
          role="switch"
          aria-checked={checked}
          className="toggle"
          onClick={() => {
            playSound(checked ? 'toggleOff' : 'toggleOn')
            onChange(!checked)
          }}
        >
          <span className="toggle__knob" />
        </button>
      </span>
    </div>
  )
}

/** «Сохранено» for a moment next to a field that was just changed: settings apply at once, no Save button. */
export const SavedMark = ({ field }: { field: string }) => {
  const at = useConsole((state) => state.savedAt[field])
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!at) return
    setVisible(true)
    const timer = window.setTimeout(() => setVisible(false), 1600)
    return () => window.clearTimeout(timer)
  }, [at])
  return (
    <span className="saved-mark" data-visible={visible} aria-live="polite">
      {visible ? 'Сохранено' : ''}
    </span>
  )
}

/** A text field checked when the person leaves it, not on every key; the error clears once fixed. */
export const Field = ({ label, value, onChange, hint, validate, type = 'text', placeholder, mono, autoFocus, name }: {
  label: string
  value: string
  onChange: (value: string) => void
  hint?: ReactNode
  validate?: (value: string) => string | null
  type?: string
  placeholder?: string
  mono?: boolean
  autoFocus?: boolean
  name?: string
}) => {
  const id = useId()
  const [touched, setTouched] = useState(false)
  const error = touched && validate ? validate(value) : null
  return (
    <div className="field" data-invalid={!!error}>
      <label htmlFor={id} className="field__label">
        {label}
      </label>
      <input
        id={id}
        name={name}
        className={cx('input', mono && 'mono')}
        type={type}
        value={value}
        placeholder={placeholder}
        autoFocus={autoFocus}
        aria-invalid={!!error}
        aria-describedby={error || hint ? `${id}-note` : undefined}
        onChange={(event) => onChange(event.target.value)}
        onBlur={() => setTouched(true)}
      />
      {(error || hint) && (
        <span id={`${id}-note`} className={error ? 'field__error' : 'field__hint'}>
          {error ?? hint}
        </span>
      )}
    </div>
  )
}

export const Select = <Id extends string>({ label, value, options, onChange }: { label: string; value: Id; options: { id: Id; label: string }[]; onChange: (id: Id) => void }) => {
  const id = useId()
  return (
    <div className="field">
      <label htmlFor={id} className="field__label">
        {label}
      </label>
      <select id={id} className="input" value={value} onChange={(event) => onChange(event.target.value as Id)}>
        {options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  )
}

export const Chip = ({ children, tone = 'plain', onRemove, active, onClick }: { children: ReactNode; tone?: 'plain' | 'signal' | 'core' | 'warn' | 'alarm' | 'ok'; onRemove?: () => void; active?: boolean; onClick?: () => void }) =>
  onClick ? (
    <button type="button" className={`chip chip--${tone}`} aria-pressed={active} onClick={onClick}>
      {children}
    </button>
  ) : (
    <span className={`chip chip--${tone}`}>
      {children}
      {onRemove && (
        <button type="button" className="chip__x" aria-label="Убрать" onClick={onRemove}>
          <Icon name="close" size={12} />
        </button>
      )}
    </span>
  )

/** The 12px hexagon with one bright segment running round it: the inline loader of buttons and fields. */
export const HexSpinner = () => (
  <svg className="hex-spinner" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
    <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="2" />
    <path className="hex-spinner__run" d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z" fill="none" stroke="currentColor" strokeWidth="2" pathLength="60" strokeDasharray="10 50" />
  </svg>
)

/** A row of cells that fill as the steps of a long task pass, with the step's name and an honest time left. */
export const HexProgress = ({ steps, done, current, left }: { steps: number; done: number; current?: string; left?: string }) => (
  <div className="hex-progress" role="progressbar" aria-valuemin={0} aria-valuemax={steps} aria-valuenow={done} aria-valuetext={current}>
    <span className="hex-progress__cells" aria-hidden="true">
      {Array.from({ length: steps }, (_, index) => (
        <svg key={index} viewBox="0 0 24 24" width="14" height="14" data-state={index < done ? 'done' : index === done ? 'now' : 'todo'}>
          <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z" />
        </svg>
      ))}
    </span>
    <span className="hex-progress__text">
      {done}/{steps}
      {current && <> · {current}</>}
      {left && <span className="hex-progress__left"> · {left}</span>}
    </span>
  </div>
)

/**
 * The loading rules: nothing for the first 300 ms, and once shown, at least 500 ms on screen, so a quick
 * answer never flashes a loader. Past 3 s a reason appears.
 */
export const useLoaderTiming = (loading: boolean) => {
  const [shown, setShown] = useState(false)
  const [slow, setSlow] = useState(false)
  const shownAt = useRef(0)
  useEffect(() => {
    if (loading) {
      const show = window.setTimeout(() => {
        shownAt.current = performance.now()
        setShown(true)
      }, 300)
      const late = window.setTimeout(() => setSlow(true), 3000)
      return () => {
        window.clearTimeout(show)
        window.clearTimeout(late)
      }
    }
    setSlow(false)
    if (!shownAt.current) return
    const rest = Math.max(0, 500 - (performance.now() - shownAt.current))
    const hide = window.setTimeout(() => {
      shownAt.current = 0
      setShown(false)
    }, rest)
    return () => window.clearTimeout(hide)
  }, [loading])
  return { shown: loading ? shown : shown, slow }
}

export type PanelStatus =
  | { kind: 'loading'; lines?: number }
  | { kind: 'empty'; text: ReactNode; action?: ReactNode }
  | { kind: 'error'; text: ReactNode; detail?: string; retry?: () => void }
  | { kind: 'ready' }
  | { kind: 'stale'; at: string }
  | { kind: 'partial'; missing: ReactNode }

/** The six states every block draws: loading, data, empty, error, stale, partial. */
export const StateBlock = ({ status, children }: { status: PanelStatus; children?: ReactNode }) => {
  switch (status.kind) {
    case 'loading':
      return (
        <div className="state state--loading" aria-busy="true" aria-label="Загружается">
          {Array.from({ length: status.lines ?? 3 }, (_, index) => (
            <span key={index} className="skeleton-bar" style={{ width: `${88 - index * 17}%` }} />
          ))}
        </div>
      )
    case 'empty':
      return (
        <div className="state state--empty">
          <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true">
            <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z" fill="none" stroke="currentColor" strokeWidth="1.25" />
          </svg>
          <p>{status.text}</p>
          {status.action}
        </div>
      )
    case 'error':
      return (
        <div className="state state--error" role="alert">
          <p>{status.text}</p>
          {status.retry && (
            <Button kind="secondary" onClick={status.retry}>
              Повторить
            </Button>
          )}
          {status.detail && (
            <details>
              <summary>Технические детали</summary>
              <pre className="mono">{status.detail}</pre>
            </details>
          )}
        </div>
      )
    case 'stale':
      return (
        <div className="state state--stale">
          <span className="stale-mark">данные на {status.at}</span>
          <div className="state__dim">{children}</div>
        </div>
      )
    case 'partial':
      return (
        <div className="state state--partial">
          {children}
          <p className="partial-mark">Не пришло: {status.missing}</p>
        </div>
      )
    default:
      return <>{children}</>
  }
}

/** Long ids are cut in the middle (cell-0508…4f2a); the whole one is in the tooltip, with a copy button. */
export const MiddleId = ({ id, keep = 6 }: { id: string; keep?: number }) => (
  <span className="mid-id mono" title={id}>
    {id.length > keep * 2 + 1 ? `${id.slice(0, keep)}…${id.slice(-4)}` : id}
    <CopyButton text={id} label="Скопировать" />
  </span>
)

/** Copying turns the icon into a tick for a second; no toast. */
export const CopyButton = ({ text, label = 'Скопировать' }: { text: string; label?: string }) => {
  const [done, setDone] = useState(false)
  return (
    <button
      type="button"
      className="copy-btn"
      aria-label={done ? 'Скопировано' : label}
      title={done ? 'Скопировано' : label}
      onClick={(event) => {
        event.stopPropagation()
        void navigator.clipboard?.writeText(text).catch(() => undefined)
        playSound('copy')
        setDone(true)
        window.setTimeout(() => setDone(false), 1000)
      }}
    >
      <Icon name={done ? 'check' : 'copy'} size={14} />
    </button>
  )
}

const relative = new Intl.RelativeTimeFormat('ru', { numeric: 'auto' })
const exact = new Intl.DateTimeFormat('ru', { dateStyle: 'medium', timeStyle: 'medium' })

/** «2 мин назад», with the exact time on hover. */
export const Ago = ({ at, now = Date.now() }: { at: number; now?: number }) => {
  const seconds = Math.round((at - now) / 1000)
  const abs = Math.abs(seconds)
  const text =
    abs < 45
      ? 'только что'
      : abs < 3600
        ? relative.format(Math.round(seconds / 60), 'minute')
        : abs < 86400
          ? relative.format(Math.round(seconds / 3600), 'hour')
          : relative.format(Math.round(seconds / 86400), 'day')
  return (
    <time dateTime={new Date(at).toISOString()} title={exact.format(at)}>
      {text}
    </time>
  )
}

export const compact = (value: number) => new Intl.NumberFormat('ru', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
export const money = (value: number) => new Intl.NumberFormat('ru', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 }).format(value)

/** A list of label and value pairs, the way a datasheet reads. */
export const Facts = ({ items }: { items: [ReactNode, ReactNode][] }) => (
  <dl className="facts-list">
    {items.map(([term, detail], index) => (
      <div key={index}>
        <dt>{term}</dt>
        <dd>{detail}</dd>
      </div>
    ))}
  </dl>
)

/** Steps of a wizard or setup as hexagons down the left that fill as they are passed. */
export const HexSteps = ({ steps, current, onPick }: { steps: string[]; current: number; onPick?: (index: number) => void }) => (
  <ol className="hex-steps">
    {steps.map((step, index) => (
      <li key={step} data-state={index < current ? 'done' : index === current ? 'now' : 'todo'} aria-current={index === current ? 'step' : undefined}>
        <button type="button" disabled={!onPick || index > current} onClick={() => onPick?.(index)}>
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
            <path d="M12 2.8 20 7.4v9.2L12 21.2 4 16.6V7.4Z" />
          </svg>
          <span>{step}</span>
        </button>
      </li>
    ))}
  </ol>
)
