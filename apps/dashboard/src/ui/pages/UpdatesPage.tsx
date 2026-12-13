import { useEffect, useRef, useState } from 'react'
import { UPDATES } from '../../demo/demo'
import { useConsole } from '../../state/console'
import { Button, Chip, DataTable, Facts, Page, PageHeader, Panel, Select } from '../kit/kit'
import { playSound } from '../shell/sound'

type Run = { step: number; rolledBack: boolean } | null

/**
 * Updates: the available version in plain words, its risk and the preflight check; during an update the
 * steps run down a vertical scale with «Откатить» on every one of them; then the history with reasons.
 */
export const UpdatesPage = () => {
  const notify = useConsole((state) => state.notify)
  const [run, setRun] = useState<Run>(null)
  const [channel, setChannel] = useState(UPDATES.channel)
  const [scheduled, setScheduled] = useState(false)
  const timer = useRef(0)
  const release = UPDATES.available
  const steps = UPDATES.steps

  useEffect(() => () => window.clearInterval(timer.current), [])

  const start = () => {
    setRun({ step: 0, rolledBack: false })
    timer.current = window.setInterval(() => {
      setRun((current) => {
        if (!current || current.rolledBack) return current
        const next = current.step + 1
        if (next >= steps.length) {
          window.clearInterval(timer.current)
          playSound('ok')
          notify({ tone: 'ok', text: `Демо: улей обновлён до ${release.version}. Все волны прошли без роста ошибок.` })
        } else if (next >= 3) playSound('wave')
        return { ...current, step: next }
      })
    }, 1400)
  }

  const rollBack = () => {
    window.clearInterval(timer.current)
    setRun((current) => (current ? { ...current, rolledBack: true } : current))
    notify({ tone: 'warn', text: `Откат к ${UPDATES.current}: соты возвращаются на прежнюю версию тем же порядком.` })
  }

  const done = run && !run.rolledBack && run.step >= steps.length

  return (
    <Page>
      <PageHeader title="Обновления" demo="версии, проверки и история" lead={`Сейчас ${UPDATES.current}, канал ${channel === 'stable' ? 'stable' : 'beta'}. Окно обслуживания ${UPDATES.window}.`} />
      <div className="grid grid--2">
        <Panel title={`Доступна ${release.version}`} aside={<Chip tone={release.risk === 'низкий' ? 'ok' : 'warn'}>риск {release.risk}</Chip>} cut>
          <ul className="notes">
            {release.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
          <Facts items={[['Простой', release.downtime ? 'нужен' : 'не нужен'], ['Вышла', release.date]]} />
          <h3 className="panel__subtitle">Предполётная проверка</h3>
          <ul className="preflight">
            {UPDATES.preflight.map((item) => (
              <li key={item.check}>
                <span className="text-ok" aria-hidden="true">
                  ✓
                </span>
                <span>{item.check}</span>
                <span className="muted">{item.result}</span>
              </li>
            ))}
          </ul>
          {!run && (
            <div className="actions-row">
              <Button kind="primary" onClick={start}>
                Обновить сейчас
              </Button>
              <Button
                onClick={() => {
                  setScheduled(true)
                  notify({ tone: 'info', text: `Обновление назначено на окно ${UPDATES.window}`, undo: () => setScheduled(false) })
                }}
                disabled={scheduled}
              >
                {scheduled ? `Назначено на ${UPDATES.window.split('–')[0]}` : `В окно в ${UPDATES.window.split('–')[0]}`}
              </Button>
            </div>
          )}
        </Panel>

        <Panel title="Ход обновления">
          {!run ? (
            <p className="muted">Обновление идёт волнами: снимок, миграции, канарейка на одной соте, затем 10%, 50% и все соты. На каждом шаге можно откатить.</p>
          ) : (
            <>
              <ol className="vsteps">
                {steps.map((step, index) => {
                  const state = run.rolledBack && index >= run.step ? 'stopped' : index < run.step ? 'done' : index === run.step && !done ? 'now' : done ? 'done' : 'todo'
                  return (
                    <li key={step} data-state={state}>
                      <span className="vsteps__mark" aria-hidden="true" />
                      <span>{step}</span>
                      {state === 'now' && <span className="muted">идёт</span>}
                      {state === 'stopped' && <span className="text-warn">откачено</span>}
                    </li>
                  )
                })}
              </ol>
              {!done && !run.rolledBack && (
                <Button kind="danger" onClick={rollBack}>
                  Откатить
                </Button>
              )}
              {(done || run.rolledBack) && (
                <Button kind="quiet" onClick={() => setRun(null)}>
                  Закрыть
                </Button>
              )}
            </>
          )}
        </Panel>
      </div>

      <div className="grid grid--2">
        <Panel title="История">
          <DataTable
            label="История обновлений"
            rows={UPDATES.history}
            rowKey={(row) => `${row.version}-${row.date}`}
            columns={[
              { key: 'version', label: 'Версия', render: (row) => <span className="mono">{row.version}</span> },
              { key: 'date', label: 'Дата', render: (row) => row.date, sort: (row) => row.date },
              { key: 'outcome', label: 'Итог', render: (row) => <span className={row.outcome === 'откачено' ? 'text-warn' : undefined}>{row.outcome}</span> },
              { key: 'reason', label: 'Причина', render: (row) => <span className="muted">{row.reason ?? '—'}</span> },
            ]}
          />
        </Panel>
        <Panel title="Политика">
          <Select
            label="Канал"
            value={channel}
            options={[
              { id: 'stable', label: 'stable — проверенные версии' },
              { id: 'beta', label: 'beta — раньше, с риском' },
            ]}
            onChange={(id) => {
              setChannel(id)
              notify({ tone: 'info', text: `Канал обновлений: ${id}` })
            }}
          />
          <Facts
            items={[
              ['Автоматически', 'исправления безопасности в окно обслуживания'],
              ['Остальное', 'после вашего решения'],
              ['Откат', 'сам, если канарейка или волна поднимет ошибки выше нормы'],
            ]}
          />
        </Panel>
      </div>
    </Page>
  )
}
