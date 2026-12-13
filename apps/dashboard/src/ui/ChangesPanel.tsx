import { useState } from 'react'
import type { ChangeItem } from '@hive/contracts'
import { useHiveStore } from '../state/hiveStore'
import { useChanges } from '../stream/changes'
import { STREAM_URL } from '../stream/useHiveStream'
import { baselineText, emptyText, whenText } from './changesText'
import { Empty } from './Empty'
import { SkeletonItems } from './Skeleton'

const PERIODS = [1, 6, 24] as const
type Period = (typeof PERIODS)[number]

/**
 * «Что изменилось»: the deviations from the norm and the events of a period, most important first.
 * A line about a group opens it; a line about one cell opens the cell.
 */
export const ChangesPanel = () => {
  const [hours, setHours] = useState<Period>(6)
  const { report, problem } = useChanges(STREAM_URL, hours)
  const { openGroup, select } = useHiveStore.getState()
  const known = useHiveStore((state) => state.cells)

  const open = (item: ChangeItem) => {
    if (item.cellId && known[item.cellId]) select(item.cellId)
    else if (item.group) openGroup(item.group)
  }

  return (
    <section className="changes" aria-labelledby="changes-title">
      <div className="changes__head">
        <h2 id="changes-title" className="section-title">
          Что изменилось
        </h2>
        <div className="changes__periods" role="group" aria-label="За какой период">
          {PERIODS.map((period) => (
            <button key={period} type="button" aria-pressed={period === hours} onClick={() => setHours(period)}>
              {period} ч
            </button>
          ))}
        </div>
      </div>

      {problem && !report && <p className="changes__note">hive.stream не отдал отчёт ({problem}). Возможно, сервер старше этой версии.</p>}
      {!report && !problem && <SkeletonItems count={3} label="Собираем отчёт" />}

      {report && (
        <>
          {report.items.length === 0 ? (
            <Empty className="attention__calm">{emptyText(report, hours)}</Empty>
          ) : (
            <ul className="attention__list changes__list">
              {report.items.map((item) => {
                const target = (item.cellId && known[item.cellId]) || item.group
                const body = (
                  <>
                    <i aria-hidden="true" />
                    <span className="attention__text">
                      <b>{item.title}</b>
                      <span className="changes__when">{whenText(item, report.generatedAt)}</span>
                      {item.detail && <span>{item.detail}</span>}
                    </span>
                  </>
                )
                return (
                  <li key={item.id}>
                    {target ? (
                      <button type="button" className={`attention__item changes__item attention__item--${item.tone}`} onClick={() => open(item)}>
                        {body}
                      </button>
                    ) : (
                      <div className={`attention__item changes__item changes__item--static attention__item--${item.tone}`}>{body}</div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          <p className="changes__note">{baselineText(report)}</p>
          {problem && <p className="changes__note">Последнее обновление не удалось ({problem}); показан прошлый отчёт.</p>}
        </>
      )}
    </section>
  )
}
