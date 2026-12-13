import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { StorageChange } from '@hive/contracts'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { useNow } from '../hooks'
import { Button, Chip, DataTable, Page, PageHeader, Panel, StateBlock } from '../kit/kit'
import { eventSentence } from '../labels'
import { PlanCard } from '../PlanPanel'
import { StorageChangeItem } from '../StorageView'
import { waitingStorage } from '../storage'
import { playSound } from '../shell/sound'
import { useDecide } from './decide'

type HistoryRow = { key: string; at: number; title: string; how: 'сам' | 'человек' | 'отклонён' | 'откачен'; risk: string }

const RISK_TEXT = { A: 'A · сам, с автооткатом', B: 'B · сам после копии', C: 'C · решает человек' } as const

/**
 * Plans: what waits for a decision on top, everything decided below. A storage change of class C and a
 * queen's plan held for the human check both wait here; the history shows who decided each one.
 */
export const PlansPage = () => {
  const { plan, storage, events, cells } = useHiveStore(
    useShallow((state) => ({ plan: state.hive.plan, storage: state.hive.storage, events: state.events, cells: state.cells })),
  )
  const confirm = useConsole((state) => state.confirmIrreversible)
  const notify = useConsole((state) => state.notify)
  const decide = useDecide()
  const now = useNow()

  const waiting = waitingStorage(storage)
  const planWaits = plan?.status === 'voting' && plan.checks.some((check) => check.key === 'human' && check.state === 'running')
  const voting = plan?.status === 'voting'

  const history = useMemo<HistoryRow[]>(() => {
    const fromEvents = events
      .filter((event) => event.kind === 'plan-approved' || event.kind === 'plan-rejected' || event.kind === 'promoted')
      .map<HistoryRow>((event) => ({
        key: `e-${event.key}`,
        at: event.at,
        title: eventSentence(event, cells),
        how: event.kind === 'plan-rejected' ? 'отклонён' : 'сам',
        risk: event.kind === 'promoted' ? 'B' : 'A',
      }))
    const fromStorage = (storage ?? [])
      .filter((change) => change.status !== 'waiting' && change.status !== 'checking' && change.status !== 'advised')
      .map<HistoryRow>((change) => ({
        key: `s-${change.id}`,
        at: change.decidedAt ?? change.proposedAt,
        title: change.title,
        how: change.status === 'rolled-back' ? 'откачен' : change.status === 'rejected' ? 'отклонён' : change.risk === 'C' ? 'человек' : 'сам',
        risk: change.risk,
      }))
    return [...fromEvents, ...fromStorage].sort((a, b) => b.at - a.at)
  }, [events, storage, cells])

  const decided = history.filter((row) => row.how === 'сам' || row.how === 'человек')
  const selfShare = decided.length ? Math.round((decided.filter((row) => row.how === 'сам').length / decided.length) * 100) : null

  const accept = (change: StorageChange) => {
    const run = () => {
      decide.storage(change.id, 'approve')
      playSound('ok')
      notify({ tone: 'ok', text: `Принято: ${change.title}` })
    }
    // Class C cannot be undone after it runs: the one place the console asks before acting.
    confirm({
      title: `Принять: ${change.title}`,
      changes: change.explanation,
      lost: 'Старую раскладку данных нельзя вернуть кнопкой: откат — это новая миграция, а не отмена.',
      snapshot: 'Снимок базы приложения делается перед применением и хранится 30 дней.',
      name: change.cell,
      action: 'Принять план',
      onConfirm: run,
    })
  }

  return (
    <Page>
      <PageHeader
        title="Планы"
        lead="Наверху то, что ждёт вашего решения. Классы A и B улей применяет сам, класс C ждёт человека."
        actions={selfShare !== null && <Chip tone="signal">{selfShare}% решений улей принял сам за эту сессию</Chip>}
      />
      <Panel title="Ждут решения" aside={<span className="muted">{waiting.length + (planWaits ? 1 : 0)}</span>}>
        {!waiting.length && !voting ? (
          <StateBlock status={{ kind: 'empty', text: 'Ничего не ждёт решения. Планы, которым нужен человек, появятся здесь и в строке состояния.' }} />
        ) : (
          <div className="decision-list">
            {voting && plan && (
              <article className="decision">
                <PlanCard plan={plan} />
                {planWaits ? (
                  <div className="decision__actions">
                    <Button kind="primary" onClick={() => decide.plan(plan.id, 'approve')}>
                      Принять
                    </Button>
                    <Button kind="secondary" onClick={() => notify({ tone: 'info', text: 'Моделирование: улей прогоняет план на записи последних суток. В демо результат совпадает с прогнозом плана.' })}>
                      Смоделировать
                    </Button>
                    <Button kind="quiet" onClick={() => decide.plan(plan.id, 'reject')}>
                      Отклонить
                    </Button>
                  </div>
                ) : (
                  <p className="decision__note">Машинные проверки ещё идут: решать нечего, пока они не закончатся.</p>
                )}
              </article>
            )}
            {waiting.map((change) => (
              <article key={change.id} className="decision">
                <ul className="storage">
                  <StorageChangeItem change={change} now={now} />
                </ul>
                <div className="decision__actions">
                  <span className="decision__risk">{RISK_TEXT[change.risk]}</span>
                  <Button kind="primary" onClick={() => accept(change)}>
                    Принять
                  </Button>
                  <Button kind="secondary" onClick={() => notify({ tone: 'info', text: `Моделирование «${change.title}»: прогноз из правила подтверждён на копии за вчера.` })}>
                    Смоделировать
                  </Button>
                  <Button kind="quiet" onClick={() => decide.storage(change.id, 'reject')}>
                    Отклонить
                  </Button>
                </div>
              </article>
            ))}
          </div>
        )}
      </Panel>
      <Panel title="История" aside={<span className="muted">{history.length}</span>}>
        <DataTable
          label="История планов"
          rows={history}
          rowKey={(row) => row.key}
          initialSort={{ key: 'at', descending: true }}
          empty={<StateBlock status={{ kind: 'empty', text: 'Решений пока не было. Принятые, отклонённые и откаченные планы появятся здесь.' }} />}
          columns={[
            { key: 'at', label: 'Когда', render: (row) => <span className="mono">{new Date(row.at).toLocaleTimeString('ru')}</span>, sort: (row) => row.at, width: '110px' },
            { key: 'title', label: 'План', render: (row) => row.title },
            { key: 'risk', label: 'Класс', render: (row) => row.risk, sort: (row) => row.risk, width: '70px' },
            {
              key: 'how',
              label: 'Решение',
              render: (row) => <span className={`decided decided--${row.how === 'сам' ? 'self' : row.how === 'человек' ? 'human' : 'no'}`}>{row.how === 'сам' ? 'принят сам' : row.how === 'человек' ? 'принят человеком' : row.how}</span>,
              sort: (row) => row.how,
              width: '170px',
            },
          ]}
        />
      </Panel>
    </Page>
  )
}
