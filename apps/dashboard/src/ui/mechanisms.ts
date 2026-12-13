import type { Dance, HiveEvent } from '../state/hiveStore'
import type { HiveCell, HiveState } from '@hive/contracts'
import { plural } from './format'
import { BREAKER_LABEL, LADDER_LABEL, THREAT_LABEL } from './labels'

/** One mechanism of the catalogue: what bees do, what the backend does, and how the sphere shows it. */
export type Mechanism = {
  number: number
  title: string
  bees: string
  backend: string
  sphere: string
}

export const MECHANISMS: Mechanism[] = [
  {
    number: 1,
    title: 'Порог реакции',
    bees: 'Каждая пчела берётся за дело, когда стимул выше её личного порога. Молодые работают внутри, старшие вылетают наружу.',
    backend: 'Сота берёт задачи, когда очередь её группы выше её порога. Новая версия проходит путь: тестовый трафик, часть, весь.',
    sphere: 'Сота загорается, когда очередь перешла её порог. Пунктирная рамка у версии, которая ещё не получила весь трафик.',
  },
  {
    number: 2,
    title: 'Танцпол',
    bees: 'Разведчица танцует тем дольше, чем лучше источник. Свободные пчёлы идут за самым длинным танцем.',
    backend: 'Приложения объявляют ценность на единицу задержки, свободные экземпляры переходят к самому выгодному.',
    sphere: 'От танцующей соты к позванным летят медовые кометы.',
  },
  {
    number: 3,
    title: 'Тремор-танец',
    bees: 'Если приёмщицы не успевают, сборщица дрожит, и больше пчёл переходит на приём.',
    backend: 'Ожидание передачи выше нормы: сота сигналит hive.tremble, и на приём переводятся экземпляры.',
    sphere: 'Сота светится медовым и дрожит, пока затор не рассосётся; от неё к ядру уходит импульс.',
  },
  {
    number: 4,
    title: 'Стоп-сигнал',
    bees: 'Пчела толкает танцующую к опасному источнику, и танец стихает. Из двух вариантов побеждает первый, набравший кворум.',
    backend: 'Брейкер отрезает сбоящую зависимость и пускает трафик в запасной путь. Конкурирующий план останавливается.',
    sphere: 'В месте сбоя проходит красная рябь, при восстановлении светлая. Без модели матка планирует по библиотеке: плазма гаснет, в ядре остаётся кристалл.',
  },
  {
    number: 5,
    title: 'Кворум',
    bees: 'Рой переезжает, когда у одного варианта дома собралось достаточно разведчиц.',
    backend: 'План матки применяется, только когда прошли все независимые проверки; необратимый план ещё ждёт подтверждения человека.',
    sphere: 'Вокруг ядра по огоньку на каждую проверку в работе; пока план ждёт человека, ядро обводит медленное кольцо. Принятый план расходится импульсами к сотам, выкатка идёт пунктиром.',
  },
  {
    number: 6,
    title: 'Терморегуляция',
    bees: 'Пчёлы греют и охлаждают расплод, удерживая его температуру в узких пределах.',
    backend: 'Лестница гомеостаза от дешёвого к дорогому: кеш, экземпляры, упрощение ответов, сброс фона. Расплод держит строгий SLO.',
    sphere: 'Кольцо внутри сот расплода: им положен строгий SLO.',
  },
  {
    number: 7,
    title: 'Зимний клуб',
    bees: 'Зимой пчёлы сбиваются в клуб вокруг матки, внешний слой утепляет внутренний.',
    backend: 'Режим выживания: мантия засыпает, задачи ждут в очереди, работает только ядро.',
    sphere: 'Мантия гаснет до индиго, сфера сжимается, ядро тускнеет и остывает, идёт снег.',
  },
  {
    number: 8,
    title: 'Стража и тревога',
    bees: 'Стражницы проверяют каждого входящего, феромон тревоги поднимает весь улей.',
    backend: 'Аномалии поднимают уровень угрозы; со второго уровня на входе дополнительная проверка.',
    sphere: 'Ореол и ядро краснеют, тревога пробегает волнами по сфере, по краю экрана проходит красный импульс.',
  },
  {
    number: 9,
    title: 'Гигиена',
    bees: 'Пчёлы-гигиенистки находят и вычищают больной расплод.',
    backend: 'Сбоящая сота уходит на карантин с логами, взамен её пересоздают из шаблона.',
    sphere: 'Кольцо обхода идёт от полюса к полюсу, найденные соты вспыхивают; на карантине сота проседает со штриховкой.',
  },
  {
    number: 10,
    title: 'Матка',
    bees: 'Матка не командует: её феромон говорит улью, что всё в порядке. Без неё рабочие выводят новую.',
    backend: 'Пульс hive.queen.heartbeat. При молчании соты работают по последним правилам, резерв выбирает лидера.',
    sphere: 'Ядро дышит янтарём и бьётся с пульсом, посылая волну к сотам. Молчащая матка гаснет; на выборах вокруг летают кандидаты, победительница разгорается заново.',
  },
  {
    number: 11,
    title: 'Стигмергия',
    bees: 'Пчёлы договариваются через следы в общей среде, без приказов.',
    backend: 'Общий журнал событий: каждая сота оставляет следы и читает чужие.',
    sphere: 'Соты из свежих записей журнала подсвечены и гаснут за полминуты.',
  },
  {
    number: 12,
    title: 'Роение',
    bees: 'Разросшийся улей делится: часть пчёл улетает основывать новый.',
    backend: 'Приложение, переросшее общий улей, переезжает в собственный вместе с данными и трафиком.',
    sphere: 'Рядом вырастает дочерний улей, к нему летит рой.',
  },
]

export type LiveContext = {
  hive: HiveState
  cells: HiveCell[]
  events: HiveEvent[]
  dances: Dance[]
  /** performance.now() and Date.now() at the moment of reading. */
  clock: number
  now: number
}

const CELLS: [string, string, string] = ['сота', 'соты', 'сот']

/** One line of live status per mechanism, and whether it is at work right now. */
export const liveStatus = (number: number, { hive, cells, events, dances, clock, now }: LiveContext): { text: string; busy: boolean } => {
  const count = (test: (cell: HiveCell) => boolean) => cells.filter(test).length
  switch (number) {
    case 1: {
      const active = count((cell) => cell.status === 'active')
      return { text: `очередь выше порога у ${active} ${plural(active, CELLS)}`, busy: false }
    }
    case 2: {
      const recent = dances.filter((dance) => clock - dance.at < 60_000).length
      const fresh = !!dances[0] && clock - dances[0].at < 6000
      return { text: recent ? `${recent} ${plural(recent, ['танец', 'танца', 'танцев'])} за минуту` : 'танцев не было', busy: fresh }
    }
    case 3: {
      const trembling = count((cell) => !!cell.trembling)
      return { text: trembling ? `дрожат ${trembling} ${plural(trembling, CELLS)}` : 'заторов нет', busy: trembling > 0 }
    }
    case 4: {
      const tripped = hive.breakers.filter((breaker) => breaker.state !== 'closed')
      return {
        text: tripped.length ? `${tripped[0].name} ${BREAKER_LABEL[tripped[0].state]}` : 'все брейкеры замкнуты',
        busy: tripped.length > 0 || hive.plan?.rival?.state === 'voting',
      }
    }
    case 5: {
      if (!hive.plan) return { text: 'планов нет', busy: false }
      const passed = hive.plan.checks.filter((check) => check.state === 'passed').length
      return {
        text: hive.plan.status === 'voting' ? `кворум ${passed} из ${hive.plan.checks.length}` : hive.plan.status === 'approved' ? 'план принят' : 'план отклонён',
        busy: hive.plan.status === 'voting',
      }
    }
    case 6:
      return { text: LADDER_LABEL[hive.ladder], busy: hive.ladder > 0 }
    case 7: {
      const asleep = count((cell) => cell.status === 'asleep')
      return { text: hive.mode === 'winter' ? `зима, спят ${asleep} ${plural(asleep, CELLS)}` : 'лето', busy: hive.mode === 'winter' }
    }
    case 8:
      return { text: THREAT_LABEL[hive.threat], busy: hive.threat > 0 }
    case 9: {
      const quarantined = count((cell) => cell.status === 'quarantine')
      return { text: quarantined ? `на карантине ${quarantined}` : 'обход каждые 15 с', busy: quarantined > 0 }
    }
    case 10:
      return {
        text: hive.queen.state === 'alive' ? `${hive.queen.leader} на связи` : hive.queen.state === 'silent' ? 'молчит' : 'выборы',
        busy: hive.queen.state !== 'alive',
      }
    case 11: {
      const recent = events.filter((event) => now - event.at < 5 * 60_000).length
      return { text: `${recent} ${plural(recent, ['след', 'следа', 'следов'])} за 5 минут`, busy: false }
    }
    case 12:
      return hive.swarm
        ? {
            text: hive.swarm.stage === 'migrating' ? `«${hive.swarm.app}» переезжает` : `у «${hive.swarm.app}» свой улей`,
            busy: hive.swarm.stage === 'migrating',
          }
        : { text: 'роя нет', busy: false }
    default:
      return { text: '', busy: false }
  }
}
