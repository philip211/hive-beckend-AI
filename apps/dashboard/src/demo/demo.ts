/**
 * Demo data for the parts of the console the hive does not measure yet: projects' history and money,
 * backups, updates, keys, people, other hives, sample tables. Fixed values, never random, so a screen
 * looks the same on every visit, and every screen that shows them carries the «демо» mark.
 * The hive's own cells, apps, plans and storage changes still come from the stream.
 */

const DAY = 86_400_000
const now = () => Date.now()

export type Platform = 'web' | 'mobile' | 'telegram' | 'game' | 'server'

export type Frontend = { platform: Platform; name: string; sdk: string; version: string; online: number; lastSeenMinutes: number }
export type ProjectKey = { id: string; kind: 'pk_live' | 'pk_test'; created: string; lastUsedMinutes: number }

export type ProjectInfo = {
  name: string
  ageDays: number
  peaks: number
  incidents: number
  costPerDay: number
  budgetPerMonth: number
  lastDeployHours: number
  domains: string[]
  frontends: Frontend[]
  keys: ProjectKey[]
  tables: { name: string; rows: number; columns: string[]; references: string[] }[]
  costByFunction: { name: string; share: number }[]
  winterSleeps: string[]
}

export const PROJECTS: Record<string, ProjectInfo> = {
  'SUSHIPAK-OS': {
    name: 'SUSHIPAK-OS',
    ageDays: 47,
    peaks: 3,
    incidents: 0,
    costPerDay: 412,
    budgetPerMonth: 15_000,
    lastDeployHours: 6,
    domains: ['sushipak.ru', 'admin.sushipak.ru'],
    frontends: [
      { platform: 'web', name: 'Витрина', sdk: '1.4.0', version: '2.8.1', online: 214, lastSeenMinutes: 0 },
      { platform: 'mobile', name: 'Курьер', sdk: '1.3.2', version: '1.3.0', online: 37, lastSeenMinutes: 0 },
      { platform: 'web', name: 'Кухня', sdk: '1.4.0', version: '0.9.4', online: 6, lastSeenMinutes: 2 },
    ],
    keys: [
      { id: 'pk_live_8Gm2…sa41', kind: 'pk_live', created: '2026-10-22', lastUsedMinutes: 0 },
      { id: 'pk_test_Qe07…k2bd', kind: 'pk_test', created: '2026-10-22', lastUsedMinutes: 340 },
    ],
    tables: [
      { name: 'orders', rows: 182_430, columns: ['id', 'user_id', 'total', 'status', 'items', 'created_at'], references: ['users'] },
      { name: 'menu_items', rows: 214, columns: ['id', 'title', 'price', 'photo_url', 'category'], references: [] },
      { name: 'couriers', rows: 41, columns: ['id', 'user_id', 'zone', 'online'], references: ['users'] },
      { name: 'users', rows: 23_906, columns: ['id', 'email', 'phone', 'name'], references: [] },
    ],
    costByFunction: [
      { name: 'orders.create', share: 0.38 },
      { name: 'menu.list', share: 0.22 },
      { name: 'courier.track', share: 0.27 },
      { name: 'прочее', share: 0.13 },
    ],
    winterSleeps: ['аналитика заказов', 'пересчёт рейтинга блюд', 'рассылки'],
  },
  Мафия: {
    name: 'Мафия',
    ageDays: 112,
    peaks: 9,
    incidents: 1,
    costPerDay: 688,
    budgetPerMonth: 18_000,
    lastDeployHours: 30,
    domains: ['mafia.example.com', 't.me/mafia_game_bot'],
    frontends: [
      { platform: 'telegram', name: 'Мини-приложение', sdk: '1.4.0', version: '3.1.0', online: 1_208, lastSeenMinutes: 0 },
      { platform: 'web', name: 'Сайт', sdk: '1.2.0', version: '3.0.2', online: 96, lastSeenMinutes: 0 },
      { platform: 'game', name: 'Клиент Unity', sdk: '1.1.4', version: '0.7.0', online: 0, lastSeenMinutes: 2_880 },
    ],
    keys: [
      { id: 'pk_live_3Hd9…pm07', kind: 'pk_live', created: '2026-08-18', lastUsedMinutes: 0 },
      { id: 'pk_test_Tz51…c9aa', kind: 'pk_test', created: '2026-08-18', lastUsedMinutes: 60 },
    ],
    tables: [
      { name: 'games', rows: 61_244, columns: ['id', 'host_id', 'status', 'started_at', 'round'], references: ['users'] },
      { name: 'players', rows: 488_102, columns: ['id', 'game_id', 'user_id', 'role', 'alive'], references: ['games', 'users'] },
      { name: 'votes', rows: 1_904_377, columns: ['id', 'game_id', 'voter_id', 'target_id', 'round', 'created_at'], references: ['games', 'players'] },
      { name: 'events', rows: 12_480_551, columns: ['id', 'game_id', 'kind', 'payload', 'created_at'], references: ['games'] },
      { name: 'users', rows: 74_310, columns: ['id', 'telegram_id', 'name', 'rating'], references: [] },
    ],
    costByFunction: [
      { name: 'game.vote', share: 0.31 },
      { name: 'game.live', share: 0.34 },
      { name: 'rating.recalc', share: 0.18 },
      { name: 'прочее', share: 0.17 },
    ],
    winterSleeps: ['пересчёт рейтинга', 'архив партий', 'достижения'],
  },
}

export const projectInfo = (name: string): ProjectInfo =>
  PROJECTS[name] ?? {
    name,
    ageDays: 0,
    peaks: 0,
    incidents: 0,
    costPerDay: 0,
    budgetPerMonth: 0,
    lastDeployHours: 0,
    domains: [],
    frontends: [],
    keys: [],
    tables: [],
    costByFunction: [],
    winterSleeps: [],
  }

export type BackupCheck = { at: number; scope: string; result: 'ok' | 'failed'; minutes: number; note: string }

export const BACKUPS = {
  provider: 'S3-совместимое хранилище',
  bucket: 'hive-backups',
  lastAgeMinutes: 7,
  sizeGb: 38.4,
  costPerMonth: 96,
  walLagSeconds: 4,
  retentionDays: 30,
  checks: [
    { at: now() - 2 * DAY, scope: 'улей целиком', result: 'ok', minutes: 11, note: 'восстановлено в копию, 12 проверок данных сошлись' },
    { at: now() - 9 * DAY, scope: 'улей целиком', result: 'ok', minutes: 12, note: 'восстановлено в копию, 12 проверок данных сошлись' },
    { at: now() - 16 * DAY, scope: 'улей целиком', result: 'failed', minutes: 3, note: 'ключ шифрования сменили, а в хранилище остался старый; исправлено в тот же день' },
    { at: now() - 16 * DAY + 3 * 3_600_000, scope: 'улей целиком', result: 'ok', minutes: 12, note: 'повторная проверка после смены ключа' },
    { at: now() - 23 * DAY, scope: 'Мафия · votes', result: 'ok', minutes: 2, note: 'таблица на момент до ошибочной миграции' },
  ] as BackupCheck[],
  /** Moments on the time machine's scale worth marking. */
  marks: [
    { at: now() - 3 * 3_600_000, label: 'выкатка catalog v2.5' },
    { at: now() - 26 * 3_600_000, label: 'зимний режим' },
    { at: now() - 3 * DAY, label: 'миграция Мафия: партиции events' },
    { at: now() - 6 * DAY, label: 'инцидент llm-provider' },
  ],
}

export type Release = { version: string; date: string; channel: 'stable' | 'beta'; notes: string[]; risk: 'низкий' | 'средний'; downtime: boolean; outcome?: 'обновлено' | 'откачено'; reason?: string }

export const UPDATES = {
  current: '1.0.3',
  channel: 'stable' as 'stable' | 'beta',
  window: '03:00–04:00',
  available: {
    version: '1.1.0',
    date: '2026-12-05',
    channel: 'stable',
    risk: 'низкий',
    downtime: false,
    notes: [
      'Скан фронтенда понимает Vue и Svelte',
      'Бэкапы проверяют восстановление каждую неделю сами',
      'Леток выдаёт токены на 15 минут для серверных клиентов',
      'Исправлено: график очереди терял точки после зимнего режима',
    ],
  } as Release,
  preflight: [
    { check: 'Свободное место', result: '41 ГБ, нужно 3 ГБ' },
    { check: 'Свежий бэкап', result: '7 мин назад' },
    { check: 'Миграции', result: '2 аддитивные, обратимы' },
    { check: 'Совместимость SDK', result: 'все фронтенды на 1.1+ совместимы' },
  ],
  steps: ['Снимок', 'Миграции', 'Канарейка', 'Волна 1 · 10%', 'Волна 2 · 50%', 'Волна 3 · все'],
  history: [
    { version: '1.0.3', date: '2026-11-21', channel: 'stable', notes: ['Исправления стража'], risk: 'низкий', downtime: false, outcome: 'обновлено' },
    { version: '1.0.2', date: '2026-11-09', channel: 'stable', notes: [], risk: 'средний', downtime: false, outcome: 'откачено', reason: 'канарейка: ошибки auth выросли до 1,2% при норме 0,1%' },
    { version: '1.0.2', date: '2026-11-10', channel: 'stable', notes: [], risk: 'средний', downtime: false, outcome: 'обновлено' },
    { version: '1.0.1', date: '2026-10-30', channel: 'stable', notes: [], risk: 'низкий', downtime: false, outcome: 'обновлено' },
  ] as Release[],
}

export const SECURITY = {
  /** What each threat level switches on, from the guard's rules (8). */
  levels: [
    'Обычный режим: лимиты по умолчанию',
    'Леток просит проверку у подозрительных клиентов, лимиты вдвое строже',
    'Новые регистрации на паузе, вход только с проверкой',
    'Только чтение для всех приложений, кроме ядра; люди входят только по passkey',
  ],
  triggers: [
    { at: now() - 40 * 60_000, rule: 'всплеск неудачных входов', detail: 'Мафия: 1 840 неудачных входов за 5 мин с 3 адресов, адреса в карантине на час' },
    { at: now() - 5 * 3_600_000, rule: 'чужой Origin', detail: 'SUSHIPAK-OS: 212 запросов с sushipak-promo.top, отклонены' },
    { at: now() - 2 * DAY, rule: 'ключ из теста в бою', detail: 'pk_test_ Мафии пришёл с боевого домена, запрос отклонён' },
  ],
  access: [
    { at: now() - 12 * 60_000, who: 'Администратор', what: 'открыл соту cache-33' },
    { at: now() - 50 * 60_000, who: 'Администратор', what: 'принял план «2 соты cache»' },
    { at: now() - 3 * 3_600_000, who: 'Разработчик', what: 'открыл персональные данные: users.email, 3 строки, Песочница' },
    { at: now() - 26 * 3_600_000, who: 'Администратор', what: 'сменил ключ pk_live SUSHIPAK-OS' },
  ],
  breakers: [
    { id: 'pause-writes', name: 'Остановить запись', detail: 'Все приложения только читают. Чтение и вход работают.' },
    { id: 'cut-external', name: 'Отрезать внешние вызовы', detail: 'Платёжный шлюз, ИИ-провайдер и почта отключаются, включаются запасные пути.' },
    { id: 'lock-console', name: 'Закрыть консоль', detail: 'Выходят все, кроме вас. Вход снова — только по passkey.' },
  ],
}

export const PEOPLE = [
  { name: 'Администратор', email: 'admin@улей', role: 'владелец', passkey: true, lastSeen: 'сейчас' },
  { name: 'Разработчик', email: 'dev@улей', role: 'разработчик', passkey: true, lastSeen: '3 ч назад' },
  { name: 'Дежурный', email: 'oncall@улей', role: 'наблюдатель', passkey: false, lastSeen: '2 дня назад' },
]

export type HiveSummary = { name: string; environment: 'Боевой' | 'Локальный' | 'Тестовый'; version: string; cells: number; healthy: number; alarms: number; backupMinutes: number; current?: boolean }

export const APIARY: HiveSummary[] = [
  { name: 'Основной', environment: 'Боевой', version: '1.0.3', cells: 812, healthy: 811, alarms: 0, backupMinutes: 7, current: true },
  { name: 'Мафия (рой)', environment: 'Боевой', version: '1.0.3', cells: 268, healthy: 268, alarms: 0, backupMinutes: 4 },
  { name: 'Стейджинг', environment: 'Тестовый', version: '1.1.0', cells: 96, healthy: 93, alarms: 1, backupMinutes: 44 },
  { name: 'Ноутбук', environment: 'Локальный', version: '1.1.0-beta.2', cells: 24, healthy: 24, alarms: 0, backupMinutes: 1_440 },
]

/** Sample rows for the query sandbox. Personal data is masked in answers, as the sandbox promises. */
export const SANDBOX_TABLES: Record<string, { columns: string[]; personal: string[]; rows: Record<string, string | number | boolean>[] }> = {
  orders: {
    columns: ['id', 'user_id', 'total', 'status', 'created_at'],
    personal: [],
    rows: Array.from({ length: 24 }, (_, index) => ({
      id: `o-${10_480 - index}`,
      // Every third order is u-12's, so the signed-in role in the sandbox sees its own rows.
      user_id: index % 3 === 0 ? 'u-12' : `u-${(index * 37) % 400}`,
      total: [1240, 860, 2310, 540, 1990, 760][index % 6],
      status: ['new', 'cooking', 'delivering', 'done'][index % 4],
      created_at: `2026-12-08 ${String(14 - Math.floor(index / 4)).padStart(2, '0')}:${String((index * 7) % 60).padStart(2, '0')}`,
    })),
  },
  users: {
    columns: ['id', 'email', 'phone', 'name'],
    personal: ['email', 'phone', 'name'],
    rows: Array.from({ length: 12 }, (_, index) => ({ id: `u-${index}`, email: `person${index}@mail.ru`, phone: `+7 900 ${100 + index} 22 11`, name: ['Анна', 'Борис', 'Вера', 'Глеб'][index % 4] })),
  },
  menu_items: {
    columns: ['id', 'title', 'price', 'category'],
    personal: [],
    rows: ['Филадельфия', 'Калифорния', 'Унаги', 'Мисо', 'Темпура', 'Сяке'].map((title, index) => ({ id: `m-${index + 1}`, title, price: [590, 520, 640, 240, 610, 480][index], category: index === 3 ? 'супы' : 'роллы' })),
  },
}

/** Roles a sandbox query can run as, to see row-level rules at work. */
export const SANDBOX_ROLES = ['анонимный', 'вошедший u-12', 'курьер', 'служебный'] as const
