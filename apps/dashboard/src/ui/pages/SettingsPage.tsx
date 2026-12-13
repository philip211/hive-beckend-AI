import { PROTOCOL_VERSION } from '@hive/contracts'
import { PEOPLE } from '../../demo/demo'
import { useConsole, type Prefs } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { Icon, type IconName } from '../kit/icons'
import { Button, DataTable, DemoBadge, Facts, Field, Page, PageHeader, Panel, SavedMark, Toggle } from '../kit/kit'
import { rangeFill } from '../shell/motion'
import { playSound, type SoundName } from '../shell/sound'

type Section = 'hive' | 'people' | 'notify' | 'view' | 'sound' | 'keys'
const SECTIONS: { id: Section; label: string; icon: IconName }[] = [
  { id: 'hive', label: 'Улей', icon: 'overview' },
  { id: 'people', label: 'Люди и роли', icon: 'user' },
  { id: 'notify', label: 'Уведомления', icon: 'bell' },
  { id: 'view', label: 'Вид', icon: 'groups' },
  { id: 'sound', label: 'Звук', icon: 'sound' },
  { id: 'keys', label: 'Горячие клавиши', icon: 'keyboard' },
]

const BUILD = `${PROTOCOL_VERSION}+${__BUILD_DATE__}`

/** The whole set, in the order a session meets it: interface, then events, then alarms. */
const SOUND_SAMPLES: { name: SoundName; label: string; group: 'Интерфейс' | 'События' | 'Тревоги' }[] = [
  { name: 'click', label: 'Нажатие', group: 'Интерфейс' },
  { name: 'nav', label: 'Другой экран', group: 'Интерфейс' },
  { name: 'toggleOn', label: 'Включено', group: 'Интерфейс' },
  { name: 'toggleOff', label: 'Выключено', group: 'Интерфейс' },
  { name: 'paletteOpen', label: 'Поиск', group: 'Интерфейс' },
  { name: 'select', label: 'Сота выбрана', group: 'Интерфейс' },
  { name: 'copy', label: 'Скопировано', group: 'Интерфейс' },
  { name: 'boot', label: 'Связь с ульём', group: 'События' },
  { name: 'ok', label: 'Проверка пройдена', group: 'События' },
  { name: 'notify', label: 'Уведомление', group: 'События' },
  { name: 'plan', label: 'План ждёт', group: 'События' },
  { name: 'warn', label: 'Внимание', group: 'События' },
  { name: 'error', label: 'Не получилось', group: 'События' },
  { name: 'tremble', label: 'Тремор', group: 'Тревоги' },
  { name: 'alarm', label: 'Тревога', group: 'Тревоги' },
  { name: 'resolve', label: 'Всё восстановилось', group: 'Тревоги' },
  { name: 'birth', label: 'Рождение улья', group: 'События' },
]

/** Settings apply at once, no Save button: a short «Сохранено» appears next to the field that changed. */
export const SettingsPage = () => {
  const param = useHiveStore((state) => state.param)
  const setScreen = useHiveStore((state) => state.setScreen)
  const section: Section = SECTIONS.some((item) => item.id === param) ? (param as Section) : 'hive'
  const { prefs, setPrefs, setup, setSetup, setHotkeysOpen } = useConsole()
  const cells = useHiveStore((state) => state.order.length)
  const set = <Key extends keyof Prefs>(key: Key, value: Prefs[Key], field: string = key) => setPrefs({ [key]: value } as Partial<Prefs>, field)

  return (
    <Page>
      <PageHeader title="Настройки" />
      <div className="settings">
        <nav className="settings__nav" aria-label="Разделы настроек">
          {SECTIONS.map((item) => (
            <button key={item.id} type="button" aria-current={item.id === section ? 'page' : undefined} onClick={() => setScreen('settings', undefined, item.id)}>
              <Icon name={item.icon} size={16} />
              {item.label}
            </button>
          ))}
        </nav>
        <div className="settings__body">
          {section === 'hive' && (
            <Panel title="Улей">
              <Field label="Имя улья" value={setup.hive?.name ?? 'Улей'} onChange={(name) => setSetup({ hive: { name, timezone: setup.hive?.timezone ?? 'Europe/Moscow', language: 'ru' } })} />
              <Facts
                items={[
                  ['Часовой пояс', setup.hive?.timezone ?? 'Europe/Moscow'],
                  ['Возраст', <>Улей работает 214 дней · 2,1 млрд запросов · 0 потерь данных <DemoBadge what="возраст и счётчики" /></>],
                  ['Сейчас', `${cells} сот`],
                ]}
              />
              <Button onClick={() => setScreen('setup-admin')}>Пройти первый запуск заново</Button>
            </Panel>
          )}
          {section === 'people' && (
            <Panel title={<>Люди и роли <DemoBadge what="люди" /></>} aside={<Button kind="secondary" icon="plus">Пригласить</Button>}>
              <DataTable
                label="Люди"
                rows={PEOPLE}
                rowKey={(row) => row.email}
                columns={[
                  { key: 'name', label: 'Имя', render: (row) => row.name },
                  { key: 'role', label: 'Роль', render: (row) => row.role },
                  { key: 'passkey', label: 'Вход', render: (row) => (row.passkey ? 'passkey' : <span className="text-warn">только пароль</span>) },
                  { key: 'seen', label: 'Был', render: (row) => <span className="muted">{row.lastSeen}</span> },
                ]}
              />
            </Panel>
          )}
          {section === 'notify' && (
            <Panel title="Уведомления">
              <Toggle label="Telegram" hint="утренняя сводка, тревоги, кнопки «Принять · Отклонить · Открыть»" checked={prefs.notify.telegram} onChange={(on) => set('notify', { ...prefs.notify, telegram: on }, 'notify-telegram')} id="notify-telegram" />
              <Toggle label="Почта" hint="тревоги и еженедельный отчёт" checked={prefs.notify.email} onChange={(on) => set('notify', { ...prefs.notify, email: on }, 'notify-email')} id="notify-email" />
              <Toggle label="Браузер" hint="тревоги, пока консоль открыта в фоне" checked={prefs.notify.browser} onChange={(on) => set('notify', { ...prefs.notify, browser: on }, 'notify-browser')} id="notify-browser" />
              <div className="inline-fields">
                <Field label="Тихие часы с" value={prefs.notify.quietFrom} mono onChange={(quietFrom) => set('notify', { ...prefs.notify, quietFrom }, 'quiet')} validate={(value) => (/^\d{2}:\d{2}$/.test(value) ? null : 'Время в виде 23:00')} />
                <Field label="до" value={prefs.notify.quietTo} mono onChange={(quietTo) => set('notify', { ...prefs.notify, quietTo }, 'quiet')} validate={(value) => (/^\d{2}:\d{2}$/.test(value) ? null : 'Время в виде 08:00')} />
                <SavedMark field="quiet" />
              </div>
              <p className="muted">В тихие часы приходят только тревоги.</p>
            </Panel>
          )}
          {section === 'view' && (
            <Panel title="Вид">
              <Toggle label="Плотный режим" hint="строки таблиц 28 px вместо 32" checked={prefs.density === 'compact'} onChange={(on) => set('density', on ? 'compact' : 'normal')} id="density" />
              <Toggle label="Движение" hint="полёты камеры, пульсации и вращение сферы" checked={prefs.motion} onChange={(on) => set('motion', on)} id="motion" />
              <Toggle label="2D вместо сферы" hint="соты шестиугольниками по группам, без 3D: легче для слабых машин" checked={prefs.flat} onChange={(on) => set('flat', on)} id="flat" />
              <Toggle label="Режим разработчика" hint="идентификаторы, сырой JSON и код за каждым действием" checked={prefs.developer} onChange={(on) => set('developer', on)} id="developer" />
              <div className="field">
                <label className="field__label" htmlFor="font-scale">
                  Размер шрифта · {prefs.fontScale}%
                </label>
                <span className="toggle-row__side">
                  <input id="font-scale" type="range" min={100} max={150} step={10} value={prefs.fontScale} style={rangeFill(prefs.fontScale, 100, 150)} onChange={(event) => set('fontScale', Number(event.target.value), 'font-scale')} />
                  <SavedMark field="font-scale" />
                </span>
              </div>
            </Panel>
          )}
          {section === 'sound' && (
            <Panel title="Звук" aside={<span className="muted">один инструмент, одна тональность: стеклянный маллет в ля мажоре</span>}>
              <div className="field">
                <label className="field__label" htmlFor="volume">
                  Громкость · {Math.round(prefs.sound.master * 100)}%
                </label>
                <span className="toggle-row__side">
                  <input id="volume" type="range" min={0} max={1} step={0.1} value={prefs.sound.master} style={rangeFill(prefs.sound.master, 0, 1)} onChange={(event) => set('sound', { ...prefs.sound, master: Number(event.target.value) }, 'volume')} />
                  <SavedMark field="volume" />
                </span>
              </div>
              <Toggle label="Интерфейс" hint="нажатия, переключатели, открытие соты" checked={prefs.sound.ui} onChange={(on) => set('sound', { ...prefs.sound, ui: on }, 'sound-ui')} id="sound-ui" />
              <Toggle label="События" hint="проверка пройдена, план ждёт, волна обновления" checked={prefs.sound.events} onChange={(on) => set('sound', { ...prefs.sound, events: on }, 'sound-events')} id="sound-events" />
              <Toggle label="Тревоги" hint="ошибка, карантин, рост угрозы, тремор" checked={prefs.sound.alarms} onChange={(on) => set('sound', { ...prefs.sound, alarms: on }, 'sound-alarms')} id="sound-alarms" />
              <Toggle label="Фоновый гул" hint="живёт вместе с нагрузкой: плотнее в пик, расстраивается при треморе" checked={prefs.sound.hum} onChange={(on) => set('sound', { ...prefs.sound, hum: on }, 'sound-hum')} id="sound-hum" />
              <h3 className="panel__subtitle">Прослушать</h3>
              {(['Интерфейс', 'События', 'Тревоги'] as const).map((group) => (
                <div key={group} className="sound-samples">
                  <span className="sound-samples__group">{group}</span>
                  <div className="sound-samples__list">
                    {SOUND_SAMPLES.filter((sample) => sample.group === group).map((sample) => (
                      <Button key={sample.name} kind="quiet" icon="play" onClick={() => playSound(sample.name, true)}>
                        {sample.label}
                      </Button>
                    ))}
                  </div>
                </div>
              ))}
              <p className="muted">Каждый звук дублируется на экране: ничего не сообщается только звуком.</p>
            </Panel>
          )}
          {section === 'keys' && (
            <Panel title="Горячие клавиши">
              <p>
                G и буква раздела — переход, Ctrl K — поиск и команды, ? — полный список, Esc — назад.
              </p>
              <Button onClick={() => setHotkeysOpen(true)}>Открыть список</Button>
            </Panel>
          )}
          <p className="serial">сборка {BUILD}</p>
        </div>
      </div>
    </Page>
  )
}
