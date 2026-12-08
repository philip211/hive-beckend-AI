const integer = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 0 })

export const formatInteger = (value: number) => integer.format(Math.round(value))

export const formatPercent = (share: number) => `${Math.round(share * 100)}%`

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
