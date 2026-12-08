import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import type { AppFloor } from '@hive/contracts'
import { formatAgo, formatInteger, formatPercent, plural } from './format'
import { useAnimatedNumber, useNow } from './hooks'

const INSTANCES: [string, string, string] = ['экземпляр', 'экземпляра', 'экземпляров']

const AppRow = ({ app, leads }: { app: AppFloor; leads: boolean }) => {
  const instances = useAnimatedNumber(app.instances, 700)
  return (
    <li className="floor__app" data-leads={leads} data-own={!!app.ownHive}>
      <span className="floor__name">{app.name}</span>
      {app.ownHive ? (
        <span className="floor__own">свой улей</span>
      ) : (
        <span className="floor__dance" role="img" aria-label={`Длина танца ${formatPercent(app.dance)}`}>
          <i style={{ transform: `scaleX(${app.dance})` }} />
        </span>
      )}
      <span className="floor__count">{formatInteger(instances)}</span>
    </li>
  )
}

/**
 * The dance floor (2): apps advertise value per unit of latency, and free instances
 * go to the longest dance. Each recruitment shows up here and as honey arcs on the sphere.
 */
export const DanceFloor = () => {
  const { apps, swarm, lastDance, cells } = useHiveStore(
    useShallow((state) => ({ apps: state.hive.apps, swarm: state.hive.swarm, lastDance: state.dances[0], cells: state.cells })),
  )
  const now = useNow()
  if (!apps.length) return null

  const dancing = apps.filter((app) => !app.ownHive)
  const leader = dancing.length > 1 ? dancing.reduce((best, app) => (app.dance > best.dance ? app : best)).name : null
  const dancer = lastDance ? cells[lastDance.from] : undefined
  const hint = swarm?.stage === 'migrating' ? 'идёт роение' : 'экземпляры идут к длинному танцу'

  return (
    <section className="floor" aria-labelledby="floor-title">
      <h2 id="floor-title" className="section-title">
        Танцпол
        <span className="section-title__hint">{hint}</span>
      </h2>
      <ul>
        {apps.map((app) => (
          <AppRow key={app.name} app={app} leads={app.name === leader} />
        ))}
      </ul>
      {lastDance && dancer && (
        <p className="floor__last">
          <b>{dancer.name}</b> позвала {lastDance.to.length} {plural(lastDance.to.length, INSTANCES)} в {lastDance.app}
          <time>{formatAgo(Date.now() - (performance.now() - lastDance.at), now)}</time>
        </p>
      )}
    </section>
  )
}
