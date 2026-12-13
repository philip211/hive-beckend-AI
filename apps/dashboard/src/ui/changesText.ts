import type { ChangeItem, ChangesReport } from '@hive/contracts'
import { plural } from './format'

/** «Что изменилось» in words: times in the viewer's clock, the norm, and the empty list. */

const time = (at: number) => new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
const today = (at: number, now: number) => new Date(at).toDateString() === new Date(now).toDateString()
const clock = (at: number, now: number) => (today(at, now) ? time(at) : `вчера ${time(at)}`)
const atText = (at: number, now: number) => (today(at, now) ? `в ${time(at)}` : `вчера в ${time(at)}`)

/** When it happened, in the viewer's time zone: the server sends moments, never clock text. */
export const whenText = (item: ChangeItem, now: number) => {
  if (item.kind === 'anomaly') {
    if (item.endedAt !== null) return `${clock(item.startedAt, now)}–${clock(item.endedAt, now)}`
    return today(item.startedAt, now) ? `с ${time(item.startedAt)}, продолжается` : `с ${time(item.startedAt)} вчера, продолжается`
  }
  const last = item.endedAt ?? item.startedAt
  return item.count > 1 ? `последний раз ${atText(last, now)}` : atText(last, now)
}

const minutesText = (ms: number) => {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes < 120 ? `${minutes} мин` : `${Math.round(minutes / 60)} ч`
}

/** What the norm is measured against, and what is still missing for a better one. */
export const baselineText = (report: ChangesReport) => {
  const demo = report.demo ? ' История демо-сценария.' : ''
  switch (report.baseline) {
    case 'week':
      return `Норма — этот час недели по прошлым неделям.${demo}`
    case 'day':
      return `Норма — этот час по последним дням; недельной истории ещё нет.${demo}`
    case 'hour':
      return `Норма пока по последнему часу: история за ${minutesText(report.generatedAt - (report.historySince ?? report.generatedAt))}, по дням — когда она дорастёт до трёх суток.${demo}`
    default:
      return report.historySince === null
        ? `Истории ещё нет: улей начинает её писать.${demo}`
        : `Норма набирается: история за ${minutesText(report.generatedAt - report.historySince)}, отклонения улей начнёт замечать ${atText(report.baselineReadyAt ?? report.generatedAt, report.generatedAt)}.${demo}`
  }
}

/** The empty list is the good news, said plainly; while there is no norm, it does not claim more than it knows. */
export const emptyText = (report: ChangesReport, hours: number) => {
  const period = `${hours} ${plural(hours, ['час', 'часа', 'часов'])}`
  return report.baseline ? `Ничего необычного за ${period}.` : `Событий за ${period} не было. Отклонений пока не видно: нормы ещё нет.`
}
