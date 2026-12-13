import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import { useNow } from './hooks'
import { BREAKER_LABEL, LADDER_LABEL, LADDER_STEPS, THREAT_LABEL } from './labels'
import { SkeletonLines } from './Skeleton'

const Queen = () => {
  const { queen, beat } = useHiveStore(useShallow((state) => ({ queen: state.hive.queen, beat: state.pulses.heartbeat })))
  const now = useNow()

  if (queen.state === 'silent') {
    return (
      <dd className="now__value now__value--warn">
        <i className="queen-dot queen-dot--silent" aria-hidden="true" />
        Молчит {Math.max(1, Math.round((now - queen.lastHeartbeatAt) / 1000))} с, соты работают сами
      </dd>
    )
  }
  if (queen.state === 'electing') {
    return (
      <dd className="now__value now__value--warn">
        <i className="queen-dot queen-dot--electing" aria-hidden="true" />
        Выборы среди {queen.candidates?.length ?? 0} кандидатов
      </dd>
    )
  }
  return (
    <dd className="now__value">
      {/* Re-keyed on every heartbeat so the dot pulses with it. */}
      <i key={beat} className="queen-dot queen-dot--beat" aria-hidden="true" />
      {queen.leader} на связи{queen.mind === 'library' && ', модель выключена, планы из библиотеки'}
    </dd>
  )
}

/** Circuit breakers (4): quiet while all are closed, named when one cuts its path. */
const Breakers = () => {
  const breakers = useHiveStore((state) => state.hive.breakers)
  const tripped = breakers.filter((breaker) => breaker.state !== 'closed')
  if (!tripped.length) {
    return <dd className="now__value">{breakers.length ? `все ${breakers.length} замкнуты` : 'нет данных'}</dd>
  }
  return (
    <dd className="now__value now__value--stack">
      {tripped.map((breaker) => (
        <span key={breaker.name} className={breaker.state === 'open' ? 'now__alert' : 'now__value--warn'}>
          {breaker.name} {BREAKER_LABEL[breaker.state]}
          {breaker.state === 'open' ? `, работаем через ${breaker.fallback}` : ''}
        </span>
      ))}
    </dd>
  )
}

/** Hive-wide state: the queen (10), the season (7), the threat level (8), the homeostasis ladder (6), breakers (4). */
export const HiveNow = () => {
  const { mode, threat, ladder } = useHiveStore(
    useShallow((state) => ({ mode: state.hive.mode, threat: state.hive.threat, ladder: state.hive.ladder })),
  )
  // Until the first snapshot the store holds defaults; shown, they would read as «спокойно», «SLO в норме».
  const loaded = useHiveStore((state) => Object.keys(state.cells).length > 0)

  if (!loaded) {
    return (
      <section className="now" aria-label="Улей сейчас">
        <SkeletonLines widths={['70%', '82%', '58%', '64%', '50%']} label="Состояние улья загружается" />
      </section>
    )
  }

  return (
    <section className="now" aria-label="Улей сейчас">
      <dl>
        <div className="now__row">
          <dt>Матка</dt>
          <Queen />
        </div>

        <div className="now__row">
          <dt>Сезон</dt>
          <dd className={`now__value ${mode === 'winter' ? 'now__value--cold' : ''}`}>
            {mode === 'winter' ? 'Зима: работает только ядро' : 'Лето: полное разделение труда'}
          </dd>
        </div>

        <div className="now__row">
          <dt>Угроза</dt>
          <dd className="now__value">
            <span className="meter" data-level={threat} aria-hidden="true">
              {[1, 2, 3].map((level) => (
                <i key={level} data-on={threat >= level} />
              ))}
            </span>
            <span className={threat >= 2 ? 'now__alert' : undefined}>{THREAT_LABEL[threat]}</span>
          </dd>
        </div>

        <div className="now__row">
          <dt>Гомеостаз</dt>
          <dd className="now__value now__value--stack">
            <span className="ladder" aria-hidden="true">
              {LADDER_STEPS.map((step, i) => (
                <i key={step} data-on={ladder > i} title={step} />
              ))}
            </span>
            <span>{LADDER_LABEL[ladder]}</span>
          </dd>
        </div>

        <div className="now__row">
          <dt>Брейкеры</dt>
          <Breakers />
        </div>
      </dl>
    </section>
  )
}
