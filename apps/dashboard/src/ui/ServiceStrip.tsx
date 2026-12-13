import { useMemo } from 'react'
import { BACKUPS, UPDATES } from '../demo/demo'
import type { Screen } from '../state/screens'
import { useDisplayedCells } from '../state/displayClock'
import { go } from './ScreenNav'
import { countCells } from './totals'

type Item = { screen: Screen; label: string; value: string; tone?: 'alarm' | 'warn'; demo?: boolean }

/**
 * The hive's services in one glance under the vitals: failing cells come from the stream (threat is in the lines above),
 * backups and updates from demo data until their services report. Each line opens its screen.
 */
export const ServiceStrip = () => {
  const cells = useDisplayedCells()
  const failing = useMemo(() => countCells(Object.values(cells)).failing, [cells])
  const items: Item[] = [
    { screen: 'groups', label: 'Ошибки', value: failing ? `${failing} в ошибке или на карантине` : 'нет', tone: failing ? 'alarm' : undefined },
    { screen: 'backups', label: 'Бэкап', value: `${BACKUPS.lastAgeMinutes} мин назад, проверен`, demo: true },
    { screen: 'updates', label: 'Обновление', value: UPDATES.available ? `доступна ${UPDATES.available.version}` : `${UPDATES.current}, актуально`, demo: true },
  ]
  return (
    <section className="service-strip" aria-label="Службы улья">
      <ul>
        {items.map((item) => (
          <li key={item.label}>
            <button type="button" onClick={() => go(item.screen)} data-tone={item.tone}>
              <span className="service-strip__label">{item.label}</span>
              <span className="service-strip__value">{item.value}</span>
              {item.demo && <span className="service-strip__demo" title="Демо-данные: служба ещё не подключена">демо</span>}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
