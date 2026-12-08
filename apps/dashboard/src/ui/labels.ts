import type { ConnectionState, HiveEvent, HiveEventKind } from '../state/hiveStore'
import type {
  Breaker,
  CellStatus,
  CellTier,
  HiveCell,
  LadderStep,
  QuorumCheckKey,
  QuorumCheckState,
  RolloutStage,
  ThreatLevel,
} from '@hive/contracts'

/** Every word the interface shows about hive state, in one place so the vocabulary stays consistent. */

export const CONNECTION_LABEL: Record<ConnectionState, string> = {
  connecting: 'Подключаемся к улью',
  live: 'В эфире',
  mock: 'Демо-сценарий',
  reconnecting: 'Связь потеряна, переподключаемся',
  incompatible: 'Улей говорит на новой версии протокола, обновите дашборд',
}

export const STATUS_LABEL: Record<CellStatus, string> = {
  active: 'Работает',
  idle: 'Ждёт работы',
  error: 'Ошибка',
  offline: 'Отключена',
  quarantine: 'На карантине',
  asleep: 'Спит до весны',
}

export const TIER_LABEL: Record<CellTier, string> = {
  core: 'Ядро',
  mantle: 'Мантия',
}

export const STAGE_LABEL: Record<RolloutStage, string> = {
  canary: 'тестовый трафик',
  partial: 'часть трафика',
  full: 'весь трафик',
}

export const THREAT_LABEL: Record<ThreatLevel, string> = {
  0: 'спокойно',
  1: 'настороже',
  2: 'тревога: стража строже',
  3: 'атака: дополнительная проверка',
}

export const LADDER_LABEL: Record<LadderStep, string> = {
  0: 'SLO в норме',
  1: 'отвечаем из кеша',
  2: 'добавляем экземпляры',
  3: 'упрощаем ответы',
  4: 'сбрасываем фоновую нагрузку',
}

export const LADDER_STEPS = ['Кеш', 'Экземпляры', 'Упрощение', 'Сброс фона'] as const

export const CHECK_LABEL: Record<QuorumCheckKey, string> = {
  policy: 'Политика стражи',
  'dry-run': 'Сухой прогон на копии',
  reviewer: 'Второй проверяющий',
  canary: 'Канарейка на 5% трафика',
}

export const CHECK_STATE_LABEL: Record<QuorumCheckState, string> = {
  pending: 'ждёт',
  running: 'идёт',
  passed: 'пройдена',
  failed: 'не пройдена',
}

export const BREAKER_LABEL: Record<Breaker['state'], string> = {
  closed: 'замкнут',
  open: 'разомкнут',
  'half-open': 'пробует снова',
}

/** Tone of an event's marker in the feed. */
export const EVENT_TONE: Record<HiveEventKind, 'ember' | 'honey' | 'glacier' | 'frost' | 'dusk' | 'slate'> = {
  error: 'ember',
  alarm: 'ember',
  quarantine: 'ember',
  offline: 'slate',
  tremble: 'honey',
  'queen-silent': 'honey',
  'queen-elected': 'honey',
  winter: 'dusk',
  spring: 'glacier',
  recovered: 'glacier',
  respawn: 'glacier',
  promoted: 'glacier',
  'plan-proposed': 'frost',
  'plan-approved': 'frost',
  'plan-rejected': 'ember',
  'stop-signal': 'honey',
  'breaker-open': 'ember',
  'breaker-closed': 'glacier',
  'swarm-started': 'honey',
  'swarm-settled': 'honey',
}

/** One feed line: an optional subject (a cell name, shown bold) and the rest of the sentence. */
export const describeEvent = (event: HiveEvent, cells: Record<string, HiveCell>) => {
  const cell = event.cellId ? cells[event.cellId] : undefined
  const name = cell?.name ?? event.cellId ?? ''
  const detail = event.detail ?? ''

  switch (event.kind) {
    case 'error':
      return { subject: name, text: 'упала с ошибкой' }
    case 'offline':
      return { subject: name, text: 'отключилась' }
    case 'recovered':
      return { subject: name, text: 'снова в строю' }
    case 'tremble':
      return { subject: name, text: 'дрожит: затор на передаче' }
    case 'quarantine':
      return { subject: name, text: detail ? `на карантине: ${detail}` : 'на карантине' }
    case 'respawn':
      return { subject: name, text: 'пересоздана из шаблона' }
    case 'promoted':
      return { subject: cell?.group ?? name, text: `новая версия получает ${detail}` }
    case 'alarm':
      return { text: `Тревога, уровень угрозы ${detail}: стража строже` }
    case 'queen-silent':
      return { text: 'Матка молчит, соты работают по последним правилам' }
    case 'queen-elected':
      return { text: `Выбрана новая матка: ${detail}` }
    case 'winter':
      return { text: 'Зимний режим: мантия засыпает, ядро работает' }
    case 'spring':
      return { text: 'Весна: мантия просыпается и разбирает очередь' }
    case 'plan-proposed':
      return { text: `Матка предлагает план: ${detail}` }
    case 'plan-approved':
      return { text: `План принят кворумом: ${detail}` }
    case 'plan-rejected':
      return { text: `План отклонён: ${detail}` }
    case 'stop-signal':
      return { text: `Стоп-сигнал: конкурирующий план «${detail}» остановлен` }
    case 'breaker-open':
      return { subject: detail, text: 'не отвечает: брейкер разомкнут, работаем через запасной путь' }
    case 'breaker-closed':
      return { subject: detail, text: 'снова отвечает: брейкер замкнут' }
    case 'swarm-started':
      return { text: `Роение: «${detail}» переезжает в собственный улей` }
    case 'swarm-settled':
      return { text: `Рой осел: у «${detail}» свой улей, общий разгружен` }
  }
}
