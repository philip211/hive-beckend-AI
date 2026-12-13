import { useRef, useState } from 'react'
import { PROJECTS, SECURITY } from '../../demo/demo'
import { appName, fileName, keyKind, useApps } from '../../stream/apps'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { Ago, Button, CopyButton, DataTable, DemoBadge, Page, PageHeader, Panel } from '../kit/kit'
import { BREAKER_LABEL, THREAT_LABEL } from '../labels'
import { playSound } from '../shell/sound'

const HOLD_MS = 1000

/**
 * A kill switch under a guard cover: the first click lifts the cover, then holding for a second throws
 * it. It cannot be hit by accident. The hold vibrates more and more on a phone.
 */
const KillSwitch = ({ name, detail, on, onThrow }: { name: string; detail: string; on: boolean; onThrow: (on: boolean) => void }) => {
  const [open, setOpen] = useState(false)
  const [holding, setHolding] = useState(false)
  const timer = useRef(0)

  const startHold = () => {
    setHolding(true)
    navigator.vibrate?.([30, 60, 50, 60, 80])
    timer.current = window.setTimeout(() => {
      setHolding(false)
      setOpen(false)
      onThrow(!on)
      playSound(on ? 'toggleOff' : 'toggleOn', true)
    }, HOLD_MS)
  }
  const stopHold = () => {
    window.clearTimeout(timer.current)
    setHolding(false)
  }

  return (
    <div className="kill-switch" data-on={on} data-open={open}>
      <div className="kill-switch__text">
        <span className="kill-switch__name">{name}</span>
        <span className="muted">{detail}</span>
        <span className={on ? 'text-alarm' : 'muted'}>{on ? 'включён' : 'выключен'}</span>
      </div>
      <div className="kill-switch__body">
        {!open ? (
          <button type="button" className="kill-switch__cover" onClick={() => setOpen(true)} aria-label={`Поднять крышку: ${name}`}>
            <span>Поднять крышку</span>
          </button>
        ) : (
          <>
            <button
              type="button"
              className="kill-switch__lever"
              data-holding={holding}
              aria-label={`Удерживайте секунду, чтобы ${on ? 'выключить' : 'включить'}: ${name}`}
              onPointerDown={startHold}
              onPointerUp={stopHold}
              onPointerLeave={stopHold}
              onKeyDown={(event) => (event.key === ' ' || event.key === 'Enter') && !event.repeat && startHold()}
              onKeyUp={stopHold}
            >
              <span className="kill-switch__fill" />
              <span>Удерживайте 1 с</span>
            </button>
            <button type="button" className="btn btn--quiet" onClick={() => setOpen(false)}>
              Закрыть крышку
            </button>
          </>
        )}
      </div>
    </div>
  )
}

/** Security: the threat level and what it switches on, the guard's triggers, every key, who opened what, the kill switches. */
/** A fresh publishable key in the format the entrance accepts: pk_live_ and 20 random letters and digits. */
const newPublishableKey = () => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  const bytes = crypto.getRandomValues(new Uint8Array(20))
  return `pk_live_${Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('')}`
}

/**
 * The real keys from hive.config.yaml. Keys change in the file, not here: the panel says how and makes a
 * fresh key to paste, so a rotation never depends on this page being right.
 */
const ConfigKeysPanel = () => {
  const { report } = useApps()
  const [fresh, setFresh] = useState<string | null>(null)
  if (!report) return null
  const rows = report.apps.flatMap((app) => app.publishableKeys.map((key) => ({ key, project: appName(app), origins: app.origins.length })))
  return (
    <Panel title="Ключи приложений" aside={<span className="mono muted" title={report.path}>{fileName(report.path)}</span>}>
      <DataTable
        label="Ключи приложений"
        rows={rows}
        rowKey={(row) => row.key}
        columns={[
          { key: 'project', label: 'Проект', render: (row) => row.project, sort: (row) => row.project },
          { key: 'kind', label: 'Тип', render: (row) => <span className={`key-kind key-kind--${keyKind(row.key)}`}>{keyKind(row.key) === 'live' ? 'боевой' : 'тестовый'}</span> },
          { key: 'key', label: 'Ключ', render: (row) => <span className="mono">{row.key}</span> },
          { key: 'origins', label: 'Адресов', numeric: true, render: (row) => row.origins || <span className="text-warn">0</span>, sort: (row) => row.origins },
        ]}
      />
      <p className="muted">
        Смена ключа без простоя: добавьте новый в <span className="mono">publishableKeys</span>, выпустите фронтенды с ним, потом удалите старый. Отзыв — удалить ключ из файла.
      </p>
      <div className="actions-row">
        <Button kind="secondary" icon="key" onClick={() => setFresh(newPublishableKey())}>
          Сделать новый ключ
        </Button>
        {fresh && (
          <>
            <span className="mono">{fresh}</span>
            <CopyButton text={fresh} label="Скопировать новый ключ" />
          </>
        )}
      </div>
    </Panel>
  )
}

export const SecurityPage = () => {
  const { report } = useApps()
  const threat = useHiveStore((state) => state.hive.threat)
  const breakers = useHiveStore((state) => state.hive.breakers)
  const notify = useConsole((state) => state.notify)
  const [thrown, setThrown] = useState<Record<string, boolean>>({})
  const keys = Object.values(PROJECTS).flatMap((project) => project.keys.map((key) => ({ ...key, project: project.name })))

  return (
    <Page>
      <PageHeader
        title="Безопасность"
        lead={report ? 'Уровень угрозы, зависимости и ключи — настоящие; журнал доступа и срабатывания стража — демо.' : 'Уровень угрозы и состояние зависимостей — живые; ключи, журнал доступа и срабатывания стража — демо.'}
      />
      <div className="grid grid--2">
        <Panel title="Уровень угрозы" cut>
          <div className={`threat threat--${threat}`}>
            <span className="threat__level">{threat}</span>
            <span className="threat__scale" aria-hidden="true">
              {[0, 1, 2, 3].map((level) => (
                <i key={level} data-on={level <= threat} />
              ))}
            </span>
            <span>{THREAT_LABEL[threat]}</span>
          </div>
          <p className="threat__now">{SECURITY.levels[threat]}</p>
          <h3 className="panel__subtitle">
            Срабатывания стража <DemoBadge what="срабатывания" />
          </h3>
          <ul className="trigger-list">
            {SECURITY.triggers.map((trigger) => (
              <li key={trigger.at}>
                <span className="mono muted">
                  <Ago at={trigger.at} />
                </span>
                <b>{trigger.rule}</b>
                <span className="muted">{trigger.detail}</span>
              </li>
            ))}
          </ul>
        </Panel>
        <Panel title="Внешние зависимости">
          <DataTable
            label="Брейкеры внешних зависимостей"
            rows={breakers}
            rowKey={(row) => row.name}
            columns={[
              { key: 'name', label: 'Зависимость', render: (row) => <span className="mono">{row.name}</span> },
              { key: 'state', label: 'Брейкер', render: (row) => <span className={row.state === 'open' ? 'text-alarm' : row.state === 'half-open' ? 'text-warn' : undefined}>{BREAKER_LABEL[row.state]}</span> },
              { key: 'fallback', label: 'Запасной путь', render: (row) => <span className="muted">{row.fallback}</span> },
            ]}
          />
        </Panel>
      </div>
      {report ? <ConfigKeysPanel /> : (
      <Panel title={<>Ключи приложений <DemoBadge what="ключи" /></>}>
        <DataTable
          label="Ключи приложений"
          rows={keys}
          rowKey={(row) => row.id}
          columns={[
            { key: 'project', label: 'Проект', render: (row) => row.project, sort: (row) => row.project },
            { key: 'kind', label: 'Тип', render: (row) => <span className={`key-kind key-kind--${row.kind === 'pk_live' ? 'live' : 'test'}`}>{row.kind === 'pk_live' ? 'боевой' : 'тестовый'}</span> },
            { key: 'id', label: 'Ключ', render: (row) => <span className="mono">{row.id}</span> },
            { key: 'used', label: 'Использован', numeric: true, render: (row) => (row.lastUsedMinutes < 1 ? 'сейчас' : `${Math.round(row.lastUsedMinutes / 60)} ч назад`), sort: (row) => -row.lastUsedMinutes },
            {
              key: 'actions',
              label: '',
              render: (row) => (
                <span className="row-actions">
                  <Button kind="quiet" onClick={() => notify({ tone: 'info', text: `Демо: новый ключ для ${row.project} выпущен, старый работает ещё 24 часа.` })}>
                    Сменить
                  </Button>
                  <Button kind="quiet" onClick={() => notify({ tone: 'warn', text: `Демо: ключ ${row.id} отозван. Фронтенды с ним получат отказ.`, undo: () => notify({ tone: 'info', text: 'Отзыв отменён' }) })}>
                    Отозвать
                  </Button>
                </span>
              ),
            },
          ]}
        />
      </Panel>
      )}
      <div className="grid grid--2">
        <Panel title={<>Журнал доступа людей <DemoBadge what="журнал доступа" /></>}>
          <ul className="trigger-list">
            {SECURITY.access.map((entry) => (
              <li key={entry.at}>
                <span className="mono muted">
                  <Ago at={entry.at} />
                </span>
                <b>{entry.who}</b>
                <span className={entry.what.includes('персональные') ? 'text-warn' : 'muted'}>{entry.what}</span>
              </li>
            ))}
          </ul>
        </Panel>
        <Panel title={<>Рубильники <DemoBadge what="рубильники ничего не отключают" /></>} className="panel--breakers">
          {SECURITY.breakers.map((breaker) => (
            <KillSwitch
              key={breaker.id}
              name={breaker.name}
              detail={breaker.detail}
              on={!!thrown[breaker.id]}
              onThrow={(on) => {
                setThrown({ ...thrown, [breaker.id]: on })
                notify({ tone: on ? 'alarm' : 'ok', text: `${breaker.name}: ${on ? 'включён' : 'выключен'} (демо)` })
              }}
            />
          ))}
        </Panel>
      </div>
    </Page>
  )
}
