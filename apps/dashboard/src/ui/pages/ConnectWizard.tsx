import { useEffect, useMemo, useState } from 'react'
import { connectHive, HiveError } from '@hive/client'
import { buildPlan, type PlanLine, type PlanLineKind } from '@hive/scan/plan'
import type { ScanResult } from '@hive/scan/model'
import sampleScan from '@hive/scan/fixtures/recipes-app.scan.json'
import { CONSOLE_CHECK_VERSION, ENTRANCE_URL, fileName, useApps, useCensus } from '../../stream/apps'
import { STREAM_URL } from '../../stream/useHiveStream'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { plural } from '../format'
import { Icon, type IconName } from '../kit/icons'
import { Button, Chip, CopyButton, DemoBadge, Field, HexSteps, Tabs } from '../kit/kit'
import { go } from '../ScreenNav'
import { playSound } from '../shell/sound'
import { APP_ID, appIdFrom, configEntry, entryYaml, newDevKey, sdkSnippet, type WizardPlatform } from './connectEntry'

type Platform = WizardPlatform
/** A plan line's kind in words a person reads, not the planner's ids. */
const KIND_LABEL: Record<PlanLineKind, string> = {
  table: 'таблица',
  index: 'индекс',
  policy: 'правило доступа',
  realtime: 'живые данные',
  auth: 'вход',
  bucket: 'файлы',
  function: 'функция',
  check: 'вопрос',
}

const PLATFORMS: { id: Platform; label: string; icon: IconName }[] = [
  { id: 'web', label: 'Сайт', icon: 'web' },
  { id: 'mobile', label: 'Мобильное', icon: 'mobile' },
  { id: 'telegram', label: 'Telegram', icon: 'telegram' },
  { id: 'unity', label: 'Unity', icon: 'game' },
  { id: 'server', label: 'Сервер', icon: 'server' },
]

const STEPS = ['Что подключаем', 'Чтение', 'План', 'Запись и код', 'Подключение']
type Source = 'repo' | 'words' | 'template'

/** A pasted `npm run hive -- scan <path> --json` answer: { scan, plan } or the scan alone. */
const parsePasted = (text: string): ScanResult | null => {
  try {
    const value = JSON.parse(text)
    const scan = value?.scan ?? value
    return Array.isArray(scan?.collections) && typeof scan?.files === 'number' ? (scan as ScanResult) : null
  } catch {
    return null
  }
}

const where = (line: PlanLine) => line.sources.map((source) => `${source.file}:${source.line}`)

/** The project growing on the right as the steps pass: a small sphere with one dot per table found. */
const Preview = ({ name, tables, step }: { name: string; tables: string[]; step: number }) => (
  <div className="wizard__preview" data-step={step}>
    <svg viewBox="0 0 160 160" width="160" height="160" aria-hidden="true">
      <circle cx="80" cy="80" r={36 + Math.min(tables.length, 8) * 4} className="wizard__orbit" />
      {tables.map((table, index) => {
        const angle = (index / Math.max(1, tables.length)) * Math.PI * 2 - Math.PI / 2
        const radius = 36 + Math.min(tables.length, 8) * 4
        return <path key={table} transform={`translate(${80 + Math.cos(angle) * radius} ${80 + Math.sin(angle) * radius})`} d="M0 -7 6 -3.5v7L0 7-6 3.5v-7Z" className="wizard__cell" />
      })}
      <circle cx="80" cy="80" r="9" className="wizard__core" />
    </svg>
    <span className="wizard__name">{name || 'Новый проект'}</span>
    <span className="muted">
      {tables.length ? `${tables.length} ${plural(tables.length, ['таблица', 'таблицы', 'таблиц'])}` : 'пока пусто'}
    </span>
  </div>
)

/** One line of the last step: done, or what it is waiting for. */
type Check = { label: string; done: boolean; waiting: string }

/** Demo completion, for the in-browser console that has no hive.stream or entrance to ask. */
const DEMO_CHECKS = ['Запись в hive.config.yaml', 'Файл без ошибок', 'Ключ и адрес совпадают', 'Леток знает приложение', 'Первый вход фронтенда']

/**
 * 5. The connection wizard: from the repository to the first request. Full screen over the console,
 * steps on the left, the project growing on the right. The plan is the real output of `hive scan`:
 * the bundled sample app, or the JSON of a scan of your own code pasted in.
 */
export const ConnectWizard = () => {
  const param = useHiveStore((state) => state.param)
  const notify = useConsole((state) => state.notify)
  const setSetup = useConsole((state) => state.setSetup)
  const connected = useConsole((state) => state.setup.connected)
  const [step, setStep] = useState(0)
  const [platform, setPlatform] = useState<Platform>('web')
  const [name, setName] = useState('Рецепты')
  const [domain, setDomain] = useState('recipes.example.com')
  const [source, setSource] = useState<Source>(param === 'template' ? 'template' : 'repo')
  const [pasted, setPasted] = useState('')
  const [scan, setScan] = useState<ScanResult | null>(null)
  const [reading, setReading] = useState<{ files: number; tables: number; live: number } | null>(null)
  const [checked, setChecked] = useState<Record<number, boolean>>({})
  const [resolved, setResolved] = useState<Record<number, 'accept' | 'drop'>>({})
  const [selected, setSelected] = useState(0)
  const [progress, setProgress] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const [idTyped, setIdTyped] = useState<string | null>(null)
  const [handshake, setHandshake] = useState<{ busy: boolean; text: string | null; ok?: boolean }>({ busy: false, text: null })
  const [finished, setFinished] = useState(false)
  const { report } = useApps()
  const { census, problem: censusProblem } = useCensus(step === 4)
  /** Real checks need hive.stream (the config) and the entrance; without them the last step is a demo. */
  const real = !!STREAM_URL

  const plan = useMemo(() => (scan ? buildPlan(scan) : null), [scan])
  // Questions first, in amber, then what will be created.
  const lines = useMemo(() => (plan ? [...plan.lines.filter((line) => line.sign === '?'), ...plan.lines.filter((line) => line.sign === '+')] : []), [plan])
  const open = lines.filter((line, index) => line.sign === '?' && !resolved[index]).length
  const tables = plan ? plan.tables.map((table) => table.name) : []

  // Keys 1–5 pick the platform on the first step.
  useEffect(() => {
    if (step !== 0) return
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as HTMLElement).closest('input, textarea')) return
      const pick = PLATFORMS[Number(event.key) - 1]
      if (pick) setPlatform(pick.id)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [step])

  /** Reading tells what it finds as it goes: files, tables, live queries. */
  const read = (result: ScanResult) => {
    const liveTotal = result.collections.reduce((sum, table) => sum + table.reads.filter((item) => item.live).length + table.channels.length, 0)
    setScan(null)
    setReading({ files: 0, tables: 0, live: 0 })
    const frames = 12
    let frame = 0
    const timer = window.setInterval(() => {
      frame += 1
      const share = frame / frames
      setReading({ files: Math.round(result.files * share), tables: Math.round(result.collections.length * share), live: Math.round(liveTotal * share) })
      if (frame >= frames) {
        window.clearInterval(timer)
        setScan(result)
        setChecked({})
        setResolved({})
        playSound('ok')
      }
    }, 110)
  }

  const id = idTyped ?? appIdFrom(name)
  const key = useMemo(() => newDevKey(), [])
  const entry = useMemo(() => configEntry({ id, title: name, platform, domain, key, plan }), [id, name, platform, domain, key, plan])
  const yaml = entryYaml(id, entry)
  const entranceUrl = ENTRANCE_URL ?? 'http://127.0.0.1:8080'
  const snippet = sdkSnippet(id, entry, entranceUrl)
  const taken = report?.apps.some((app) => app.id === id && !app.publishableKeys.includes(key))
  const idProblem = !APP_ID.test(id) ? 'латиница, цифры, дефис; начинается с буквы' : taken ? `apps.${id} уже есть в ${fileName(report?.path)}` : null

  // The last step: each line is a fact read from hive.stream (the config) or the entrance (the census).
  const declared = report?.apps.find((app) => app.id === id) ?? null
  const checks: Check[] = [
    {
      label: `Запись apps.${id} в hive.config.yaml`,
      done: !!declared,
      waiting: report ? `ищу её в ${fileName(report.path)}; файл читается каждые 5 секунд` : 'читаю список приложений у hive.stream…',
    },
    { label: 'Файл без ошибок', done: !!declared && !report?.problems.length, waiting: report?.problems[0] ?? 'проверяю файл' },
    {
      label: 'Ключ и адрес совпадают',
      done: !!declared && declared.publishableKeys.includes(key) && entry.origins.every((origin) => declared.origins.includes(origin)),
      waiting: 'в записи другой ключ или адрес: скопируйте её из прошлого шага заново',
    },
    {
      label: 'Леток знает приложение',
      done: !!census?.apps.includes(id),
      waiting: !ENTRANCE_URL ? 'леток не подключён к консоли: запустите npm run console' : (censusProblem ?? 'леток перечитывает файл раз в секунду'),
    },
    {
      label: 'Первый вход фронтенда',
      done: !!census?.clients.some((client) => client.app === id && client.appVersion !== CONSOLE_CHECK_VERSION),
      waiting: 'запустите фронтенд с кодом из прошлого шага',
    },
  ]
  const firstOpen = checks.findIndex((check) => !check.done)
  const allDone = firstOpen === -1

  // The minutes since the last step opened: after ten, help appears.
  useEffect(() => {
    if (step !== 4) return
    setElapsed(0)
    setProgress(0)
    const clock = window.setInterval(() => setElapsed((value) => value + 1), 1000)
    return () => window.clearInterval(clock)
  }, [step])

  const finish = (demo: boolean) => {
    if (finished) return
    setFinished(true)
    playSound('ok')
    setSetup({ connected: [...new Set([...connected, name])] })
    notify({ tone: 'ok', text: demo ? `«${name}» подключено (демо: проверки не выполнялись).` : `«${name}» подключено: фронтенд прошёл через леток.` })
    window.setTimeout(() => (demo ? go('overview') : go('project', entry.title ?? name)), 1200)
  }

  useEffect(() => {
    if (step === 4 && real && allDone) finish(false)
  }, [step, real, allDone])

  // Without a server the steps tick by themselves, and the page says it is a demo.
  useEffect(() => {
    if (step !== 4 || real) return
    const ticks = DEMO_CHECKS.map((_, index) => window.setTimeout(() => setProgress(index + 1), 1100 * (index + 1)))
    return () => ticks.forEach(window.clearTimeout)
  }, [step, real])
  useEffect(() => {
    if (!real && step === 4 && progress >= DEMO_CHECKS.length) finish(true)
  }, [progress, step, real])

  /** The console shakes hands with the entrance itself, as the app would, to tell key and address problems apart. */
  const checkHandshake = async () => {
    if (!ENTRANCE_URL) return
    setHandshake({ busy: true, text: null })
    try {
      const session = await connectHive({
        url: ENTRANCE_URL,
        appId: id,
        publishableKey: key,
        platform: entry.platforms[0] === 'telegram' ? 'web' : entry.platforms[0],
        appVersion: CONSOLE_CHECK_VERSION,
        wants: Object.entries(entry.capabilities).map(([capability, range]) => `${capability}@${range}`),
        maxAttempts: 1,
      })
      const granted = session.welcome.granted.map((grant) => `${grant.capability} ${grant.version}`).join(', ')
      setHandshake({ busy: false, ok: true, text: `Леток пустил: ${granted || 'без возможностей'}. Ключ и запись верны.` })
    } catch (error) {
      const code = error instanceof HiveError ? error.code : 'network'
      const why: Record<string, string> = {
        unknown_app: 'леток не знает такого приложения или ключа: проверьте запись в файле',
        origin_denied: 'адрес или платформа не разрешены приложению',
        network: 'леток не отвечает',
      }
      setHandshake({ busy: false, ok: false, text: `${why[code] ?? (error as Error).message} (${code})` })
    }
  }

  const canNext = [name.trim().length > 0, !!scan, open === 0, !idProblem, false][step]

  return (
    <main className="wizard" id="main">
      <aside className="wizard__side">
        <button type="button" className="link-btn" onClick={() => go(connected.length ? 'projects' : 'start')}>
          <Icon name="close" size={14} /> Закрыть, черновик сохранится
        </button>
        <HexSteps steps={STEPS} current={step} onPick={setStep} />
      </aside>

      <section className="wizard__step" key={step}>
        {step === 0 && (
          <>
            <h1 className="first-run__title">Что подключаем</h1>
            <div className="tiles tiles--5" role="radiogroup" aria-label="Платформа">
              {PLATFORMS.map((item, index) => (
                <button key={item.id} type="button" role="radio" aria-checked={platform === item.id} className="tile-choice tile-choice--icon" onClick={() => setPlatform(item.id)}>
                  <Icon name={item.icon} size={24} />
                  <span>{item.label}</span>
                  <kbd className="kbd">{index + 1}</kbd>
                </button>
              ))}
            </div>
            <div className="inline-fields">
              <Field label="Название проекта" value={name} onChange={setName} autoFocus validate={(value) => (value.trim() ? null : 'Нужно название')} />
              <Field label="Домен" value={domain} onChange={setDomain} mono hint="С него фронтенд будет ходить в улей" />
            </div>
          </>
        )}

        {step === 1 && (
          <>
            <h1 className="first-run__title">Чтение фронтенда</h1>
            <Tabs<Source>
              label="Откуда читать"
              items={[
                { id: 'repo', label: 'Репозиторий' },
                { id: 'words', label: 'Описать словами' },
                { id: 'template', label: 'Шаблон' },
              ]}
              value={source}
              onChange={setSource}
            />
            {source === 'repo' && (
              <div className="wizard__source">
                <p>
                  Запустите скан на своём коде и вставьте ответ сюда. Скан только читает файлы.
                </p>
                <div className="code-block">
                  <pre className="mono">npm run hive -- scan ..\мой-проект --json</pre>
                  <CopyButton text="npm run hive -- scan ..\мой-проект --json" />
                </div>
                <label className="field">
                  <span className="field__label">Ответ скана (JSON)</span>
                  <textarea className="input mono" rows={5} value={pasted} onChange={(event) => setPasted(event.target.value)} placeholder='{"scan": {...}, "plan": {...}}' />
                </label>
                <div className="actions-row">
                  <Button
                    kind="primary"
                    disabled={!pasted.trim()}
                    onClick={() => {
                      const result = parsePasted(pasted)
                      if (result) read(result)
                      else notify({ tone: 'warn', text: 'Это не ответ hive scan: нужен JSON из команды с флагом --json.' })
                    }}
                  >
                    Прочитать
                  </Button>
                  <Button kind="quiet" onClick={() => read(sampleScan as ScanResult)}>
                    Прочитать пример: recipes-app
                  </Button>
                </div>
              </div>
            )}
            {source === 'words' && (
              <div className="wizard__source">
                <p className="muted">Описание словами разбирает матка, а языковой модели в этом улье нет. Возьмите шаблон или скан репозитория.</p>
                <Button onClick={() => setSource('template')}>К шаблонам</Button>
              </div>
            )}
            {source === 'template' && (
              <div className="tiles">
                <button type="button" className="tile-choice tile-choice--tall" onClick={() => read(sampleScan as ScanResult)}>
                  <b>Рецепты</b>
                  <span>Лента, комментарии, избранное, фото, вход по почте. Это настоящий скан примера из packages/scan.</span>
                </button>
              </div>
            )}
            {reading && (
              <p className="wizard__counter" aria-live="polite">
                Файлов просмотрено {reading.files} · найдено {reading.tables} {plural(reading.tables, ['коллекция', 'коллекции', 'коллекций'])} · {reading.live}{' '}
                {plural(reading.live, ['живой запрос', 'живых запроса', 'живых запросов'])}
              </p>
            )}
            {scan && plan && <p className="text-ok">{plan.summary}</p>}
          </>
        )}

        {step === 2 && plan && (
          <>
            <h1 className="first-run__title">План бэкенда</h1>
            <p className="muted">
              {open ? `Сначала решите ${open} ${plural(open, ['вопрос', 'вопроса', 'вопросов'])} сверху: дальше без этого нельзя.` : 'Вопросы решены. Снимите галочку с того, что не нужно.'}
            </p>
            <div className="plan-review">
              <ul className="plan-review__list">
                {lines.map((line, index) => (
                  <li key={index} data-sign={line.sign === '?' ? 'ask' : 'add'} aria-current={selected === index}>
                    {line.sign === '+' ? (
                      <input type="checkbox" aria-label={line.text} checked={checked[index] ?? true} onChange={(event) => setChecked({ ...checked, [index]: event.target.checked })} />
                    ) : (
                      <span className={`plan-review__ask${resolved[index] ? ' is-done' : ''}`} aria-hidden="true">
                        ?
                      </span>
                    )}
                    <button type="button" onClick={() => setSelected(index)}>
                      <span className="plan-review__kind">{KIND_LABEL[line.kind]}</span>
                      <span>{line.text}</span>
                    </button>
                  </li>
                ))}
              </ul>
              <div className="plan-review__detail">
                {lines[selected] && (
                  <>
                    <Chip tone={lines[selected].sign === '?' ? 'warn' : 'signal'}>{lines[selected].sign === '?' ? 'проверь' : 'создать'}</Chip>
                    <p className="plan-review__text">{lines[selected].text}</p>
                    {lines[selected].why && <p className="muted">Выведено из: {lines[selected].why}</p>}
                    {where(lines[selected]).length > 0 && (
                      <ul className="plain-list">
                        {where(lines[selected]).map((place) => (
                          <li key={place} className="mono">
                            {place}
                          </li>
                        ))}
                      </ul>
                    )}
                    {lines[selected].kind === 'table' && (
                      <table className="table table--plain">
                        <tbody>
                          {plan.tables
                            .find((table) => lines[selected].text.startsWith(`table ${table.name} `))
                            ?.columns.map((column) => (
                              <tr key={column.name}>
                                <td className="mono">{column.name}</td>
                                <td className="mono muted">{column.sql}{column.references ? ` → ${column.references}` : ''}</td>
                                <td>{column.personal ? <span className="text-warn">перс.</span> : ''}</td>
                              </tr>
                            ))}
                        </tbody>
                      </table>
                    )}
                    {lines[selected].sign === '?' && (
                      <div className="actions-row">
                        <Button kind={resolved[selected] === 'accept' ? 'primary' : 'secondary'} onClick={() => setResolved({ ...resolved, [selected]: 'accept' })}>
                          Принять как предложено
                        </Button>
                        <Button kind={resolved[selected] === 'drop' ? 'primary' : 'quiet'} onClick={() => setResolved({ ...resolved, [selected]: 'drop' })}>
                          Решу позже, закрыть
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </>
        )}

        {step === 3 && (
          <>
            <h1 className="first-run__title">Запись и код</h1>
            <Field label="Идентификатор приложения" value={id} onChange={setIdTyped} mono validate={() => idProblem} hint="Ключ записи под apps: и appId в коде" />
            <h2 className="panel__subtitle">1. Добавьте под apps: в hive.config.yaml</h2>
            <div className="code-block">
              <pre className="mono">{yaml}</pre>
              <CopyButton text={yaml} label="Скопировать запись" />
            </div>
            <p className="muted">
              Ключ <span className={`key-kind key-kind--test`}>тестовый</span> <span className="mono">{key}</span> только называет приложение. Улей и леток перечитают файл сами; проверить его руками —{' '}
              <span className="mono">npm run hive -- config</span>.
              {entry.telegramBotTokenEnv && (
                <>
                  {' '}
                  Токен бота положите в переменную <span className="mono">{entry.telegramBotTokenEnv}</span>, в файл — никогда.
                </>
              )}
            </p>
            <h2 className="panel__subtitle">2. Вставьте во фронтенд</h2>
            <div className="code-block">
              <pre className="mono">{snippet}</pre>
              <CopyButton text={snippet} label="Скопировать код" />
            </div>
            <p className="muted">SDK пока живёт в этом репозитории (packages/client): в npm он ещё не опубликован.</p>
          </>
        )}

        {step === 4 && real && (
          <>
            <h1 className="first-run__title">Ждём подключения</h1>
            <ol className="connect-checks" aria-live="polite">
              {checks.map((check, index) => (
                <li key={check.label} data-state={check.done ? 'done' : index === firstOpen ? 'now' : 'todo'}>
                  <span className="connect-checks__mark" aria-hidden="true" />
                  <span>
                    {check.label}
                    {index === firstOpen && <span className="connect-checks__why">{check.waiting}</span>}
                  </span>
                </li>
              ))}
            </ol>
            <div className="actions-row">
              <Button kind="secondary" busy={handshake.busy} disabled={!census?.apps.includes(id)} onClick={() => void checkHandshake()} title={census?.apps.includes(id) ? undefined : 'Сначала леток должен узнать приложение'}>
                Проверить рукопожатие из консоли
              </Button>
              {allDone && <span className="text-ok">Всё сошлось</span>}
            </div>
            {handshake.text && <p className={handshake.ok ? 'text-ok' : 'text-warn'}>{handshake.text}</p>}
            <p className="muted">Проверка из консоли не считается первым входом: его делает ваш фронтенд.</p>
            {elapsed > 600 && !allDone && (
              <div className="wizard__help">
                <p>Десять минут без входа. Частые причины: фронтенд собран со старым ключом, адрес сайта не тот, что в origins, леток не запущен.</p>
              </div>
            )}
          </>
        )}

        {step === 4 && !real && (
          <>
            <h1 className="first-run__title">Ждём подключения</h1>
            <ol className="connect-checks" aria-live="polite">
              {DEMO_CHECKS.map((item, index) => (
                <li key={item} data-state={index < progress ? 'done' : index === progress ? 'now' : 'todo'}>
                  <span className="connect-checks__mark" aria-hidden="true" />
                  {item}
                </li>
              ))}
            </ol>
            <DemoBadge what="консоль открыта без hive.stream: проверки показаны на демо. Настоящие — через npm run console" />
          </>
        )}

        <div className="wizard__nav">
          {step > 0 && step < 4 && (
            <Button kind="quiet" onClick={() => setStep(step - 1)}>
              Назад
            </Button>
          )}
          {step < 4 && (
            <Button kind="primary" disabled={!canNext} onClick={() => setStep(step + 1)} title={canNext ? undefined : step === 1 ? 'Сначала прочитайте фронтенд' : step === 2 ? 'Сначала решите вопросы' : 'Заполните название'}>
              {step === 3 ? 'Запись добавлена' : 'Дальше'}
            </Button>
          )}
          {!canNext && step === 1 && <span className="field__hint">Дальше — после чтения фронтенда.</span>}
        </div>
      </section>

      <aside className="wizard__live">
        <Preview name={name} tables={step >= 1 ? tables : []} step={step} />
      </aside>
    </main>
  )
}
