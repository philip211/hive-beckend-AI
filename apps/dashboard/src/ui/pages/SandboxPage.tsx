import { useMemo, useState } from 'react'
import { SANDBOX_ROLES, SANDBOX_TABLES } from '../../demo/demo'
import { useConsole } from '../../state/console'
import { Button, Chip, CopyButton, DataTable, Page, PageHeader, Panel, Select, StateBlock, Tabs } from '../kit/kit'

type Op = 'eq' | 'neq' | 'gt' | 'lt' | 'contains'
type Filter = { column: string; op: Op; value: string }

const OPS: { id: Op; label: string; sdk: string; rest: string }[] = [
  { id: 'eq', label: '=', sdk: 'eq', rest: 'eq' },
  { id: 'neq', label: '≠', sdk: 'neq', rest: 'neq' },
  { id: 'gt', label: '>', sdk: 'gt', rest: 'gt' },
  { id: 'lt', label: '<', sdk: 'lt', rest: 'lt' },
  { id: 'contains', label: 'содержит', sdk: 'like', rest: 'like' },
]

type Lang = 'js' | 'csharp' | 'curl'

const matches = (cell: string | number | boolean, filter: Filter) => {
  const left = String(cell)
  const right = filter.value
  const number = Number(right)
  switch (filter.op) {
    case 'eq':
      return left === right
    case 'neq':
      return left !== right
    case 'gt':
      return Number(cell) > number
    case 'lt':
      return Number(cell) < number
    case 'contains':
      return left.toLowerCase().includes(right.toLowerCase())
  }
}

/** Personal data is masked in answers: the first character, then dots. */
const mask = (value: string | number | boolean) => {
  const text = String(value)
  return text.length <= 1 ? '•' : `${text[0]}${'•'.repeat(Math.min(8, text.length - 1))}`
}

const literal = (value: string) => (value !== '' && !Number.isNaN(Number(value)) ? value : `'${value.replaceAll("'", "\\'")}'`)

const codeFor = (lang: Lang, table: string, filters: Filter[], limit: number) => {
  const active = filters.filter((filter) => filter.value !== '')
  if (lang === 'js') {
    const where = active.map((filter) => `  .${OPS.find((op) => op.id === filter.op)!.sdk}('${filter.column}', ${literal(filter.op === 'contains' ? `%${filter.value}%` : filter.value)})`)
    return [`const rows = await hive.data('${table}')`, ...where, `  .limit(${limit})`, '  .get()'].join('\n')
  }
  if (lang === 'csharp') {
    const where = active.map((filter) => `    .Where("${filter.column}", "${OPS.find((op) => op.id === filter.op)!.sdk}", ${literal(filter.value).replaceAll("'", '"')})`)
    return [`var rows = await hive.Data("${table}")`, ...where, `    .Limit(${limit})`, '    .GetAsync();'].join('\n')
  }
  const query = [...active.map((filter) => `${encodeURIComponent(filter.column)}=${OPS.find((op) => op.id === filter.op)!.rest}.${encodeURIComponent(filter.op === 'contains' ? `*${filter.value}*` : filter.value)}`), `limit=${limit}`].join('&')
  return `curl "https://hive.example.com/v1/data/${table}?${query}" \\\n  -H "Authorization: Bearer $HIVE_TOKEN"`
}

/**
 * Check data without writing code: pick a table, build a filter with the mouse, see the answer and the
 * code that asks the same thing. Queries run as a chosen role, to see row rules at work.
 */
export const SandboxPage = () => {
  const tables = Object.keys(SANDBOX_TABLES)
  const developer = useConsole((state) => state.prefs.developer)
  const [table, setTable] = useState(tables[0])
  const [filters, setFilters] = useState<Filter[]>([{ column: 'status', op: 'eq', value: 'new' }])
  const [role, setRole] = useState<(typeof SANDBOX_ROLES)[number]>(SANDBOX_ROLES[1])
  const [lang, setLang] = useState<Lang>('js')
  const [view, setView] = useState<'table' | 'json'>('table')
  const [limit, setLimit] = useState(20)
  const [ran, setRan] = useState(0)
  const source = SANDBOX_TABLES[table]

  const result = useMemo(() => {
    void ran
    if (role === 'анонимный') return { denied: 'Анонимному нельзя читать эту таблицу: правило доступа пускает только вошедших.' as string, rows: [] }
    let rows = source.rows.filter((row) => filters.every((filter) => filter.value === '' || !source.columns.includes(filter.column) || matches(row[filter.column], filter)))
    // The signed-in user sees only their own rows where a table has an owner column.
    if (role === 'вошедший u-12' && source.columns.includes('user_id')) rows = rows.filter((row) => row.user_id === 'u-12')
    return { denied: null, rows: rows.slice(0, limit).map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, source.personal.includes(key) ? mask(value) : value]))) }
  }, [source, filters, role, limit, ran])

  const code = codeFor(lang, table, filters, limit)

  return (
    <Page wide>
      <PageHeader
        title="Песочница запросов"
        demo="примерные строки таблиц"
        lead="Запрос мышкой — ответ и код, который делает то же самое. Персональные данные в ответе скрыты."
      />
      <div className="sandbox">
        <Panel title="Таблица">
          <ul className="pick-list" role="listbox" aria-label="Таблицы">
            {tables.map((name) => (
              <li key={name}>
                <button
                  type="button"
                  role="option"
                  aria-selected={name === table}
                  onClick={() => {
                    setTable(name)
                    setFilters([])
                  }}
                >
                  <span className="mono">{name}</span>
                  <span className="muted">{SANDBOX_TABLES[name].rows.length}</span>
                </button>
              </li>
            ))}
          </ul>
          <Select label="Выполнять от имени" value={role} options={SANDBOX_ROLES.map((item) => ({ id: item, label: item }))} onChange={setRole} />
        </Panel>

        <Panel title="Фильтр" aside={<Button kind="quiet" icon="plus" onClick={() => setFilters([...filters, { column: source.columns[0], op: 'eq', value: '' }])}>Условие</Button>}>
          {filters.length === 0 && <p className="muted">Без условий: все строки, до лимита.</p>}
          <ul className="filters">
            {filters.map((filter, index) => (
              <li key={index}>
                <select className="input" aria-label="Колонка" value={filter.column} onChange={(event) => setFilters(filters.map((item, i) => (i === index ? { ...item, column: event.target.value } : item)))}>
                  {source.columns.map((column) => (
                    <option key={column}>{column}</option>
                  ))}
                </select>
                <select className="input" aria-label="Условие" value={filter.op} onChange={(event) => setFilters(filters.map((item, i) => (i === index ? { ...item, op: event.target.value as Op } : item)))}>
                  {OPS.map((op) => (
                    <option key={op.id} value={op.id}>
                      {op.label}
                    </option>
                  ))}
                </select>
                <input className="input mono" aria-label="Значение" value={filter.value} onChange={(event) => setFilters(filters.map((item, i) => (i === index ? { ...item, value: event.target.value } : item)))} />
                <button type="button" className="icon-btn" aria-label="Убрать условие" onClick={() => setFilters(filters.filter((_, i) => i !== index))}>
                  ×
                </button>
              </li>
            ))}
          </ul>
          <div className="sandbox__limit">
            <label className="field__label" htmlFor="sandbox-limit">
              Лимит
            </label>
            <input id="sandbox-limit" className="input mono" type="number" min={1} max={100} value={limit} onChange={(event) => setLimit(Math.max(1, Math.min(100, Number(event.target.value) || 1)))} />
            <Button kind="primary" onClick={() => setRan(ran + 1)}>
              Выполнить
            </Button>
          </div>
          <h3 className="panel__subtitle">Код</h3>
          <Tabs<Lang> label="Язык кода" items={[{ id: 'js', label: 'JS' }, { id: 'csharp', label: 'C#' }, { id: 'curl', label: 'curl' }]} value={lang} onChange={setLang} />
          <div className="code-block">
            <pre className="mono">{code}</pre>
            <CopyButton text={code} label="Скопировать код" />
          </div>
        </Panel>

        <Panel
          title="Ответ"
          aside={
            <>
              {source.personal.length > 0 && <Chip tone="warn">скрыто: {source.personal.join(', ')}</Chip>}
              <Tabs label="Вид ответа" items={[{ id: 'table', label: 'Таблица' }, { id: 'json', label: 'JSON' }]} value={view} onChange={setView} />
            </>
          }
        >
          {result.denied ? (
            <StateBlock status={{ kind: 'error', text: result.denied, detail: developer ? `role=${role} table=${table} policy=${table}_read_authenticated` : undefined }} />
          ) : view === 'json' ? (
            <div className="code-block">
              <pre className="mono">{JSON.stringify(result.rows, null, 2)}</pre>
            </div>
          ) : (
            <DataTable
              label="Ответ"
              rows={result.rows}
              rowKey={(row) => String(row.id)}
              empty={<StateBlock status={{ kind: 'empty', text: 'Ни одна строка не подошла под условия. Ослабьте фильтр или смените роль.' }} />}
              columns={source.columns.map((column) => ({
                key: column,
                label: column,
                numeric: typeof source.rows[0]?.[column] === 'number',
                render: (row: Record<string, string | number | boolean>) => <span className="mono">{String(row[column])}</span>,
                sort: (row: Record<string, string | number | boolean>) => row[column] as string | number,
              }))}
            />
          )}
          <p className="muted sandbox__count">{result.rows.length} строк · от имени «{role}»</p>
        </Panel>
      </div>
    </Page>
  )
}
