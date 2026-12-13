import { useState } from 'react'
import type { BackupPoint, BackupState } from '@hive/contracts'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { formatBytes, plural } from '../format'
import { Ago, Button, CopyButton, DataTable, Facts, HexSpinner, Page, PageHeader, Panel, Value } from '../kit/kit'
import { rangeFill } from '../shell/motion'

/**
 * Backups of the live hive (slice 3), from the keeper's state. The same page as the demo, with real
 * numbers: how fresh the stored log is, the last restore drill, what is stored and since when; the time
 * machine runs from the earliest restorable moment to now and restores a copy on a port of its own.
 * Replacing the live data is never done from here: the console cannot stop the database it reads, so it
 * hands over the exact CLI command instead.
 */

const BUSY: Record<NonNullable<BackupState['busy']>, string> = {
  backup: 'Делаю бэкап базы…',
  drill: 'Проверяю восстановление: поднимаю копию и сверяю с ульем…',
  copy: 'Готовлю копию…',
  files: 'Сохраняю данные шины и конфигурацию…',
}

const day = (at: number) => new Date(at).toLocaleString('ru', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })

/** The base backup a moment is restored from: the newest that finished before it. */
const baseFor = (points: BackupPoint[], target: number) => [...points].filter((point) => point.at <= target).sort((a, b) => b.at - a.at)[0] ?? null

export const BackupsLive = ({ state }: { state: BackupState }) => {
  const control = useHiveStore((store) => store.control)
  const notify = useConsole((store) => store.notify)
  const confirm = useConsole((store) => store.confirmIrreversible)
  const now = state.at
  const earliest = state.earliestRestore
  const spanMinutes = earliest ? Math.max(1, Math.floor((now - earliest) / 60_000)) : 0
  const [minutesBack, setMinutesBack] = useState(0)
  const back = Math.min(minutesBack, spanMinutes)
  const moment = now - back * 60_000
  const base = baseFor(state.points, moment)
  const last = state.points.at(-1)
  const drill = state.drills[0]

  const send = (action: 'backup' | 'drill' | 'copy' | 'drop-copy', target?: number) => {
    if (!control) {
      notify({ tone: 'warn', text: 'Этот поток не принимает команд из консоли: откройте консоль своего улья с правом управления.' })
      return
    }
    control(target === undefined ? { type: 'backup', action } : { type: 'backup', action, target })
    const said = { backup: 'Бэкап поставлен в очередь', drill: 'Проверка восстановления поставлена в очередь', copy: 'Копия заказана', 'drop-copy': 'Копия будет удалена' }[action]
    notify({ tone: 'info', text: said })
  }

  const replaceCommand = `npm run hive -- backup restore --to ${new Date(moment).toISOString()}`

  return (
    <Page>
      <PageHeader title="Бэкапы" lead="Бэкап считается, только если из него проверенно восстанавливались. Проверка идёт сама раз в неделю." />
      {state.problem && (
        <div className="error-state" role="alert">
          {state.problem}
        </div>
      )}
      {state.busy && (
        <p className="busy-line" aria-live="polite">
          <HexSpinner /> {BUSY[state.busy]}
        </p>
      )}
      <div className="grid grid--3">
        <div className={`readout${state.walFailures > 0 ? ' readout--alarm' : ''}`}>
          <span className="readout__label">Последний бэкап</span>
          {last ? <Value value={<Ago at={last.at} now={now} />} size="lg" /> : <Value value="ещё нет" size="lg" />}
          <span className="muted">
            {state.walLagSeconds > 0 ? `журнал отстаёт на ${state.walLagSeconds} с` : 'журнал изменений в хранилище'}
            {state.walFailures > 0 ? ` · ${state.walFailures} ${plural(state.walFailures, ['сбой', 'сбоя', 'сбоев'])} отправки` : ''}
          </span>
        </div>
        <div className={`readout${drill?.result === 'failed' ? ' readout--alarm' : ''}`}>
          <span className="readout__label">Проверка восстановления</span>
          <Value value={drill ? (drill.result === 'ok' ? 'пройдена' : 'провалена') : 'ещё не было'} size="lg" />
          <span className="muted">
            {drill ? (
              <>
                <Ago at={drill.at} now={now} /> · {Math.max(1, Math.round(drill.seconds))} с
              </>
            ) : state.nextDrillAt ? (
              `первая — ${day(state.nextDrillAt)}`
            ) : (
              'после первого бэкапа'
            )}
          </span>
        </div>
        <div className="readout">
          <span className="readout__label">Хранение</span>
          <Value value={formatBytes(state.storedBytes)} size="lg" />
          <span className="muted">
            {state.points.length} {plural(state.points.length, ['бэкап', 'бэкапа', 'бэкапов'])}
            {earliest ? ` · с ${new Date(earliest).toLocaleDateString('ru')}` : ''}
          </span>
        </div>
      </div>

      <Panel title="Машина времени" cut>
        {earliest ? (
          <>
            <div className="time-machine">
              <div className="time-machine__scale" role="group" aria-label="Базовые бэкапы">
                {state.points.map((point) => (
                  <button
                    key={point.name}
                    type="button"
                    className="time-machine__mark"
                    style={{ left: `${100 - (((now - point.at) / 60_000) / spanMinutes) * 100}%` }}
                    aria-label={`Перейти к бэкапу ${day(point.at)}`}
                    onClick={() => setMinutesBack(Math.max(0, Math.floor((now - point.at) / 60_000)))}
                  >
                    <span>
                      {point.kind === 'full' ? 'полный' : 'дельта'} · {day(point.at)}
                    </span>
                  </button>
                ))}
              </div>
              <input
                className="time-machine__range"
                type="range"
                min={0}
                max={spanMinutes}
                step={1}
                value={spanMinutes - back}
                style={rangeFill(spanMinutes - back, 0, spanMinutes)}
                aria-label="Момент восстановления"
                aria-valuetext={new Date(moment).toLocaleString('ru')}
                onChange={(event) => setMinutesBack(spanMinutes - Number(event.target.value))}
              />
              <div className="time-machine__ends">
                <span>{new Date(earliest).toLocaleString('ru', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
                <span>сейчас</span>
              </div>
            </div>
            <Facts
              items={[
                ['Момент', <span className="mono">{new Date(moment).toLocaleString('ru')}</span>],
                ['Объём', 'улей целиком: все базы'],
                ['Базовый бэкап', base ? <span className="mono">{`${base.kind === 'full' ? 'полный' : 'дельта'} · ${day(base.at)} · ${formatBytes(base.sizeBytes)}`}</span> : '—'],
                ['Журнал', back === 0 ? 'до последнего сегмента в хранилище' : `накатывается до ${new Date(moment).toLocaleTimeString('ru')}`],
              ]}
            />
            <CopyCard state={state} onDrop={() => send('drop-copy')} />
            <div className="actions-row">
              <Button kind="primary" disabled={!!state.busy || state.copy?.state === 'starting'} onClick={() => send('copy', back === 0 ? Date.now() : moment)}>
                Восстановить в копию
              </Button>
              <Button
                kind="danger"
                onClick={() =>
                  confirm({
                    title: 'Заменить боевые данные',
                    changes: `Все базы станут такими, какими были ${new Date(moment).toLocaleString('ru')}.`,
                    lost: back === 0 ? 'Ничего: момент — сейчас.' : `Всё, что записано после этого момента (${back} мин), пропадёт из боевой базы.`,
                    snapshot: 'Перед заменой CLI делает свежий бэкап: из него можно вернуться так же.',
                    name: 'улей',
                    action: 'Показать команду',
                    onConfirm: () =>
                      notify({
                        tone: 'warn',
                        sticky: true,
                        text: `Замена делается на сервере, консоль не останавливает базу, которую читает. Выполните: ${replaceCommand}`,
                      }),
                  })
                }
              >
                Заменить боевые данные
              </Button>
            </div>
          </>
        ) : (
          <p className="muted">Первый бэкап ещё не сделан: машина времени откроется после него.</p>
        )}
      </Panel>

      <div className="grid grid--2">
        <Panel title="Проверки восстановления" aside={<Button kind="quiet" disabled={!!state.busy || !last} onClick={() => send('drill')}>Проверить сейчас</Button>}>
          {state.drills.length ? (
            <DataTable
              label="Проверки восстановления"
              rows={state.drills}
              rowKey={(row) => row.id}
              initialSort={{ key: 'at', descending: true }}
              columns={[
                { key: 'at', label: 'Когда', render: (row) => <Ago at={row.at} now={now} />, sort: (row) => row.at, width: '120px' },
                { key: 'by', label: 'Кто', render: (row) => <span className="muted">{row.by}</span> },
                { key: 'result', label: 'Итог', render: (row) => <span className={row.result === 'ok' ? 'text-ok' : 'text-alarm'}>{row.result === 'ok' ? 'восстановлено' : 'провал'}</span>, sort: (row) => row.result },
                {
                  key: 'note',
                  label: 'Подробно',
                  render: (row) => (
                    <span className="muted" title={row.checks.map((check) => `${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`).join('\n')}>
                      {row.note}
                    </span>
                  ),
                },
              ]}
            />
          ) : (
            <p className="muted">Проверок ещё не было{state.nextDrillAt ? `: первая — ${day(state.nextDrillAt)}` : ''}.</p>
          )}
        </Panel>
        <Panel title="Хранилище" aside={<Button kind="quiet" disabled={!!state.busy} onClick={() => send('backup')}>Бэкап сейчас</Button>}>
          <Facts
            items={[
              ['Где', state.provider],
              ['Бакет', <span className="mono">{state.bucket}</span>],
              ['Шифрование', state.encryption],
              ['База', `журнал непрерывно, базовый бэкап раз в сутки; хранятся ${state.keepFull} ${plural(state.keepFull, ['полная цепочка', 'полные цепочки', 'полных цепочек'])}`],
              ['Файлы', state.files ? <>{state.files.paths.join(', ')} · {state.files.lastAt ? <Ago at={state.files.lastAt} now={now} /> : 'ещё нет'} · {formatBytes(state.files.sizeBytes)}</> : 'ещё не сохранялись'],
              ['Следующий бэкап', state.nextBackupAt ? day(state.nextBackupAt) : '—'],
              ['Следующая проверка', state.nextDrillAt ? day(state.nextDrillAt) : '—'],
            ]}
          />
        </Panel>
      </div>
    </Page>
  )
}

/** The point-in-time copy, while there is one: being restored, ready with its address, or failed. */
const CopyCard = ({ state, onDrop }: { state: BackupState; onDrop: () => void }) => {
  const copy = state.copy
  if (!copy) return null
  const address = copy.note.startsWith('postgres://') ? copy.note.split(' · ')[0] : null
  return (
    <div className={`copy-card copy-card--${copy.state}`} aria-live="polite">
      {copy.state === 'starting' && (
        <p>
          <HexSpinner /> Восстанавливаю копию на {new Date(copy.target).toLocaleString('ru')}: базовый бэкап и журнал до момента…
        </p>
      )}
      {copy.state === 'ready' && (
        <>
          <p>
            Копия на {new Date(copy.target).toLocaleString('ru')} готова. Боевые данные не тронуты.
          </p>
          {address && (
            <p className="copy-card__address">
              <code className="mono">{address}</code>
              <CopyButton text={address} label="Скопировать адрес" />
            </p>
          )}
        </>
      )}
      {copy.state === 'failed' && <p className="text-alarm">Копия не поднялась: {copy.note}</p>}
      {copy.state !== 'starting' && (
        <Button kind="quiet" onClick={onDrop}>
          Убрать копию
        </Button>
      )}
    </div>
  )
}
