import { APIARY } from '../../demo/demo'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { Button, Chip, Page, PageHeader } from '../kit/kit'
import { go } from '../ScreenNav'
import { playSound } from '../shell/sound'

/** A hive as a mini-sphere: a ring of cells coloured by health round the warm core. */
const HiveMark = ({ healthy, total, alarms }: { healthy: number; total: number; alarms: number }) => {
  const dots = 24
  const lit = Math.round((healthy / Math.max(1, total)) * dots)
  return (
    <svg className="hive-mark" viewBox="0 0 64 64" width="64" height="64" aria-hidden="true">
      {Array.from({ length: dots }, (_, index) => {
        const angle = (index / dots) * Math.PI * 2
        return <circle key={index} cx={32 + Math.cos(angle) * 24} cy={32 + Math.sin(angle) * 24} r="2.4" className={index < lit ? 'hive-mark__ok' : alarms ? 'hive-mark__bad' : 'hive-mark__off'} />
      })}
      <circle cx="32" cy="32" r="7" className="hive-mark__core" />
    </svg>
  )
}

/** All hives on one screen; a click switches the console to that hive. */
export const ApiaryPage = () => {
  const notify = useConsole((state) => state.notify)
  const cells = useHiveStore((state) => state.order.length)
  return (
    <Page>
      <PageHeader
        title="Пасека"
        demo="другие ульи"
        lead="Все ваши ульи. Основной — тот, что открыт сейчас, с живыми данными."
        actions={
          <>
            <Button onClick={() => notify({ tone: 'info', text: 'Демо: обновление всех ульев до 1.1.0 назначено в их окна обслуживания.' })}>Обновить все</Button>
            <Button
              onClick={() => {
                playSound('ok')
                notify({ tone: 'ok', text: 'Демо: проверка бэкапов запущена в 4 ульях, итог придёт уведомлением.' })
              }}
            >
              Проверить бэкапы
            </Button>
          </>
        }
      />
      <ul className="apiary">
        {APIARY.map((hive) => {
          const total = hive.current ? cells || hive.cells : hive.cells
          const stale = hive.backupMinutes > 60 * 12
          return (
            <li key={hive.name}>
              <button
                type="button"
                className="apiary__hive"
                data-current={hive.current}
                onClick={() => (hive.current ? go('overview') : notify({ tone: 'info', text: `Демо: переключение на улей «${hive.name}». В пасеке из своих ульев консоль перелетит к нему.` }))}
              >
                <HiveMark healthy={hive.healthy} total={hive.cells} alarms={hive.alarms} />
                <span className="apiary__name">
                  {hive.name}
                  {hive.current && <Chip tone="signal">открыт</Chip>}
                </span>
                <span className="apiary__meta">
                  <span>{hive.environment}</span>
                  <span className="mono">{hive.version}</span>
                </span>
                <span className="apiary__stats">
                  <span>{total} сот</span>
                  <span className={hive.alarms ? 'text-alarm' : 'muted'}>{hive.alarms ? `${hive.alarms} тревога` : 'тревог нет'}</span>
                  <span className={stale ? 'text-warn' : 'muted'}>бэкап {hive.backupMinutes < 60 ? `${hive.backupMinutes} мин` : `${Math.round(hive.backupMinutes / 60)} ч`} назад</span>
                </span>
              </button>
            </li>
          )
        })}
      </ul>
    </Page>
  )
}
