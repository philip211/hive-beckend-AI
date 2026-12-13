import { useState } from 'react'
import { BACKUPS } from '../../demo/demo'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { Ago, Button, DataTable, Facts, HexProgress, money, Page, PageHeader, Panel, Tabs, Value } from '../kit/kit'
import { rangeFill } from '../shell/motion'
import { playSound } from '../shell/sound'
import { BackupsLive } from './BackupsLive'

type Scope = 'hive' | 'project' | 'table'
const DAY = 86_400_000

/**
 * Backups: three numbers on top (age, the last restore check, size and cost), then the time machine.
 * «Восстановить в копию» is the main button; replacing live data is secondary, red, and confirmed.
 */
export const BackupsPage = () => {
  const live = useHiveStore((state) => state.hive.backups)
  return live ? <BackupsLive state={live} /> : <DemoBackups />
}

/** Without a keeper (the demo, or a hive that has not run one yet): the same page on made-up numbers. */
const DemoBackups = () => {
  const apps = useHiveStore((state) => state.hive.apps)
  const notify = useConsole((state) => state.notify)
  const confirm = useConsole((state) => state.confirmIrreversible)
  const [scope, setScope] = useState<Scope>('hive')
  const [project, setProject] = useState(apps[0]?.name ?? 'SUSHIPAK-OS')
  const [table, setTable] = useState('orders')
  // The time machine's position: hours back from now, up to the retention window.
  const [hoursBack, setHoursBack] = useState(3)
  const [restoring, setRestoring] = useState<number | null>(null)
  const span = BACKUPS.retentionDays * 24
  const moment = Date.now() - hoursBack * 3_600_000
  const lastCheck = BACKUPS.checks[0]
  const what = scope === 'hive' ? 'улей целиком' : scope === 'project' ? `проект ${project}` : `таблица ${project} · ${table}`

  const restoreToCopy = () => {
    const steps = 4
    setRestoring(0)
    let step = 0
    const timer = window.setInterval(() => {
      step += 1
      setRestoring(step)
      if (step >= steps) {
        window.clearInterval(timer)
        window.setTimeout(() => setRestoring(null), 600)
        playSound('ok')
        notify({ tone: 'ok', text: `Копия готова: ${what} на ${new Date(moment).toLocaleString('ru')}. Боевые данные не тронуты.` })
      }
    }, 900)
  }

  return (
    <Page>
      <PageHeader title="Бэкапы" demo="хранилище, проверки и время восстановления" lead="Бэкап считается, только если из него проверенно восстанавливались. Проверка идёт сама раз в неделю." />
      <div className="grid grid--3">
        <div className="readout">
          <span className="readout__label">Последний бэкап</span>
          <Value value={BACKUPS.lastAgeMinutes} unit="мин назад" size="lg" />
          <span className="muted">журнал изменений отстаёт на {BACKUPS.walLagSeconds} с</span>
        </div>
        <div className={`readout${lastCheck.result === 'failed' ? ' readout--alarm' : ''}`}>
          <span className="readout__label">Проверка восстановления</span>
          <Value value={lastCheck.result === 'ok' ? 'пройдена' : 'провалена'} size="lg" />
          <span className="muted">
            <Ago at={lastCheck.at} /> · {lastCheck.minutes} мин
          </span>
        </div>
        <div className="readout">
          <span className="readout__label">Хранение</span>
          <Value value={BACKUPS.sizeGb.toLocaleString('ru')} unit="ГБ" size="lg" />
          <span className="muted">
            {money(BACKUPS.costPerMonth)} в месяц · {BACKUPS.retentionDays} дней
          </span>
        </div>
      </div>

      <Panel title="Машина времени" cut>
        <Tabs<Scope>
          label="Что восстановить"
          items={[
            { id: 'hive', label: 'Улей' },
            { id: 'project', label: 'Проект' },
            { id: 'table', label: 'Таблица' },
          ]}
          value={scope}
          onChange={setScope}
        />
        {scope !== 'hive' && (
          <div className="inline-fields">
            <label className="field">
              <span className="field__label">Проект</span>
              <select className="input" value={project} onChange={(event) => setProject(event.target.value)}>
                {apps.map((app) => (
                  <option key={app.name}>{app.name}</option>
                ))}
              </select>
            </label>
            {scope === 'table' && (
              <label className="field">
                <span className="field__label">Таблица</span>
                <input className="input mono" value={table} onChange={(event) => setTable(event.target.value)} />
              </label>
            )}
          </div>
        )}
        <div className="time-machine">
          <div className="time-machine__scale" role="group" aria-label="Отметки событий">
            {BACKUPS.marks.map((mark) => {
              const back = (Date.now() - mark.at) / 3_600_000
              return (
                <button key={mark.label} type="button" className="time-machine__mark" style={{ left: `${100 - (back / span) * 100}%` }} aria-label={`Перейти к моменту: ${mark.label}`} onClick={() => setHoursBack(Math.round(back + 0.1))}>
                  <span>{mark.label}</span>
                </button>
              )
            })}
          </div>
          <input
            className="time-machine__range"
            type="range"
            min={0}
            max={span}
            step={1}
            value={span - hoursBack}
            style={rangeFill(span - hoursBack, 0, span)}
            aria-label="Момент восстановления"
            aria-valuetext={new Date(moment).toLocaleString('ru')}
            onChange={(event) => setHoursBack(span - Number(event.target.value))}
          />
          <div className="time-machine__ends">
            <span>{new Date(Date.now() - span * 3_600_000).toLocaleDateString('ru')}</span>
            <span>сейчас</span>
          </div>
        </div>
        <Facts
          items={[
            ['Момент', <span className="mono">{new Date(moment).toLocaleString('ru')}</span>],
            ['Объём', what],
            ['Время на копию', scope === 'hive' ? 'около 12 мин' : scope === 'project' ? 'около 4 мин' : 'около 1 мин'],
          ]}
        />
        {restoring !== null ? (
          <HexProgress steps={4} done={restoring} current={['Нахожу базовый бэкап', 'Накатываю журнал до момента', 'Поднимаю копию', 'Сверяю данные'][Math.min(3, restoring)]} />
        ) : (
          <div className="actions-row">
            <Button kind="primary" onClick={restoreToCopy}>
              Восстановить в копию
            </Button>
            <Button
              kind="danger"
              onClick={() =>
                confirm({
                  title: `Заменить боевые данные: ${what}`,
                  changes: `Данные станут такими, какими были ${new Date(moment).toLocaleString('ru')}.`,
                  lost: `Всё, что записано после этого момента (${hoursBack} ч), пропадёт из боевой базы.`,
                  snapshot: 'Перед заменой делается снимок текущего состояния: из него можно восстановиться так же.',
                  name: scope === 'hive' ? 'улей' : scope === 'project' ? project : table,
                  action: 'Заменить боевые данные',
                  onConfirm: () => notify({ tone: 'warn', text: 'Демо: замена не выполнена, настоящего хранилища нет. В своём улье здесь начнётся восстановление.' }),
                })
              }
            >
              Заменить боевые данные
            </Button>
          </div>
        )}
      </Panel>

      <div className="grid grid--2">
        <Panel title="Проверки восстановления">
          <DataTable
            label="Проверки восстановления"
            rows={BACKUPS.checks}
            rowKey={(row) => String(row.at)}
            initialSort={{ key: 'at', descending: true }}
            columns={[
              { key: 'at', label: 'Когда', render: (row) => <Ago at={row.at} />, sort: (row) => row.at, width: '120px' },
              { key: 'scope', label: 'Что', render: (row) => row.scope },
              { key: 'result', label: 'Итог', render: (row) => <span className={row.result === 'ok' ? 'text-ok' : 'text-alarm'}>{row.result === 'ok' ? 'восстановлено' : 'провал'}</span>, sort: (row) => row.result },
              { key: 'note', label: 'Подробно', render: (row) => <span className="muted">{row.note}</span> },
            ]}
          />
        </Panel>
        <Panel title="Хранилище">
          <Facts
            items={[
              ['Где', BACKUPS.provider],
              ['Бакет', <span className="mono">{BACKUPS.bucket}</span>],
              ['Шифрование', 'ключом из аварийного набора'],
              ['Полный бэкап', 'каждую ночь в 02:00'],
              ['Следующая проверка', new Date(Date.now() + 5 * DAY).toLocaleDateString('ru')],
            ]}
          />
          <Button
            onClick={() => {
              notify({ tone: 'info', text: 'Пробная запись в хранилище: 1 КБ записан и прочитан за 140 мс.' })
              playSound('ok')
            }}
          >
            Проверить хранилище
          </Button>
        </Panel>
      </div>
    </Page>
  )
}
