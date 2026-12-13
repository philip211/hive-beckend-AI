import type { StorageChange } from '@hive/contracts'

type Metric = { label: string; unit: string; digits: number }

/** How each forecast metric reads in the interface. */
const METRICS: Record<string, Metric> = {
  statement_mean_ms: { label: 'запрос', unit: 'мс', digits: 1 },
  write_overhead_percent: { label: 'запись медленнее на', unit: '%', digits: 1 },
  route_db_reads_per_s: { label: 'чтений базы в секунду', unit: '', digits: 1 },
  rows_in_newest_partition: { label: 'строк в свежей партиции', unit: '', digits: 0 },
}

const number = (value: number, digits: number) =>
  new Intl.NumberFormat('ru-RU', { maximumFractionDigits: Math.abs(value) >= 100 ? 0 : digits }).format(value)

const withUnit = (text: string, unit: string) => (unit === '%' ? `${text}%` : unit ? `${text} ${unit}` : text)

export type ForecastLine = { key: string; label: string; forecast: string; measured: string | null }

/**
 * One line per forecast metric: «запрос: 380 → 12 мс», and what was measured once the change is applied.
 * A write overhead is a cost from zero, so it reads as one number.
 */
export const forecastLines = (change: Pick<StorageChange, 'forecast' | 'measured'>): ForecastLine[] =>
  change.forecast.map((item) => {
    const metric = METRICS[item.metric] ?? { label: item.metric, unit: '', digits: 1 }
    const fromZero = item.from === 0 && item.metric === 'write_overhead_percent'
    const forecast = fromZero
      ? withUnit(number(item.to, metric.digits), metric.unit)
      : `${number(item.from, metric.digits)} → ${withUnit(number(item.to, metric.digits), metric.unit)}`
    const measured = change.measured?.find((entry) => entry.metric === item.metric)
    return {
      key: item.metric,
      label: metric.label,
      forecast,
      measured: measured ? withUnit(number(measured.value, metric.digits), metric.unit) : null,
    }
  })

/** Changes a person has to decide, for «Требует внимания». */
export const waitingStorage = (changes: StorageChange[] | undefined) => (changes ?? []).filter((change) => change.status === 'waiting')
