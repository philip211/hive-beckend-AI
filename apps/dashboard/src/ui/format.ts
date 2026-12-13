const integer = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })

export const formatInteger = (value: number) => integer.format(Math.round(value))

export const formatPercent = (share: number) => `${Math.round(share * 100)}%`

/** For small promises such as an error rate of 0.001: «0,1%», not «0%». */
export const formatFinePercent = (share: number) => `${(share * 100).toLocaleString('ru-RU', { maximumFractionDigits: 2 })}%`

export const formatClock = (timestamp: number) =>
  new Date(timestamp).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' })

/** "сейчас", "12 с назад", "3 мин назад", then the clock time. */
export const formatAgo = (timestamp: number, now: number) => {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000))
  if (seconds < 3) return 'сейчас'
  if (seconds < 60) return `${seconds} с назад`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} мин назад`
  return formatClock(timestamp)
}

/** Russian plural: plural(4, ['экземпляр', 'экземпляра', 'экземпляров']) → 'экземпляра'. */
export const plural = (count: number, [one, few, many]: [string, string, string]) => {
  const tens = Math.abs(count) % 100
  const units = tens % 10
  if (tens > 10 && tens < 20) return many
  if (units === 1) return one
  if (units >= 2 && units <= 4) return few
  return many
}

const SIZE_UNITS = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ']

/** «137 МБ», «1,4 ГБ»: one decimal below ten, none above. */
export const formatBytes = (bytes: number) => {
  let value = Math.max(0, bytes)
  let unit = 0
  while (value >= 1024 && unit < SIZE_UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toLocaleString('ru-RU', { maximumFractionDigits: value < 10 && unit > 0 ? 1 : 0 })} ${SIZE_UNITS[unit]}`
}
