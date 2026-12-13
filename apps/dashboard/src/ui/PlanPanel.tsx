import { useRef } from 'react'
import { useHiveStore } from '../state/hiveStore'
import type { QuorumCheckState, QuorumPlan } from '@hive/contracts'
import { CHECK_LABEL, CHECK_STATE_LABEL } from './labels'

const STATUS_TEXT: Record<QuorumPlan['status'], string> = {
  voting: 'Собирает кворум',
  approved: 'Принят кворумом',
  rejected: 'Отклонён',
}

export const CheckIcon = ({ state }: { state: QuorumCheckState }) => (
  <svg className={`check-icon check-icon--${state}`} viewBox="0 0 16 16" aria-hidden="true">
    <path d="M8 1.5 13.6 4.75v6.5L8 14.5 2.4 11.25v-6.5Z" fill="none" stroke="currentColor" strokeWidth="1.2" />
    {state === 'passed' && <path d="M5.2 8.2 7.2 10.1 10.9 6" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />}
    {state === 'failed' && <path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />}
    {state === 'running' && <circle cx="8" cy="8" r="1.8" fill="currentColor" />}
  </svg>
)

/**
 * The queen writes the score, the quorum decides (5): a plan is shown with its independent
 * checks (and, for a class C plan, a person's confirmation) and goes onto the bus only when all pass.
 */
export const PlanCard = ({ plan }: { plan: QuorumPlan }) => {
  const passed = plan.checks.filter((check) => check.state === 'passed').length
  return (
    <div className="plan-card">
      <header className="plan-panel__head">
        <span className="caption">План матки</span>
        <span className={`plan-status plan-status--${plan.status}`}>{STATUS_TEXT[plan.status]}</span>
      </header>
      <h3 className="plan-panel__title">
        <span className="arrive" key={plan.title}>{plan.title}</span>
      </h3>
      {plan.reason && <p className="plan-panel__reason">{plan.reason}</p>}

      {/* Cross-inhibition (4): the competing plan is shown until the stop signal silences it. */}
      {plan.rival && (
        <div className="rival" data-state={plan.rival.state}>
          <span className="caption">Конкурирующий план</span>
          <p className="rival__title">{plan.rival.title}</p>
          <span className="rival__state">{plan.rival.state === 'stopped' ? 'остановлен стоп-сигналом' : 'тоже собирает кворум'}</span>
        </div>
      )}

      <ol className="checks">
        {plan.checks.map((check) => (
          <li key={check.key} className={`check check--${check.state}`}>
            <CheckIcon state={check.state} />
            <span>{CHECK_LABEL[check.key]}</span>
            <span className="check__state">{CHECK_STATE_LABEL[check.state]}</span>
          </li>
        ))}
      </ol>

      <footer className="quorum">
        <span className="quorum__bar" aria-hidden="true">
          {plan.checks.map((check) => (
            <i key={check.key} data-state={check.state} />
          ))}
        </span>
        <span className="caption">
          Кворум: {passed} из {plan.checks.length} проверок
        </span>
      </footer>
    </div>
  )
}

/** The current plan, or the last one while none is on the table. */
export const useLatestPlan = () => {
  const plan = useHiveStore((state) => state.hive.plan)
  const last = useRef<QuorumPlan | null>(null)
  if (plan) last.current = plan
  return { plan: plan ?? last.current, current: !!plan }
}
