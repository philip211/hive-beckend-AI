import type { HiveCell, HiveState } from '@hive/contracts'
import { plural } from './format'
import { LADDER_LABEL, THREAT_LABEL } from './labels'
import { waitingStorage } from './storage'

export type AttentionTone = 'ember' | 'honey' | 'frost' | 'dusk' | 'slate'

/** Where an item leads: a mechanism that explains it, a group, one cell, or the storage evolution. */
export type AttentionTarget = { mechanism: number } | { group: string } | { cellId: string } | { storage: true }

export type AttentionItem = { key: string; tone: AttentionTone; title: string; detail: string; target: AttentionTarget }

const SEVERITY: AttentionTone[] = ['ember', 'honey', 'slate', 'frost', 'dusk']

const CELLS: [string, string, string] = ['сота', 'соты', 'сот']

const byGroup = (cells: HiveCell[]) => {
  const groups = new Map<string, HiveCell[]>()
  cells.forEach((cell) => groups.set(cell.group, [...(groups.get(cell.group) ?? []), cell]))
  return [...groups.entries()].sort((a, b) => b[1].length - a[1].length)
}

/**
 * Everything on the overview that needs a person's eyes, most urgent first.
 * Calm parts of the hive are not listed at all: an empty list means all is well.
 */
export const attentionItems = (hive: HiveState, cells: HiveCell[]): AttentionItem[] => {
  const items: AttentionItem[] = []

  if (hive.threat >= 1) {
    items.push({
      key: 'threat',
      tone: hive.threat >= 2 ? 'ember' : 'honey',
      title: `Угроза ${hive.threat} из 3`,
      detail: THREAT_LABEL[hive.threat],
      target: { mechanism: 8 },
    })
  }

  hive.breakers.forEach((breaker) => {
    if (breaker.state === 'closed') return
    items.push({
      key: `breaker-${breaker.name}`,
      tone: breaker.state === 'open' ? 'ember' : 'honey',
      title: breaker.state === 'open' ? `${breaker.name} не отвечает` : `${breaker.name} пробует снова`,
      detail: breaker.state === 'open' ? `Брейкер разомкнут, трафик идёт через ${breaker.fallback}` : 'Брейкер пропускает пробные запросы',
      target: { mechanism: 4 },
    })
  })

  // Failing cells, by group: one cell opens itself, several open their group.
  byGroup(cells.filter((cell) => cell.status === 'error'))
    .slice(0, 3)
    .forEach(([group, failing]) => {
      items.push({
        key: `error-${group}`,
        tone: 'ember',
        title: failing.length === 1 ? `${failing[0].name} упала с ошибкой` : `${group}: ${failing.length} ${plural(failing.length, CELLS)} с ошибкой`,
        detail: failing.length === 1 ? `Группа ${group}` : 'Откройте группу, чтобы увидеть, какие',
        target: failing.length === 1 ? { cellId: failing[0].id } : { group },
      })
    })

  if (hive.queen.state !== 'alive') {
    items.push({
      key: 'queen',
      tone: 'honey',
      title: hive.queen.state === 'silent' ? 'Матка молчит' : 'Выборы матки',
      detail:
        hive.queen.state === 'silent'
          ? 'Соты работают по последним правилам'
          : `Резерв выбирает из ${hive.queen.candidates?.length ?? 0} кандидатов`,
      target: { mechanism: 10 },
    })
  }

  const trembling = cells.filter((cell) => cell.trembling)
  if (trembling.length) {
    items.push({
      key: 'tremble',
      tone: 'honey',
      title: `Тремор: ${trembling.length} ${plural(trembling.length, CELLS)}`,
      // The fact only: whether the hive moves instances to help depends on regulation being on.
      detail: 'Затор на передаче: ожидание выше нормы, сота подала сигнал тремора',
      target: { mechanism: 3 },
    })
  }

  if (hive.ladder >= 1) {
    items.push({ key: 'ladder', tone: 'honey', title: 'Гомеостаз', detail: LADDER_LABEL[hive.ladder], target: { mechanism: 6 } })
  }

  if (hive.swarm?.stage === 'migrating') {
    items.push({
      key: 'swarm',
      tone: 'honey',
      title: `Роение «${hive.swarm.app}»`,
      detail: `Переехало ${Math.round(hive.swarm.progress * 100)}% данных и трафика`,
      target: { mechanism: 12 },
    })
  }

  const offline = cells.filter((cell) => cell.status === 'offline')
  if (offline.length) {
    items.push({
      key: 'offline',
      tone: 'slate',
      title: `Отключено ${offline.length} ${plural(offline.length, CELLS)}`,
      detail: `Больше всего в группе ${byGroup(offline)[0][0]}`,
      target: offline.length === 1 ? { cellId: offline[0].id } : { group: byGroup(offline)[0][0] },
    })
  }

  const quarantined = cells.filter((cell) => cell.status === 'quarantine')
  if (quarantined.length) {
    items.push({
      key: 'quarantine',
      tone: 'frost',
      title: `На карантине ${quarantined.length} ${plural(quarantined.length, CELLS)}`,
      detail: 'Гигиена сохраняет логи и пересоздаёт их из шаблона',
      target: { mechanism: 9 },
    })
  }

  if (hive.plan?.status === 'voting') {
    const passed = hive.plan.checks.filter((check) => check.state === 'passed').length
    const awaiting = hive.plan.checks.some((check) => check.key === 'human' && check.state === 'running')
    // A class C plan the machines have passed waits for a person: that is a request, not news.
    if (awaiting) {
      items.push({
        key: 'plan',
        tone: 'honey',
        title: 'Матка ждёт подтверждения',
        detail: `«${hive.plan.title}»: машинные проверки пройдены, решение за человеком`,
        target: { mechanism: 5 },
      })
    } else items.push({
      key: 'plan',
      tone: 'frost',
      title: `План матки: ${hive.plan.title}`,
      detail: `Кворум ${passed} из ${hive.plan.checks.length} проверок`,
      target: { mechanism: 5 },
    })
  }

  // Storage evolution (ADR-0009): a change the machines have checked and only a person may apply.
  const waiting = waitingStorage(hive.storage)
  if (waiting.length) {
    items.push({
      key: 'storage',
      tone: 'honey',
      title: waiting.length === 1 ? 'Хранилище ждёт решения' : `Хранилище: ${waiting.length} ${plural(waiting.length, ['изменение ждёт', 'изменения ждут', 'изменений ждут'])} решения`,
      detail:
        waiting.length === 1
          ? `«${waiting[0].title}»: проверки пройдены, откатить трудно, поэтому решает человек`
          : waiting.map((change) => change.title).join('; '),
      target: { storage: true },
    })
  }

  if (hive.mode === 'winter') {
    const asleep = cells.filter((cell) => cell.status === 'asleep').length
    items.push({
      key: 'winter',
      tone: 'dusk',
      title: 'Зима: работает только ядро',
      detail: `${asleep} ${plural(asleep, CELLS)} мантии спят до весны`,
      target: { mechanism: 7 },
    })
  }

  return items.sort((a, b) => SEVERITY.indexOf(a.tone) - SEVERITY.indexOf(b.tone))
}
