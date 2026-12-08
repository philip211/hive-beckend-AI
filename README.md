# Hive

Монорепозиторий улья: 3D-дашборд, демо-поток `hive.stream` и ядро бэкенда из сот по «Технической спецификации v0.1»: контракт прежде кода, конверт CloudEvents, манифест `hive/v1`, сигнальный вектор, затухающие сигналы, транзакционный outbox и идемпотентные потребители на JetStream.

```
apps/
  dashboard/     3D-дашборд улья (React, R3F); его README описывает экраны, сферу и протокол
  stream/        демо-сервер hive.stream: сценарий по WebSocket, стража, стресс-тест на атаки
packages/
  contracts/     единственный источник правды: схемы TypeBox → типы, проверки, JSON Schema
  cell-kit/      рамка соты: манифест, health/ready, метрики, остановка, outbox, inbox, шина
  simulation/    сценарий улья, общий для браузера и сервера
cells/
  orders/        пример: заказ по HTTP → строка заказа и событие в одной транзакции
  receipts/      пример: идемпотентный потребитель, чек и своё событие через outbox
infra/           Docker Compose: Postgres 17, PgBouncer 1.26, NATS 2.15 с JetStream
tools/hive.ts    npm run hive -- up | dev | status | down | config | infra-config
hive.config.yaml пороги, лимиты и флаги механизмов улья
```

Node 24 запускает TypeScript напрямую, поэтому пакеты отдают исходники (`"exports": "./src/index.ts"`) и сборки у них нет. Turborepo гоняет задачи в порядке зависимостей и кеширует их.

## Команды

```powershell
npm install
```

```powershell
npm run dev
```

```powershell
npm run stream
```

```powershell
npm test
```

```powershell
npm run typecheck
```

```powershell
npm run build
```

`npm run dev` запускает дашборд со встроенным сценарием, `npm run stream` — демо-поток на 8787 (дашборд с `?stream=local`). `npm test`, `npm run typecheck` и `npm run build` проходят по всем пакетам; `build` собирает дашборд и пишет JSON Schema в `packages/contracts/dist/json-schema`.

Бэкенд локально (нужен запущенный Docker):

```powershell
npm run hive -- up
```

```powershell
npm run hive -- dev
```

```powershell
npm run test:integration
```

`up` поднимает Postgres, PgBouncer и NATS и создаёт потоки, `dev` дополнительно запускает соты с перезапуском при изменениях. `test:integration` — тесты на настоящих Postgres и NATS через Testcontainers.

Потом можно создать заказ и посмотреть, как приходит чек:

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:7101/orders -ContentType 'application/json' -Body '{"customerId":"c-1","currency":"RUB","items":[{"sku":"honey","quantity":2,"priceMinor":45000}]}'
```

```powershell
npm run hive -- status
```

Без Docker работают две проверки: `npm run hive -- config` сверяет `hive.config.yaml` со схемой и правилами, манифесты сот с правилами, а `nats.conf`, `init.sql`, `pgbouncer.ini` и `userlist.txt` — с манифестами (входит в `npm test`); `npm run hive -- infra-config` заново генерирует эти файлы после правки манифеста.

## Контракт прежде кода (`packages/contracts`)

Всё, что пересекает границу соты, описано на TypeBox. Из одного описания получаются тип TypeScript, проверка во время работы (`compileCheck`, вход `@hive/contracts/validate`) и файл JSON Schema для других языков (`npm run build`).

- **Конверт события** ([bus.ts](packages/contracts/src/bus.ts)). Все события улья, бизнес и служебные, — CloudEvents 1.0: `id` (UUIDv7, ключ идемпотентности), `source` (`cell://<app>/<cell>/<instance>`), `type`, `time`, `data` и расширения улья `traceparent`, `app`, `schemaref`, `ttlms`, `intensity`, `sig`. CloudEvents разрешает в именах атрибутов только строчные буквы и цифры, поэтому `ttlMs` из спецификации на проводе пишется `ttlms`.
- **Три семейства тем**:
  - `app.<app>.<cell>.<event>.v<N>`: бизнес-события, хранятся в JetStream;
  - `hive.sig.<signal>.<app>.<cell>`: сигналы саморегуляции, не хранятся;
  - `hive.sys.<area>.<event>`: служебные события, хранятся и попадают в аудит.

  `defineEvent`, `defineSignal` и `defineSystemEvent` строят событие и его схему. Бизнес-событие может создать только сота, названная в нём.
- **Манифест `hive/v1`** ([manifest.ts](packages/contracts/src/manifest.ts)): поля как в спецификации (template с digest, role, class, provides, consumes/emits, data, egress, resources, slo, threshold, budget). Правила сверх схемы — в `manifestProblems`:
  - сота публикует только `app.<своё app>.<своя сота>.*`;
  - id начинается со своего app;
  - у ИИ-соты есть бюджет;
  - core держит хотя бы один экземпляр.

  `widensRights` отличает правку, расширяющую права (такая идёт через кворум и человека).
- **Сигнальный вектор и служебные события** ([system.ts](packages/contracts/src/system.ts)): `CellVitals` по спецификации, жизненный цикл `starting → warming → canary → active → draining`, а также `quarantine` и `stopped`. Служебные события: регистрация, уровень угрозы, зима, heartbeat матки, жизнь плана.
- **Затухающие сигналы** ([signals.ts](packages/contracts/src/signals.ts)):
  - `w(t) = intensity · e^(−t/τ)`, `τ = ttl/3`; к моменту TTL вес около 5%, потом сигнал отбрасывается;
  - `createSignalField` хранит по одному последнему сигналу каждого типа от каждой соты: повтор заменяет, а не складывается;
  - стандартные сигналы: тремор (30 с), танец (60 с), стоп (60 с), тревога (10 мин).
- **Планы матки** ([plan.ts](packages/contracts/src/plan.ts)):
  - типизированные операции из закрытого каталога, у плана обязателен откат;
  - класс риска считает кворум по операциям (`planRisk`), а не матка;
  - заработанная автономия: при точности прогнозов ниже порога класс строже на ступень (`effectiveRisk`).
- **`hive.config.yaml`** ([config.ts](packages/contracts/src/config.ts), [файл](hive.config.yaml)): схема всех секций спецификации и проверки сверх схемы. `mayChangeConfig` разрешает матке только `regulation` и `apps.*.quotas`.

## Рамка соты (`packages/cell-kit`)

- **`createCell`** ([cell.ts](packages/cell-kit/src/cell.ts)):
  - проверяет манифест (схема и правила), даёт экземпляру идентичность `cell://<app>/<cell>/<instance>`;
  - отдаёт `/health/live`, `/health/ready`, `/metrics`, `/manifest`;
  - при старте публикует `hive.sys.cell.register` с манифестом, затем каждые 5 с — сигнальный вектор в `hive.sys.cell.vitals.<cellId>`;
  - из `warming` переходит в `active`, когда проходят проверки готовности.
  - По SIGTERM сота сливается: состояние `draining`, последний вектор, ожидание балансировщика, затем потребители, шина и база в обратном порядке.
  - Отказ брокера на действие вне манифеста считается в `deniedActions` и пишется в лог как признак компрометации.
- **Сигнальный вектор** ([vitals.ts](packages/cell-kit/src/vitals.ts)):
  - HTTP-запросы и обработанные события дают задержку p50/p95/p99, ошибки и занятость;
  - очередь и ожидание передачи сота сообщает сама.
- **Тремор** ([tremble.ts](packages/cell-kit/src/tremble.ts)): возраст самого старого неотправленного события в outbox — это ожидание передачи соты. Оно идёт в вектор, а выше 250 мс превращается в `hive.sig.tremble` с силой, растущей с ожиданием.
- **Права из манифеста** ([permissions.ts](packages/cell-kit/src/permissions.ts)):
  - `natsPermissions` даёт публикацию только своих тем, своих сигналов, регистрации, своего вектора и API своих durable-потребителей (имена выводятся из манифеста);
  - `postgresGrants` даёт роли соты её схему и в ней только таблицы из `data.tables`, плюс outbox и processed_events; `search_path` роли указывает на её схему;
  - `postgresSetup` раскладывает Postgres по [ADR-0004](docs/adr/0004-postgres-isolation.md): база на приложение, схема и роль на соту;
  - `infra/nats/nats.conf`, `infra/postgres/init.sql` и файлы PgBouncer генерируются из манифестов, руками их не правят.
- **Шина** ([bus.ts](packages/cell-kit/src/bus.ts)). Четыре потока:
  - `HIVE_APP` (`app.>`, неделя, дедупликация по id);
  - `HIVE_SYS` (регистрация, угроза, зима, планы — год, для аудита);
  - `HIVE_VITALS` (векторы и heartbeat: только последнее сообщение на тему, минута, в памяти);
  - `HIVE_DLQ` (`dlq.>`, месяц).

  Сигналы идут по обычному NATS и нигде не хранятся. Потребитель проверяет каждое событие по контракту: битое сразу в DLQ, упавший обработчик — повторы 1 → 5 → 15 → 60 с, потом DLQ с причиной в `Hive-Dead-Reason`.
- **Outbox и идемпотентность** ([outbox.ts](packages/cell-kit/src/outbox.ts), [inbox.ts](packages/cell-kit/src/inbox.ts)):
  - событие пишется в `outbox` в одной транзакции с данными;
  - реле публикует через `FOR UPDATE SKIP LOCKED` с `msgID = id`;
  - `handleOnce` пишет `processed_events` в одной транзакции с работой обработчика.
- **Трассировка, логи, база**: `traceparent` продолжается в span-е обработчика (только `@opentelemetry/api`), логи — JSON по строке. Запросы идут через PgBouncer в режиме transaction, миграции — напрямую в Postgres под advisory lock.

## Инфраструктура (`infra/`)

- База на приложение (`letok`), в ней схема и роль на каждую соту (`orders` → `letok-orders`, `receipts` → `letok-receipts`). Подключаться к базе могут только соты приложения, схема `public` закрыта, в чужую схему соте хода нет. Соты общаются через шину, а не через чужие таблицы.
- PgBouncer: 1000 клиентских соединений, не больше 20 серверных на базу приложения, сколько бы сот в нём ни было.
- NATS: пользователи `letok-orders` и `letok-receipts`. Они, роли Postgres и файлы PgBouncer сгенерированы из манифестов. Потоки создаёт `admin` через `npm run hive -- up`, а не соты.
- Все пароли в `infra/` и `.env.example` — для разработки и публичны.

## Что дальше

- Леток и рукопожатие (`POST /v1/hello` → `Welcome`, согласование версий возможностей, 426, resumeFrom) и SDK клиента.
- Реестр: сверка `hive.sys.cell.register` с утверждённым манифестом и карантин за лишние права; гомеостаз и стража поверх `HIVE_VITALS` и поля сигналов.
- [ADR](docs/adr/README.md): шесть открытых вопросов спецификации и модель цены приняты; позицию осталось проверить на трёх разработчиках.
- Матка и кворум (инварианты на TypeScript, политики стражи на Cedar по [ADR-0005](docs/adr/0005-policy-engine.md), симуляция) поверх `planRisk`; оркестратор.
- Саги поверх событий: компенсации вместо распределённых транзакций.
- Регистрация манифестов у матки, feature flags, CI с `turbo run typecheck test build` и интеграционными тестами.
- Нагрузочные тесты k6 и Toxiproxy для сетевых сбоев между сотой, PgBouncer и NATS.
