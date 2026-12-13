import type { StorageChange } from '@hive/contracts'
import { useHiveStore } from '../state/hiveStore'
import { Empty } from './Empty'
import { formatAgo, plural } from './format'
import { useNow } from './hooks'
import { CHECK_STATE_LABEL, FORECAST_SOURCE_LABEL, STORAGE_CHECK_LABEL, STORAGE_STATUS_LABEL } from './labels'
import { CheckIcon } from './PlanPanel'
import { forecastLines } from './storage'

const CHANGES: [string, string, string] = ['изменение', 'изменения', 'изменений']

/** The class says how much autonomy the hive had: A and B it applies itself, C waits for a person. */
const RISK_HINT = { A: 'улей применяет сам, с автооткатом', B: 'улей применяет сам после проверки на копии', C: 'решает человек' } as const

export const StorageChangeItem = ({ change, now }: { change: StorageChange; now: number }) => {
  const lines = forecastLines(change)
  const source = change.forecast[0]?.source
  return (
    <li className="storage-change" data-status={change.status}>
      <details>
        <summary>
          <span className="storage-change__risk" title={RISK_HINT[change.risk]}>
            {change.risk}
          </span>
          <span className="storage-change__title">{change.title}</span>
          <span className="storage-change__status">{STORAGE_STATUS_LABEL[change.status]}</span>
          <span className="storage-change__meta">
            {change.app}.{change.cell} · {formatAgo(change.proposedAt, now)}
          </span>
        </summary>

        <dl className="storage-change__forecast">
          {lines.map((line) => (
            <div key={line.key}>
              <dt>{line.label}</dt>
              <dd>
                {line.forecast}
                {line.measured && <span className="storage-change__measured">измерено {line.measured}</span>}
              </dd>
            </div>
          ))}
        </dl>
        {source && <p className="storage-change__source">Прогноз: {FORECAST_SOURCE_LABEL[source]}</p>}

        <p className="storage-change__explanation">{change.explanation}</p>
        <ol className="checks storage-change__checks">
          {change.checks.map((check) => (
            <li key={check.key} className={`check check--${check.state}`}>
              <CheckIcon state={check.state} />
              <span>{STORAGE_CHECK_LABEL[check.key]}</span>
              <span className="check__state">{check.key === 'human' && check.state === 'running' ? 'ждёт' : CHECK_STATE_LABEL[check.state]}</span>
            </li>
          ))}
        </ol>
      </details>
    </li>
  )
}

/**
 * Storage evolution (ADR-0009): every change the hive proposed to how the apps keep their data, newest
 * first, with its class, its checks, its forecast and, once applied, what was measured.
 */
export const StorageView = () => {
  const changes = useHiveStore((state) => state.hive.storage)
  const now = useNow()
  const list = changes ?? []

  return (
    <>
      <header className="journal__head">
        <h2 className="section-title">
          Эволюция хранилища
          {list.length > 0 && (
            <span className="section-title__hint">
              {list.length} {plural(list.length, CHANGES)}
            </span>
          )}
        </h2>
        <p className="storage__lead">
          Одна база, Postgres. Улей меняет не базу, а то, как ею пользуются, и доказывает каждое изменение цифрами. Чем труднее
          откатить, тем меньше он решает сам.
        </p>
      </header>
      <div className="journal__scroll">
        {list.length ? (
          <ol className="storage">
            {list.map((change) => (
              <StorageChangeItem key={change.id} change={change} now={now} />
            ))}
          </ol>
        ) : (
          <Empty className="inspector__empty">
            {changes
              ? 'Пока менять нечего: запросы укладываются в норму. Предложения появятся, когда улей увидит горячие или медленные места.'
              : 'Этот поток не сообщает об эволюции хранилища.'}
          </Empty>
        )}
      </div>
    </>
  )
}
