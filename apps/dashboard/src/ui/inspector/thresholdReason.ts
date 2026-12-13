import type { HiveCell } from '@hive/contracts'
import { HISTORY_LENGTH, type CellMoment } from '../../state/history'
import { formatPercent } from '../format'
import { STATUS_LABEL } from '../labels'

/**
 * How long the cell has been in its current state, from the per-second history; null if unknown.
 * If the state fills the whole history, it began before the console started watching.
 */
export const secondsInState = (states: CellMoment[]) => {
  if (!states.length) return null
  const current = states[states.length - 1]
  let length = 0
  for (let i = states.length - 1; i >= 0 && states[i] === current; i--) length += 1
  return { seconds: length, sinceBeforeHistory: length === states.length }
}

const since = (time: ReturnType<typeof secondsInState>) => {
  if (time === null) return ''
  if (!time.sinceBeforeHistory) return ` ${time.seconds} с назад`
  return time.seconds >= HISTORY_LENGTH ? ' больше полутора минут назад' : ` не меньше ${time.seconds} с назад`
}

/**
 * Why the cell is doing what it does, in the terms of the reaction threshold (1): a cell works while
 * its group's queue is above its own threshold. Passing the threshold is not an alarm, it is the
 * reaction itself: the cell joins the work. The sentence says what happened and since when.
 */
export const thresholdReason = (cell: HiveCell, states: CellMoment[]) => {
  const queue = cell.queueDepth
  const threshold = cell.threshold
  if (queue === undefined || threshold === undefined) return null
  const levels = `Очередь группы ${formatPercent(queue)}, личный порог соты ${formatPercent(threshold)}`
  const time = secondsInState(states)

  if (cell.trembling) return `${levels}. Сота работает, но буксует на передаче: это тремор, улей уже знает о заторе.`
  if (cell.status === 'active' && queue > threshold) return `${levels}: очередь выше порога, поэтому сота взялась за работу${since(time)}.`
  if (cell.status === 'idle' && queue <= threshold) return `${levels}: очередь ниже порога, сота ждёт и включится, когда очередь дорастёт до него.`
  if (cell.status === 'asleep') return `${levels}. Сота спит в зимнем режиме: порог не действует, пока улей не разбудит мантию.`
  if (cell.status === 'active' || cell.status === 'idle')
    return `${levels}. Сота сменила состояние раньше, чем пришёл новый замер очереди; цифры сойдутся со следующим сигнальным вектором.`
  return `${levels}. Порог сейчас не действует: ${STATUS_LABEL[cell.status].toLowerCase()}.`
}

/** The group-level consequence: how many cells the queue has pulled into work. */
export const groupReaction = (siblings: HiveCell[]) => {
  const working = siblings.filter((cell) => cell.status === 'active').length
  const counted = siblings.filter((cell) => cell.threshold !== undefined).length
  if (!counted) return null
  return `В группе работают ${working} из ${siblings.length}. Растёт очередь, и в работу втягиваются соты с порогом выше.`
}
