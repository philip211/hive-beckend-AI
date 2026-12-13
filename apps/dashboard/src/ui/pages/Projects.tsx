import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { AppEntry, AppsReport, HiveCell } from '@hive/contracts'
import { projectInfo, type Platform } from '../../demo/demo'
import { appName, fileName, findApp, keyKind, useApps } from '../../stream/apps'
import { useDisplayedCells } from '../../state/displayClock'
import { useHiveStore } from '../../state/hiveStore'
import { formatInteger, formatFinePercent, formatPercent, plural } from '../format'
import { useNow } from '../hooks'
import { Icon, type IconName } from '../kit/icons'
import { Button, Chip, compact, CopyButton, DataTable, DemoBadge, Facts, money, Page, PageHeader, Panel, StateBlock, Tabs, Value } from '../kit/kit'
import { LADDER_LABEL, STATUS_LABEL } from '../labels'
import { go } from '../ScreenNav'
import { StorageChangeItem } from '../StorageView'
import { countGroups } from '../totals'

type ProjectRow = {
  name: string
  /** The config entry; null in the demo without a server, or for an app on the sphere the config does not declare. */
  entry: AppEntry | null
  /** Declared in hive.config.yaml: null when there is no config to ask (the in-browser demo). */
  declared: boolean | null
  cells: number
  rps: number
  failing: number
  trembling: number
  share: number
  ownHive: boolean
  costPerDay: number
  lastDeployHours: number
}

/**
 * Projects are the apps hive.config.yaml declares, joined with the apps on the sphere by title or id.
 * Live numbers come from the cells; history and money from the demo set. Without a config (the in-browser
 * demo) the sphere's apps are the list.
 */
const useProjectRows = (report: AppsReport | null): ProjectRow[] => {
  const cells = useDisplayedCells()
  const floors = useHiveStore((state) => state.hive.apps)
  return useMemo(() => {
    const list = Object.values(cells)
    const row = (name: string, entry: AppEntry | null, declared: boolean | null): ProjectRow => {
      const floor = floors.find((app) => app.name === name || (entry && app.name === entry.id))
      const own = floor ? list.filter((cell) => cell.app === floor.name) : []
      const info = projectInfo(floor?.name ?? name)
      return {
        name,
        entry,
        declared,
        cells: floor?.instances ?? 0,
        rps: own.reduce((sum, cell) => sum + (cell.rps ?? 0), 0),
        failing: own.filter((cell) => cell.status === 'error' || cell.status === 'offline').length,
        trembling: own.filter((cell) => cell.trembling).length,
        share: list.length && floor ? floor.instances / list.length : 0,
        ownHive: !!floor?.ownHive,
        // A project without cells has spent nothing and deployed nothing: no demo figures for it.
        costPerDay: floor ? info.costPerDay : 0,
        lastDeployHours: floor ? info.lastDeployHours : 0,
      }
    }
    if (!report) return floors.map((app) => row(app.name, null, null))
    const declared = report.apps.map((entry) => row(appName(entry), entry, true))
    const strays = floors.filter((app) => !findApp(report, app.name)).map((app) => row(app.name, null, false))
    return [...declared, ...strays]
  }, [cells, floors, report])
}

/** The project's pulse in one phrase, the way the status bar speaks. */
const pulseOf = (row: ProjectRow) => {
  if (row.declared === false) return 'на сфере, но нет в hive.config.yaml'
  if (row.failing) return `${row.failing} ${plural(row.failing, ['сота в ошибке', 'соты в ошибке', 'сот в ошибке'])}`
  if (row.trembling) return `тремор: ${row.trembling} ${plural(row.trembling, ['сота', 'соты', 'сот'])}`
  if (row.ownHive) return 'переехал в свой улей'
  if (row.declared && !row.cells) return 'объявлен, сот пока нет'
  return 'всё спокойно'
}

const attention = (row: ProjectRow) => row.failing * 100 + row.trembling * 10 + (row.declared === false ? 50 : 0)

/** Platforms of hive.config.yaml in the icons of the console. */
const CONFIG_PLATFORM: Record<AppEntry['platforms'][number], Platform> = { web: 'web', telegram: 'telegram', 'react-native': 'mobile', unity: 'game', server: 'server' }

/** What is wrong with hive.config.yaml, shown above the list it feeds. */
const ConfigProblems = ({ report, problem }: { report: AppsReport | null; problem: string | null }) => {
  if (problem) return <StateBlock status={{ kind: 'error', text: `Список приложений не прочитан: ${problem}. Показаны приложения со сферы.` }} />
  if (!report?.problems.length) return null
  return (
    <Panel title={<span className="text-warn">В hive.config.yaml есть ошибки</span>} aside={<span className="mono muted">npm run hive -- config</span>}>
      <ul className="plain-list">
        {report.problems.map((text) => (
          <li key={text} className="mono">
            {text}
          </li>
        ))}
      </ul>
    </Panel>
  )
}

/** A 16px mini-sphere: the project's mark in lists, the same shape as its orbit on the overview. */
const MiniSphere = ({ alarm }: { alarm?: boolean }) => (
  <svg className={`mini-sphere${alarm ? ' mini-sphere--alarm' : ''}`} viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
    <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.2" />
    <ellipse cx="8" cy="8" rx="6.5" ry="2.4" fill="none" stroke="currentColor" strokeWidth="0.8" opacity="0.6" />
    <circle cx="8" cy="8" r="1.8" className="mini-sphere__core" />
  </svg>
)

/** Projects as a table, not a grid of cards: sorted by what needs attention first. */
export const ProjectsPage = () => {
  const { report, problem } = useApps()
  const rows = useProjectRows(report)
  return (
    <Page>
      <PageHeader
        title="Проекты"
        lead={
          report
            ? `Приложения из ${fileName(report.path)}. Соты и запросы — живые; стоимость и деплои — демо.`
            : 'Приложения на сфере. Соты и запросы — живые; стоимость и деплои — демо. Список из hive.config.yaml появится, когда консоль подключена к hive.stream.'
        }
        actions={
          <Button kind="primary" icon="plus" onClick={() => go('connect')}>
            Подключить
          </Button>
        }
      />
      <ConfigProblems report={report} problem={problem} />
      <Panel>
        <DataTable
          label="Проекты"
          rows={rows}
          rowKey={(row) => row.name}
          onOpen={(row) => go('project', row.name)}
          initialSort={{ key: 'attention', descending: true }}
          empty={<StateBlock status={{ kind: 'empty', text: 'Проектов пока нет. Подключите первое приложение — улей прочитает его фронтенд и предложит бэкенд.', action: <Button kind="primary" onClick={() => go('connect')}>Подключить</Button> }} />}
          columns={[
            {
              key: 'name',
              label: 'Проект',
              render: (row) => (
                <span className="cell-name">
                  <MiniSphere alarm={row.failing > 0} />
                  {row.name}
                </span>
              ),
              sort: (row) => row.name,
            },
            { key: 'attention', label: 'Пульс', render: (row) => <span className={row.failing ? 'text-alarm' : row.trembling || row.declared === false ? 'text-warn' : 'muted'}>{pulseOf(row)}</span>, sort: attention },
            {
              key: 'platforms',
              label: 'Платформы',
              render: (row) =>
                row.entry ? (
                  <span className="platform-icons" aria-label={row.entry.platforms.join(', ')}>
                    {row.entry.platforms.map((platform) => (
                      <Icon key={platform} name={PLATFORM[CONFIG_PLATFORM[platform]].icon} size={16} label={PLATFORM[CONFIG_PLATFORM[platform]].label} />
                    ))}
                  </span>
                ) : (
                  <span className="muted">—</span>
                ),
            },
            { key: 'rps', label: 'Запросы/с', numeric: true, render: (row) => formatInteger(row.rps), sort: (row) => row.rps },
            { key: 'cells', label: 'Соты', numeric: true, render: (row) => `${row.cells} · ${formatPercent(row.share)}`, sort: (row) => row.cells },
            { key: 'cost', label: 'Стоимость/день', numeric: true, render: (row) => (row.costPerDay ? money(row.costPerDay) : <span className="muted">—</span>), sort: (row) => row.costPerDay },
            { key: 'deploy', label: 'Последний деплой', numeric: true, render: (row) => (row.costPerDay ? `${row.lastDeployHours} ч назад` : <span className="muted">—</span>), sort: (row) => -row.lastDeployHours },
          ]}
        />
      </Panel>
    </Page>
  )
}

type ProjectTab = 'overview' | 'connections' | 'data' | 'evolution' | 'budget'
const TABS: { id: ProjectTab; label: string }[] = [
  { id: 'overview', label: 'Обзор' },
  { id: 'connections', label: 'Подключения' },
  { id: 'data', label: 'Данные' },
  { id: 'evolution', label: 'Эволюция' },
  { id: 'budget', label: 'Бюджет' },
]

const PLATFORM: Record<Platform, { icon: IconName; label: string }> = {
  web: { icon: 'web', label: 'сайт' },
  mobile: { icon: 'mobile', label: 'мобильное' },
  telegram: { icon: 'telegram', label: 'Telegram' },
  game: { icon: 'game', label: 'Unity' },
  server: { icon: 'server', label: 'сервер' },
}

const ProjectOverview = ({ name, cells, entry }: { name: string; cells: HiveCell[]; entry: AppEntry | null }) => {
  const groups = countGroups(cells)
  const all = useHiveStore((state) => state.order.length)
  const rps = cells.reduce((sum, cell) => sum + (cell.rps ?? 0), 0)
  // The project's own ladder (the queen keeps one per project); a project not named is at step 0.
  const step = useHiveStore((state) => state.hive.ladders?.[name] ?? 0)
  // From the entrance (hive.sys.entrance.clients): absent until the live entrance has reported.
  const clients = useHiveStore((state) => state.hive.clients?.[name])
  return (
    <div className="grid grid--2">
      <Panel title="Соты проекта по группам">
        <DataTable
          label={`Соты ${name} по группам`}
          rows={groups}
          rowKey={(row) => row.name}
          onOpen={(row) => useHiveStore.getState().openGroup(row.name)}
          empty={<p className="muted">Сот у проекта пока нет: они появятся, когда улей начнёт обслуживать его запросы.</p>}
          columns={[
            { key: 'name', label: 'Группа', render: (row) => row.name, sort: (row) => row.name },
            { key: 'active', label: 'Работают', numeric: true, render: (row) => `${row.active}/${row.total}`, sort: (row) => row.active },
            { key: 'failing', label: 'Сбои', numeric: true, render: (row) => (row.failing ? <span className="text-alarm">{row.failing}</span> : '—'), sort: (row) => row.failing },
          ]}
        />
      </Panel>
      <Panel title="Доля в общем улье">
        <Facts
          items={[
            ['Соты', <Value value={cells.length} unit={`из ${formatInteger(all)}`} />],
            ['Доля', formatPercent(all ? cells.length / all : 0)],
            ['Гомеостаз', step ? <span className="text-warn">ступень {step}: {LADDER_LABEL[step]}</span> : LADDER_LABEL[0]],
            ['Трафик', <Value value={formatInteger(rps)} unit="запросов/с" />],
            ['В ошибке', cells.filter((cell) => cell.status === 'error').length || '—'],
          ]}
        />
      </Panel>
      {clients && (
        <Panel title="Клиенты" aside={<span className="muted">из летка</span>}>
          <Facts
            items={[
              ['Подключено сейчас', <Value value={formatInteger(clients.active)} unit="сессий" />],
              ['За неделю', <Value value={formatInteger(clients.sessions)} unit={`сессий, версий фронтенда ${clients.versions}`} />],
              ['Рукопожатий за 10 с', clients.refused ? <span className="text-warn">{formatInteger(clients.hellos)}, отказов {formatInteger(clients.refused)}</span> : formatInteger(clients.hellos)],
              [
                'Совместимость',
                clients.broken.length ? (
                  <span className="text-alarm">
                    контракт ломает {clients.broken.map((version) => `${version.platform} ${version.appVersion} (${version.sessions} сесс.): ${version.breaks.join('; ')}`).join(' · ')}
                  </span>
                ) : (
                  'ни одну версию фронтенда контракт не ломает'
                ),
              ],
            ]}
          />
        </Panel>
      )}
      {entry && (
        <Panel title="Квоты и обещания" aside={<span className="muted">из hive.config.yaml</span>}>
          <Facts
            items={[
              ['Запросов/с на человека', formatInteger(entry.quotas.rpsUser)],
              ['Запросов/с на приложение', formatInteger(entry.quotas.rpsApp)],
              ['Хранилище', <Value value={entry.quotas.storageGb} unit="ГБ" />],
              ['Токены ИИ в день', entry.quotas.aiTokensPerDay ? formatInteger(entry.quotas.aiTokensPerDay) : 'выключено'],
              ['Ответ, p95', <Value value={entry.slo.p95Ms} unit="мс" />],
              ['Доля ошибок не выше', formatFinePercent(entry.slo.errorRate)],
              ['Возможности', Object.entries(entry.capabilities).map(([key, range]) => `${key} ${range}`).join(', ')],
            ]}
          />
        </Panel>
      )}
    </div>
  )
}

const ACCESS: Record<string, string> = { public: 'все', 'signed-in': 'вошедшие', owner: 'владелец', nobody: 'никто' }

/** The app's collections as hive.config.yaml declares them: what the frontend reaches through hive.data(). */
const Collections = ({ entry }: { entry: AppEntry }) => {
  const collections = Object.entries(entry.data?.collections ?? {}).map(([name, collection]) => ({ name, ...collection }))
  const buckets = Object.entries(entry.files?.buckets ?? {}).map(([name, bucket]) => ({ name, ...bucket }))
  return (
    <Panel title="Данные" aside={<span className="muted">коллекции из hive.config.yaml</span>}>
      <DataTable
        label={`Коллекции ${entry.id}`}
        rows={collections}
        rowKey={(row) => row.name}
        empty={<p className="muted">Коллекций нет: фронтенд ходит только в соты. Объявите их в apps.{entry.id}.data, и леток создаст таблицы сам.</p>}
        columns={[
          {
            key: 'name',
            label: 'Коллекция',
            render: (row) => (
              <>
                <span className="mono">{row.name}</span>
                {row.live && <span className="muted" title="фронтенд подписывается через .live(): каждое изменение приходит сразу"> · живая</span>}
              </>
            ),
            sort: (row) => row.name,
          },
          {
            key: 'fields',
            label: 'Поля',
            render: (row) => (
              <span className="mono muted" title={Object.entries(row.fields).map(([field, spec]) => `${field}: ${spec.type}${spec.optional ? '?' : ''}`).join('\n')}>
                {Object.keys(row.fields).join(', ')}
              </span>
            ),
          },
          { key: 'read', label: 'Читают', render: (row) => ACCESS[row.read], sort: (row) => row.read },
          { key: 'write', label: 'Пишут', render: (row) => ACCESS[row.write], sort: (row) => row.write },
        ]}
      />
      {collections.length > 0 && (
        <p className="muted">
          Владельца и время улей ставит сам, по токену вошедшего. Типы для фронтенда: <span className="mono">npm run hive -- codegen {entry.id}</span>
        </p>
      )}
      {buckets.length > 0 && (
        <DataTable
          label={`Бакеты файлов ${entry.id}`}
          rows={buckets}
          rowKey={(row) => row.name}
          columns={[
            { key: 'name', label: 'Бакет', render: (row) => <span className="mono">{row.name}</span>, sort: (row) => row.name },
            { key: 'types', label: 'Типы', render: (row) => <span className="mono muted">{row.types.join(', ')}</span> },
            { key: 'maxMb', label: 'До', render: (row) => `${row.maxMb} МБ`, sort: (row) => row.maxMb },
            { key: 'read', label: 'Читают', render: (row) => ACCESS[row.read], sort: (row) => row.read },
            { key: 'write', label: 'Загружают', render: (row) => ACCESS[row.write], sort: (row) => row.write },
          ]}
        />
      )}
    </Panel>
  )
}

/** Keys, origins and the bot token of one app, as hive.config.yaml declares them. */
const ConfigKeys = ({ entry, path }: { entry: AppEntry; path: string }) => (
  <Panel title="Ключи и адреса" aside={<span className="mono muted" title={path}>{fileName(path)}</span>}>
    <ul className="key-list">
      {entry.publishableKeys.map((key) => (
        <li key={key}>
          <span className={`key-kind key-kind--${keyKind(key)}`}>{keyKind(key) === 'live' ? 'боевой' : 'тестовый'}</span>
          <span className="mono">{key}</span>
          <CopyButton text={key} label="Скопировать ключ" />
        </li>
      ))}
    </ul>
    <p className="muted">Публичный ключ только называет приложение: права фронтенд получает коротким токеном от летка.</p>
    <h3 className="panel__subtitle">Откуда пускать (origins)</h3>
    {entry.origins.length ? (
      <ul className="plain-list">
        {entry.origins.map((origin) => (
          <li key={origin} className="mono">
            {origin}
          </li>
        ))}
      </ul>
    ) : (
      <p className="muted">Не указаны: веб-клиенты не пройдут.</p>
    )}
    {entry.telegramBotTokenEnv && (
      <>
        <h3 className="panel__subtitle">Токен бота Telegram</h3>
        <p>
          <span className="mono">{entry.telegramBotTokenEnv}</span>{' '}
          {entry.telegramBotTokenSet ? <span className="text-ok">задан</span> : <span className="text-warn">не задан там, где работает hive.stream</span>}
        </p>
      </>
    )}
  </Panel>
)

const ProjectConnections = ({ name }: { name: string }) => {
  const info = projectInfo(name)
  const { report } = useApps()
  const entry = findApp(report, name)
  return (
    <div className="grid grid--2">
      <Panel title={<>Фронтенды <DemoBadge what="подключения и версии SDK" /></>}>
        <DataTable
          label="Фронтенды"
          rows={info.frontends}
          rowKey={(row) => row.name}
          empty={<StateBlock status={{ kind: 'empty', text: 'Ни один фронтенд ещё не выходил на связь.' }} />}
          columns={[
            {
              key: 'name',
              label: 'Фронтенд',
              render: (row) => (
                <span className="cell-name">
                  <Icon name={PLATFORM[row.platform].icon} size={16} />
                  {row.name}
                  <span className="muted">{PLATFORM[row.platform].label}</span>
                </span>
              ),
            },
            { key: 'version', label: 'Версия', render: (row) => <span className="mono">{row.version}</span> },
            { key: 'sdk', label: 'SDK', render: (row) => <span className={`mono${row.sdk < '1.3' ? ' text-warn' : ''}`} title={row.sdk < '1.3' ? 'SDK старше 1.3: обновите до конца поддержки' : undefined}>{row.sdk}</span> },
            { key: 'online', label: 'Онлайн', numeric: true, render: (row) => (row.online ? formatInteger(row.online) : <span className="muted">был {Math.round(row.lastSeenMinutes / 60)} ч назад</span>), sort: (row) => row.online },
          ]}
        />
      </Panel>
      {entry && report ? <ConfigKeys entry={entry} path={report.path ?? 'hive.config.yaml'} /> : (
      <Panel title={<>Ключи и домены <DemoBadge what="ключи и домены" /></>}>
        <ul className="key-list">
          {info.keys.map((key) => (
            <li key={key.id}>
              <span className={`key-kind key-kind--${key.kind === 'pk_live' ? 'live' : 'test'}`}>{key.kind === 'pk_live' ? 'боевой' : 'тестовый'}</span>
              <span className="mono">{key.id}</span>
              <CopyButton text={key.id} label="Скопировать ключ" />
              <span className="muted">с {key.created}</span>
            </li>
          ))}
        </ul>
        <h3 className="panel__subtitle">Домены</h3>
        <ul className="plain-list">
          {info.domains.map((domain) => (
            <li key={domain} className="mono">
              {domain}
            </li>
          ))}
        </ul>
      </Panel>
      )}
    </div>
  )
}

/** Where the first column row starts in a schema box, and the height of one row: kept in step with .schema__table. */
const ROW_TOP = 35
const ROW_STEP = 18

/** The project's data as a diagram of tables and their links: boxes in a row, references drawn as lines. */
const ProjectData = ({ name, entry }: { name: string; entry: AppEntry | null }) => {
  // A declared app shows its real collections; the schema below is the demo's.
  if (entry?.data || entry?.files) return <Collections entry={entry} />
  const info = projectInfo(name)
  if (!info.tables.length) return <StateBlock status={{ kind: 'empty', text: 'У проекта ещё нет таблиц.' }} />
  const width = 196
  const gap = 36
  const positions = new Map(info.tables.map((table, index) => [table.name, { x: 16 + (index % 3) * (width + gap), y: 16 + Math.floor(index / 3) * 190 }]))
  const height = 32 + Math.ceil(info.tables.length / 3) * 190
  return (
    <Panel title={<>Схема <DemoBadge what="таблицы и строки" /></>} aside={<span className="muted">{info.tables.length} {plural(info.tables.length, ['таблица', 'таблицы', 'таблиц'])}</span>}>
      <div className="schema" style={{ height }}>
        <svg className="schema__links" width="100%" height={height} aria-hidden="true">
          {info.tables.flatMap((table) =>
            table.references.map((target) => {
              const from = positions.get(table.name)!
              const to = positions.get(target)
              if (!to) return null
              // Leave from the row of the reference column (users → user_id), enter at the target's header.
              const singular = target.replace(/s$/, '')
              const row = Math.max(0, table.columns.findIndex((column) => column === `${singular}_id`))
              const fromY = from.y + ROW_TOP + row * ROW_STEP + ROW_STEP / 2
              const toY = to.y + ROW_TOP / 2
              const sameColumn = from.x === to.x
              const rightward = to.x > from.x
              const fromX = sameColumn ? from.x : rightward ? from.x + width : from.x
              const toX = sameColumn ? to.x : rightward ? to.x : to.x + width
              const bend = sameColumn ? -28 : rightward ? gap / 2 + 8 : -(gap / 2 + 8)
              return <path key={`${table.name}-${target}`} d={`M${fromX} ${fromY} C ${fromX + bend} ${fromY}, ${toX - (sameColumn ? -bend : bend)} ${toY}, ${toX} ${toY}`} />
            }),
          )}
        </svg>
        {info.tables.map((table) => {
          const at = positions.get(table.name)!
          return (
            <div key={table.name} className="schema__table" style={{ left: at.x, top: at.y, width }}>
              <header>
                <span className="mono">{table.name}</span>
                <span className="muted">{compact(table.rows)}</span>
              </header>
              <ul>
                {table.columns.map((column) => (
                  <li key={column} className="mono">
                    {column}
                    {column.endsWith('_id') && <span className="schema__ref">→</span>}
                  </li>
                ))}
              </ul>
            </div>
          )
        })}
      </div>
    </Panel>
  )
}

const ProjectEvolution = ({ name }: { name: string }) => {
  const storage = useHiveStore((state) => state.hive.storage)
  const now = useNow()
  // The scenario's storage changes all belong to the shared catalog; on a real hive each names its app.
  const changes = (storage ?? []).filter((change) => change.app === name || !useHiveStore.getState().hive.apps.some((app) => app.name === change.app))
  return (
    <Panel title="Эволюция хранилища" aside={<span className="muted">каждое изменение — с эффектом в цифрах</span>}>
      {changes.length ? (
        <ol className="storage">
          {changes.map((change) => (
            <StorageChangeItem key={change.id} change={change} now={now} />
          ))}
        </ol>
      ) : (
        <StateBlock status={{ kind: 'empty', text: 'Изменений хранилища пока не было: запросы укладываются в норму.' }} />
      )}
    </Panel>
  )
}

const ProjectBudget = ({ name }: { name: string }) => {
  const info = projectInfo(name)
  const day = new Date().getDate()
  const spent = info.costPerDay * day
  const forecast = info.costPerDay * 30
  const over = forecast > info.budgetPerMonth
  return (
    <div className="grid grid--2">
      <Panel title={<>Расход и прогноз <DemoBadge what="стоимость" /></>}>
        <Facts
          items={[
            ['В день', money(info.costPerDay)],
            ['С начала месяца', money(spent)],
            ['Прогноз на месяц', <span className={over ? 'text-warn' : undefined}>{money(forecast)}</span>],
            ['Бюджет', money(info.budgetPerMonth)],
          ]}
        />
        <div className="budget-bar" aria-hidden="true">
          <span style={{ width: `${Math.min(100, (spent / info.budgetPerMonth) * 100)}%` }} />
          <i style={{ left: `${Math.min(100, (forecast / info.budgetPerMonth) * 100)}%` }} />
        </div>
        <p className="muted">{over ? 'Прогноз выше бюджета: улей раньше уйдёт в зимний режим.' : 'Прогноз укладывается в бюджет.'}</p>
      </Panel>
      <Panel title="Стоимость по функциям">
        <ul className="share-list">
          {info.costByFunction.map((item) => (
            <li key={item.name}>
              <span className="mono">{item.name}</span>
              <span className="share-list__bar">
                <span style={{ width: `${item.share * 100}%` }} />
              </span>
              <span className="num">{formatPercent(item.share)}</span>
            </li>
          ))}
        </ul>
        <h3 className="panel__subtitle">Уйдёт в зимний режим первым</h3>
        <ul className="plain-list">
          {info.winterSleeps.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </Panel>
    </div>
  )
}

/** One application: its life in one line, then tabs for connections, data, evolution and money. */
export const ProjectPage = () => {
  const { param, setScreen } = useHiveStore(useShallow((state) => ({ param: state.param, setScreen: state.setScreen })))
  const [name = '', rawTab] = (param ?? '').split('/')
  const tab: ProjectTab = TABS.some((item) => item.id === rawTab) ? (rawTab as ProjectTab) : 'overview'
  const cells = useDisplayedCells()
  const { report } = useApps()
  const entry = findApp(report, name)
  const floorName = useHiveStore((state) => state.hive.apps.find((app) => app.name === name || (entry && app.name === entry.id))?.name ?? null)
  const exists = !!floorName || !!entry
  const own = useMemo(() => (floorName ? Object.values(cells).filter((cell) => cell.app === floorName) : []), [cells, floorName])
  const info = projectInfo(floorName ?? name)

  if (!exists) {
    return (
      <Page>
        <PageHeader title={name || 'Проект'} crumbs={<a href="#/projects">Проекты</a>} />
        <StateBlock status={{ kind: 'empty', text: `Проекта «${name}» нет в этом улье. Возможно, он переехал в свой улей или ещё не подключён.`, action: <Button onClick={() => go('projects')}>Все проекты</Button> }} />
      </Page>
    )
  }

  const failing = own.filter((cell) => cell.status === 'error')
  return (
    <Page>
      <PageHeader
        crumbs={
          <>
            <a href="#/projects">Проекты</a> <span aria-hidden="true">›</span> <span>{name}</span>
          </>
        }
        title={name}
        lead={
          <>
            {info.ageDays} дней · {info.peaks} {plural(info.peaks, ['пик', 'пика', 'пиков'])} · {info.incidents} {plural(info.incidents, ['инцидент', 'инцидента', 'инцидентов'])} <DemoBadge what="история проекта" />
          </>
        }
        actions={
          <>
            {failing.length > 0 && <Chip tone="alarm">{failing.length} {STATUS_LABEL.error.toLowerCase()}</Chip>}
            <Button kind="secondary" onClick={() => go('sandbox', name)}>
              Открыть песочницу
            </Button>
          </>
        }
      />
      <Tabs label="Разделы проекта" items={TABS} value={tab} onChange={(id) => setScreen('project', undefined, id === 'overview' ? name : `${name}/${id}`)} />
      <div className="tab-body" key={tab}>
        {tab === 'overview' && <ProjectOverview name={name} cells={own} entry={entry} />}
        {tab === 'connections' && <ProjectConnections name={name} />}
        {tab === 'data' && <ProjectData name={floorName ?? name} entry={entry} />}
        {tab === 'evolution' && <ProjectEvolution name={name} />}
        {tab === 'budget' && <ProjectBudget name={floorName ?? name} />}
      </div>
    </Page>
  )
}
