import { useEffect, useMemo, useState } from 'react'
import { PROTOCOL_VERSION } from '@hive/contracts'
import { replayBirth } from '../../hive/birthClock'
import { useConsole, type Autonomy } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { plural } from '../format'
import { Icon } from '../kit/icons'
import { Button, CopyButton, DemoBadge, Field, HexSteps, Select } from '../kit/kit'
import { go } from '../ScreenNav'
import { playSound } from '../shell/sound'

const Mark = ({ size = 40 }: { size?: number }) => (
  <svg className="first-run__mark" viewBox="0 0 32 32" width={size} height={size} aria-hidden="true">
    <path d="M16 2.5 27.7 9.25v13.5L16 29.5 4.3 22.75V9.25Z" fill="none" stroke="currentColor" strokeWidth="1.5" />
    <circle cx="16" cy="16" r="3.4" className="first-run__core" />
  </svg>
)

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** 1. First login: a narrow column on a still, faint comb, and one thing to do: create the administrator. */
export const SetupAdmin = () => {
  const setSetup = useConsole((state) => state.setSetup)
  const admin = useConsole((state) => state.setup.admin)
  const [name, setName] = useState(admin?.name ?? '')
  const [email, setEmail] = useState(admin?.email ?? '')
  const [password, setPassword] = useState(false)
  const [secret, setSecret] = useState('')
  const [tried, setTried] = useState(false)
  const ready = name.trim().length > 0 && EMAIL.test(email) && (!password || secret.length >= 12)

  const create = () => {
    setTried(true)
    if (!ready) return
    // The demo keeps no password and creates no passkey: there is no server here to hold either.
    setSetup({ admin: { name: name.trim(), email: email.trim(), method: password ? 'password' : 'passkey' } })
    playSound('ok')
    go('setup')
  }

  return (
    <main className="first-run" id="main">
      <div className="first-run__column">
        <Mark />
        <h1 className="first-run__title">Создайте администратора улья</h1>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            create()
          }}
        >
          <Field label="Имя" value={name} onChange={setName} autoFocus validate={(value) => (value.trim() ? null : 'Нужно имя: оно будет в журнале доступа')} />
          <Field label="Почта" type="email" value={email} onChange={setEmail} validate={(value) => (EMAIL.test(value) ? null : 'Почта в виде name@example.com')} hint="Сюда придут тревоги и аварийные письма" />
          {password && <Field label="Пароль" type="password" value={secret} onChange={setSecret} validate={(value) => (value.length >= 12 ? null : 'Не короче 12 символов')} hint="Passkey надёжнее: его нельзя украсть фишингом" />}
          {tried && !ready && <p className="field__error">Заполните поля выше: что не так, написано под каждым.</p>}
          <Button kind="primary" type="submit" className="btn--block">
            {password ? 'Создать администратора' : 'Создать passkey'}
          </Button>
          <button type="button" className="link-btn" onClick={() => setPassword(!password)}>
            {password ? 'Использовать passkey' : 'Использовать пароль'}
          </button>
        </form>
        <p className="first-run__note">В демо ключ и пароль не создаются и никуда не отправляются: в своём улье здесь появится системное окно passkey.</p>
      </div>
      <footer className="first-run__foot">
        <span className="mono">{window.location.host}</span>
        <span>улей {PROTOCOL_VERSION}</span>
      </footer>
    </main>
  )
}

const PROVIDERS = ['S3-совместимое', 'Yandex Object Storage', 'Backblaze B2', 'Свой MinIO']
const AUTONOMY: { id: Autonomy; title: string; line: string }[] = [
  { id: 'careful', title: 'Осторожно', line: 'Сам — только класс A. Всё остальное ждёт вас.' },
  { id: 'balanced', title: 'Сбалансированно', line: 'Сам — классы A и B после проверки на копии. Класс C ждёт вас.' },
  { id: 'independent', title: 'Самостоятельно', line: 'Сам — A и B, класс C после канарейки и часа без возражений.' },
]

/** A fresh 256-bit key, shown in groups of four so it can be read aloud and written down. */
const newRecoveryKey = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(20))
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  const text = [...bytes].map((byte) => alphabet[byte % alphabet.length]).join('')
  return text.match(/.{4}/g)!.join('-')
}

/** The emergency kit as a printable page: the hive's passport. Opens the browser's print dialog, which saves to PDF. */
const printKit = (hive: string, key: string) => {
  const page = window.open('', '_blank', 'width=640,height=820')
  if (!page) return
  const date = new Date().toLocaleDateString('ru')
  page.document.write(`<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Аварийный набор · ${hive}</title>
<style>body{font:14px/1.5 system-ui,'Segoe UI',sans-serif;color:#0b1015;margin:48px;max-width:520px}h1{font-weight:500;font-size:20px;margin:0 0 4px}
.key{font:500 20px/1.6 'Cascadia Mono',Consolas,monospace;letter-spacing:.04em;border:1px solid #0b1015;padding:16px;margin:24px 0}
dl{display:grid;grid-template-columns:140px 1fr;gap:4px 16px}dt{color:#555}ol{padding-left:20px}footer{margin-top:40px;color:#555;font-size:12px}</style></head>
<body><h1>Аварийный набор улья</h1><p>Храните на бумаге, отдельно от сервера.</p>
<dl><dt>Улей</dt><dd>${hive}</dd><dt>Адрес</dt><dd>${location.host}</dd><dt>Дата</dt><dd>${date}</dd></dl>
<div class="key">${key}</div>
<ol><li>Поставьте улей на новый сервер установщиком.</li><li>Выберите «Восстановить из бэкапа» и укажите хранилище.</li><li>Введите этот ключ. Без него бэкап не расшифровать.</li></ol>
<footer>Демо: ключ создан в браузере и нигде не хранится.</footer></body></html>`)
  page.document.close()
  page.focus()
  page.print()
}

/** 2. Hive setup: three steps, one question each, with three hexagons down the left that fill as they pass. */
export const SetupHive = () => {
  const { setup, setSetup } = useConsole()
  const [step, setStep] = useState(0)
  const [name, setName] = useState(setup.hive?.name ?? 'Улей')
  const [timezone, setTimezone] = useState(setup.hive?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [provider, setProvider] = useState(setup.backups?.provider ?? PROVIDERS[0])
  const [bucket, setBucket] = useState(setup.backups?.bucket ?? '')
  const [accessKey, setAccessKey] = useState('')
  const [verified, setVerified] = useState(false)
  const [checking, setChecking] = useState(false)
  const [keySaved, setKeySaved] = useState(false)
  const [skipBackups, setSkipBackups] = useState(false)
  const recoveryKey = useMemo(newRecoveryKey, [])
  const [aiKey, setAiKey] = useState('')
  const [autonomy, setAutonomy] = useState<Autonomy>(setup.queen?.autonomy ?? 'balanced')
  const [maintenance, setMaintenance] = useState(setup.queen?.window ?? '03:00')

  const zones = ['Europe/Moscow', 'Europe/Kaliningrad', 'Asia/Yekaterinburg', 'Asia/Novosibirsk', 'Asia/Vladivostok', 'UTC']
  if (!zones.includes(timezone)) zones.unshift(timezone)

  const finish = () => {
    // Access keys and the AI key are never kept by the demo; only whether they were given.
    setSetup({
      hive: { name: name.trim() || 'Улей', timezone, language: 'ru' },
      backups: skipBackups ? { provider: '', bucket: '', verified: false, keySaved: false, skipped: true } : { provider, bucket, verified, keySaved, skipped: false },
      queen: { hasKey: aiKey.trim().length > 0, autonomy, window: maintenance },
    })
    go('birth')
  }

  const backupsReady = skipBackups || (verified && keySaved)

  return (
    <main className="setup" id="main">
      <aside className="setup__side">
        <Mark size={28} />
        <HexSteps steps={['Имя и адрес', 'Бэкапы', 'Матка и политика']} current={step} onPick={setStep} />
        <p className="muted">Любой шаг можно изменить потом в настройках.</p>
      </aside>
      <section className="setup__step" key={step}>
        {step === 0 && (
          <>
            <h1 className="first-run__title">Как назвать улей</h1>
            <Field label="Имя улья" value={name} onChange={setName} autoFocus validate={(value) => (value.trim() ? null : 'Нужно имя: оно будет в строке состояния и письмах')} />
            <Select label="Часовой пояс" value={timezone} options={zones.map((zone) => ({ id: zone, label: zone }))} onChange={setTimezone} />
            <Select label="Язык" value="ru" options={[{ id: 'ru', label: 'Русский' }]} onChange={() => undefined} />
            <p className="setup__check">
              <Icon name="check" size={16} /> Адрес <span className="mono">{window.location.host}</span> проверен установщиком
            </p>
            <div className="actions-row">
              <Button kind="primary" onClick={() => setStep(1)} disabled={!name.trim()}>
                Дальше
              </Button>
            </div>
          </>
        )}
        {step === 1 && (
          <>
            <h1 className="first-run__title">Куда складывать бэкапы</h1>
            <div className="tiles" role="radiogroup" aria-label="Хранилище">
              {PROVIDERS.map((item) => (
                <button key={item} type="button" role="radio" aria-checked={provider === item} className="tile-choice" onClick={() => (setProvider(item), setVerified(false))}>
                  {item}
                </button>
              ))}
            </div>
            <div className="inline-fields">
              <Field label="Бакет" value={bucket} onChange={(value) => (setBucket(value), setVerified(false))} mono validate={(value) => (/^[a-z0-9][a-z0-9.-]{2,62}$/.test(value) ? null : 'Строчные латинские буквы, цифры, точка и дефис, от 3 символов')} />
              <Field label="Ключ доступа" value={accessKey} onChange={(value) => (setAccessKey(value), setVerified(false))} mono type="password" hint="В демо не сохраняется" />
            </div>
            <div className="actions-row">
              <Button
                busy={checking}
                disabled={!bucket}
                onClick={() => {
                  setChecking(true)
                  window.setTimeout(() => {
                    setChecking(false)
                    setVerified(true)
                    playSound('ok')
                  }, 900)
                }}
              >
                Проверить
              </Button>
              {verified && (
                <span className="text-ok">
                  <Icon name="check" size={16} /> Пробная запись прошла (демо)
                </span>
              )}
            </div>
            {verified && (
              <div className="kit">
                <h2 className="panel__title">Аварийный набор</h2>
                <p className="muted">Ключ шифрования бэкапов. Без него бэкап не расшифровать никому. Сохраните его не на этом сервере.</p>
                <p className="kit__key mono">{recoveryKey}</p>
                <div className="actions-row">
                  <Button icon="download" onClick={() => printKit(name, recoveryKey)}>
                    Скачать PDF
                  </Button>
                  <CopyButton text={recoveryKey} label="Скопировать ключ" />
                </div>
                <label className="check-row">
                  <input type="checkbox" checked={keySaved} onChange={(event) => setKeySaved(event.target.checked)} />
                  Я сохранил ключ
                </label>
              </div>
            )}
            <div className="actions-row">
              <Button kind="quiet" onClick={() => setStep(0)}>
                Назад
              </Button>
              <Button kind="primary" onClick={() => setStep(2)} disabled={!backupsReady} title={backupsReady ? undefined : 'Сначала проверьте хранилище и сохраните ключ'}>
                Дальше
              </Button>
            </div>
            {!backupsReady && <p className="field__hint">Дальше — после проверки хранилища и отметки «Я сохранил ключ».</p>}
            <button
              type="button"
              className="link-btn link-btn--warn"
              onClick={() => {
                setSkipBackups(true)
                setStep(2)
              }}
            >
              Пропустить бэкапы — данные можно будет потерять безвозвратно
            </button>
          </>
        )}
        {step === 2 && (
          <>
            <h1 className="first-run__title">Матка и политика</h1>
            <Field label="Ключ ИИ-провайдера" value={aiKey} onChange={setAiKey} type="password" mono hint="Необязательно. Без ключа улей работает на библиотеке планов, без диалога. В демо не сохраняется." />
            <div className="tiles tiles--3" role="radiogroup" aria-label="Уровень автономии">
              {AUTONOMY.map((item) => (
                <button key={item.id} type="button" role="radio" aria-checked={autonomy === item.id} className="tile-choice tile-choice--tall" onClick={() => setAutonomy(item.id)}>
                  <b>
                    {item.title}
                    {item.id === 'balanced' && <span className="muted"> · по умолчанию</span>}
                  </b>
                  <span>{item.line}</span>
                </button>
              ))}
            </div>
            <Select label="Окно обслуживания для обновлений" value={maintenance} options={['01:00', '02:00', '03:00', '04:00', '05:00'].map((hour) => ({ id: hour, label: `${hour}–${String(Number(hour.slice(0, 2)) + 1).padStart(2, '0')}:00` }))} onChange={setMaintenance} />
            <div className="actions-row">
              <Button kind="quiet" onClick={() => setStep(1)}>
                Назад
              </Button>
              <Button kind="primary" onClick={finish}>
                Поднять улей
              </Button>
            </div>
          </>
        )}
      </section>
    </main>
  )
}

const SERVICES = ['gateway', 'nats', 'postgres', 'pgbouncer', 'леток', 'hive.stream', 'страж', 'матка']

/**
 * 3. The birth of the hive: the one theatrical moment in the product. The core lights, then the cells
 * grow out of it into the sphere while the list on the left ticks off the services. Not under 2 s,
 * so it can be seen; it can be skipped.
 */
export const BirthScreen = () => {
  const cells = useHiveStore((state) => state.order.length)
  const connected = useConsole((state) => state.setup.connected.length)
  const setSetup = useConsole((state) => state.setSetup)
  const [up, setUp] = useState(0)
  const seconds = 6
  const done = up >= SERVICES.length

  useEffect(() => {
    replayBirth(seconds)
    playSound('birth')
    const timers = SERVICES.map((_, index) => window.setTimeout(() => setUp(index + 1), ((index + 1) / SERVICES.length) * seconds * 1000))
    return () => timers.forEach(window.clearTimeout)
  }, [])

  const leave = () => {
    setSetup({ born: true })
    go(connected ? 'overview' : 'start')
  }

  useEffect(() => {
    if (!done) return
    const timer = window.setTimeout(leave, 2600)
    return () => window.clearTimeout(timer)
  }, [done])

  return (
    <main className="birth" id="main" aria-live="polite">
      <ol className="birth__list">
        {SERVICES.map((service, index) => (
          <li key={service} data-up={index < up}>
            {service}
            {index < up ? ' ✓' : index === up ? '…' : ''}
          </li>
        ))}
      </ol>
      {done && (
        <p className="birth__done arrive">
          Улей работает. {cells} {plural(cells, ['сота', 'соты', 'сот'])}, все здоровы.
        </p>
      )}
      <div className="birth__foot">
        <DemoBadge what="запуск показан на демо-улье, сервисы не стартуют" />
        <Button kind="quiet" onClick={leave}>
          {done ? 'Дальше' : 'Пропустить'}
        </Button>
      </div>
    </main>
  )
}

/** 4. The empty hive: the sphere is there and calm; one card, one action. */
export const StartScreen = () => (
  <main className="start" id="main">
    <div className="start__card">
      <h1 className="first-run__title">Подключите первое приложение</h1>
      <p className="muted">Улей прочитает фронтенд, предложит таблицы, права и файлы, а вы подтвердите.</p>
      <Button kind="primary" icon="plus" onClick={() => go('connect')}>
        Подключить
      </Button>
      <div className="start__quiet">
        <button type="button" className="link-btn" onClick={() => go('connect', 'template')}>
          Начать с шаблона
        </button>
        <button type="button" className="link-btn" onClick={() => go('connect', 'import')}>
          Импорт из Supabase или Firebase
        </button>
      </div>
    </div>
  </main>
)
