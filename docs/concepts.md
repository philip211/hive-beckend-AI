# Concepts

Hive is a self-hosted backend for a developer who runs many small projects on one server. Your code runs in small services called *cells*. A set of control processes watches how the cells behave and adjusts the system within limits you set: the *queen* proposes changes, the *quorum* checks them, and the *orchestrator* applies them. Every change is a typed plan that can be rolled back, and every plan has to pass checks before anything happens. This page explains the vocabulary, why each part exists, and where it lives in the code. For how the parts connect at runtime, see [architecture.md](architecture.md).

> The original design notes ([Russian README](../README.ru.md), [ADRs](adr/README.md)) are in Russian and use the beehive metaphor throughout. This page uses the English names. Some Russian names show up in logs and in the console: *улей* (hive), *сота* (cell), *матка* (queen), *кворум* (quorum), *леток* (entrance), *пыльца* (pollen), *страж* (guard).

## Contents

- [Glossary](#glossary)
- [The hive](#the-hive)
- [Cells and instances](#cells-and-instances)
- [Apps as a boundary](#apps-as-a-boundary)
- [The signal vector](#the-signal-vector)
- [Plans and risk classes](#plans-and-risk-classes)
- [The queen](#the-queen)
- [The quorum](#the-quorum)
- [The orchestrator](#the-orchestrator)
- [Storage evolution](#storage-evolution)
- [Backups](#backups)
- [The entrance and pollen](#the-entrance-and-pollen)
- [What the console shows: live and demo](#what-the-console-shows-live-and-demo)

## Glossary

| Term | In one line | Code |
|---|---|---|
| Hive | One installation: infrastructure, control processes, cells and the apps they serve | [`hive.config.yaml`](../hive.config.yaml), [`tools/hive.ts`](../tools/hive.ts) |
| Cell | A small service with a manifest that declares its rights, SLO and scaling bounds | [`packages/cell-kit`](../packages/cell-kit), [`cells/`](../cells) |
| Instance | One running process of a cell | [`apps/orchestrator/src/runner.ts`](../apps/orchestrator/src/runner.ts) |
| App (project) | A tenant: its own database, NATS account, quotas and homeostasis ladder | [`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts) |
| Signal vector | The vitals each instance publishes every 5 s | [`packages/contracts/src/system.ts`](../packages/contracts/src/system.ts) |
| Plan | A typed, reversible change taken from a closed catalogue of operations | [`packages/contracts/src/plan.ts`](../packages/contracts/src/plan.ts) |
| Queen | Proposes plans and moves the homeostasis ladder; executes nothing | [`apps/queen`](../apps/queen) |
| Quorum | Checks every plan in order and gives the verdict | [`apps/quorum`](../apps/quorum) |
| Orchestrator | Runs cell instances and applies approved plans | [`apps/orchestrator`](../apps/orchestrator) |
| Collector | Reads database statistics for storage evolution | [`apps/collector`](../apps/collector) |
| Keeper | Backups, restore drills, point-in-time copies | [`apps/keeper`](../apps/keeper) |
| Entrance | The single HTTP door for frontends and for cells' public HTTP | [`apps/entrance`](../apps/entrance) |
| Door | The cheap checks every cell request passes in the entrance | [`packages/door`](../packages/door) |
| Pollen | Signed request markers and 5-second traffic summaries, kept out of the request path | [`packages/contracts/src/pollen.ts`](../packages/contracts/src/pollen.ts) |
| Guard | Reads pollen, learns what is normal, sets short targeted rules | [`apps/guard`](../apps/guard) |
| hive.stream | Feeds the console over WebSocket, from the live bus or a scripted demo | [`apps/stream`](../apps/stream) |
| Console | The web UI (React, 3D sphere of cells) | [`apps/dashboard`](../apps/dashboard) |

## The hive

A hive is one installation that one owner controls ([ADR-0003](adr/0003-audience.md)). It has three layers:

- **Infrastructure** in Docker Compose: Postgres 17 behind PgBouncer, NATS with JetStream, and MinIO for backups and files ([`infra/docker-compose.yml`](../infra/docker-compose.yml)).
- **Control processes**, each a separate Node process with its own narrow NATS permissions: queen, quorum, orchestrator, collector, keeper and guard (`npm run hive -- dev` starts these), plus the entrance and hive.stream, which you start separately.
- **Cells**, the services that hold your business logic. The orchestrator runs them.

All thresholds, quotas, mechanism switches and app declarations live in one file, [`hive.config.yaml`](../hive.config.yaml), with its schema in [`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts). `npm run hive -- config` validates it. See [configuration.md](configuration.md).

**Why:** the goal is a backend that keeps up with load and stays inside the budget you set, and whose every automatic change is explained, checked and reversible ([ADR-0001](adr/0001-core.md), [ADR-0008](adr/0008-positioning.md)).

## Cells and instances

A **cell** is a small service built on the cell frame [`createCell`](../packages/cell-kit/src/cell.ts). Its **manifest** (`hive/v1`, schema in [`manifest.ts`](../packages/contracts/src/manifest.ts)) is the only source of its rights. It declares:

- identity: `id` (for example `letok.orders.v1`), `app`, `role`, `class` (`core`, `mantle`, `system`);
- what it emits and consumes on the bus, and the server functions it answers (`calls`);
- the database tables it may touch (`data.tables`);
- `resources`: `minInstances`, `maxInstances`, and `memory`, which becomes the V8 heap ceiling;
- `slo` (`p95Ms`, `errorRate`) and the reaction `threshold` (`min`, `max` load);
- optionally `pressure.cache`, the GET routes that may be served from a cache under pressure.

The NATS users, Postgres roles and schemas, and PgBouncer entries are **generated** from manifests (`npm run hive -- infra-config`); nobody edits them by hand. See [`permissions.ts`](../packages/cell-kit/src/permissions.ts).

An **instance** is one process of a cell. The orchestrator starts it as `node src/main.ts` in the cell's folder, on a free port of its own, with a random instance id. Every event an instance publishes has the source `cell://<app>/<cell>/<instance>`. The frame gives every instance:

- `/health/live`, `/health/ready`, `/metrics` and `/manifest`;
- registration (`hive.sys.cell.register`) at start, then the signal vector every 5 s;
- a **transactional outbox** ([`outbox.ts`](../packages/cell-kit/src/outbox.ts)): an event is written in the same transaction as the data and published by a relay afterwards;
- **idempotent consumers** ([`inbox.ts`](../packages/cell-kit/src/inbox.ts)): `handleOnce` records the event id in `processed_events` in the same transaction as the handler's work, so redelivered events do nothing;
- graceful drain on shutdown, and a log that redacts secrets and contact details.

Two example cells ship in the repository: [`cells/orders`](../cells/orders) (HTTP orders, writes an order and its event in one transaction) and [`cells/receipts`](../cells/receipts) (consumes order events idempotently, issues a receipt). See [writing-cells.md](writing-cells.md).

## Apps as a boundary

An **app** (a *project* in the console) is an entry under `apps:` in `hive.config.yaml`: platforms, origins, publishable keys, capabilities, quotas, SLO, and optionally collections and file buckets. The app is the isolation unit. One noisy project hits its own limits while its neighbours keep working.

| Boundary | How it is enforced | Code |
|---|---|---|
| Database | A Postgres database per app. Only that app's roles may connect. A schema and role per cell. | [`tools/postgresConfig.ts`](../tools/postgresConfig.ts), [ADR-0004](adr/0004-postgres-isolation.md) |
| Connections | `max_connections=200`. 20% is kept for direct connections and 5 go to the system database. The remaining 155 are split between apps by `rpsApp`, 3–20 each (or `quotas.dbConnections`), as PgBouncer `max_db_connections`. | `connectionBudget` in [`postgresConfig.ts`](../tools/postgresConfig.ts) |
| Bus | A NATS account per app (`APP_<APP>`). Its events, signals and dead letters never leave it. Half of JetStream disk is shared equally between apps, 32 MB–1 GB each. | [`tools/natsConfig.ts`](../tools/natsConfig.ts) |
| Request rate | `quotas.rpsApp` (one bucket per app) and `quotas.rpsUser` (per session), kept by the entrance. Over the limit the caller gets 429 with `Retry-After`. | [`apps/entrance/src/quota.ts`](../apps/entrance/src/quota.ts) |
| Storage | `quotas.storageGb`, measured once a minute. Over the quota, writes get `quota_exceeded` (507) but reads and deletes still work. | [`apps/entrance/src/api.ts`](../apps/entrance/src/api.ts) |
| Memory | `resources.memory` becomes `--max-old-space-size` for each instance | [`apps/orchestrator/src/quota.ts`](../apps/orchestrator/src/quota.ts) |
| Regulation | Each app has its own homeostasis ladder. The hive's step is the highest of them. | [`apps/queen/src/mind.ts`](../apps/queen/src/mind.ts) |

Not built yet: a per-account NATS connection limit, and `aiTokensPerDay` enforcement (there is no model gateway to count tokens through).

## The signal vector

Every active instance publishes a `CellVitals` record every 5 s on `hive.sys.cell.vitals.<cellId>`. The `HIVE_VITALS` stream keeps only the latest message per subject. Vitals are measured in [`packages/cell-kit/src/vitals.ts`](../packages/cell-kit/src/vitals.ts); the schema is in [`packages/contracts/src/system.ts`](../packages/contracts/src/system.ts).

| Field | Meaning |
|---|---|
| `load.inFlight` / `load.capacity` | Requests in flight right now, against what the instance can serve at once |
| `windowMs`, `operations` | The window the vector covers and the operations finished in it (rate = operations / window) |
| `busyMs` | Total time spent serving in the window. Snapshots miss short requests; this does not. |
| `consumerBusyMs` | Time the bus consumers were busy. A consumer handles one event at a time, so its capacity is 1. |
| `backlog` | Events still waiting for the consumer |
| `latencyMs.p50/p95/p99` | Latency of HTTP requests and handled events |
| `errorRate` | Share of failed operations, 0–1 |
| `handoffWaitMs` | Age of the oldest unpublished outbox event. Above 250 ms it becomes a "tremble" signal. |
| `eventLoopLagMs`, `memoryMb` | Health of the Node process |
| `deniedActions` | Attempts to act outside the manifest. Anything above 0 suggests the cell is compromised. |
| `state` | `starting`, `warming`, `canary`, `active`, `draining`, `quarantine`, `stopped` |

The single **load** figure (0–1) that the queen and the console both use is `vitalsLoad`: the largest of the in-flight snapshot, `busyMs / (windowMs × capacity)`, and `consumerBusyMs / windowMs`. An instance with no vector for 15 s counts as silent.

## Plans and risk classes

The queen cannot execute anything. All she can do is publish a **plan** ([`plan.ts`](../packages/contracts/src/plan.ts), schema `hive.plan@1`):

- typed operations from a closed catalogue (never free text), each with a target and parameters;
- a mandatory **rollback**, itself a list of operations;
- the **rationale**: the signals the plan rests on;
- the **forecast** (`expected`): which metric should move, from what, to what, and within how many minutes;
- an expiry (capacity and quota plans: 15 minutes) and a human-readable explanation.

Each operation forces a **risk class**. The quorum decides the class from the operations, never from the queen's claim (`planRisk`):

| Class | Meaning | Quorum checks |
|---|---|---|
| A | Reversible and small | policy, dry run, second reviewer |
| B | Structural | A + canary |
| C | Irreversible or widens rights | B + a human decision in the console |

| Operation | Class | Applied by the live hive today |
|---|---|---|
| `scale-instances` | A | yes |
| `set-cache` | A | yes |
| `drop-index` | A | yes, as the rollback of `add-index` |
| `add-index` | B | yes |
| `tune-thresholds` | B | yes, for `quotas.rpsApp` / `rpsUser` |
| `reassign-instances`, `create-cell`, `additive-schema-change`, `revert-expand` | A/B | not built yet |
| `partition-table`, `promote-jsonb-field` | C | advice only, shown in the console |
| `destructive-migration`, `expand-manifest`, `swarm`, `raise-budget` | C | not built yet |

## The queen

[`apps/queen`](../apps/queen) reads every registration, vector, quota report and storage snapshot. Every 5 s she moves the homeostasis ladder and proposes plans. Her decisions are pure functions with tests that need no bus: [`mind.ts`](../apps/queen/src/mind.ts) (ladder and capacity), [`quotaMind.ts`](../apps/queen/src/quotaMind.ts), [`storageMind.ts`](../apps/queen/src/storageMind.ts). NATS lets her publish exactly four subjects: the lease, the heartbeat, the ladder step and `hive.sys.plan.proposed`.

The live queen is rule-based. She calls no language model and reports `mind: library` to the console. The `queen.enabled`, `queen.model`, `queen.cycle` and `queen.maxPlansPerHour` keys in `hive.config.yaml` are validated but not read by the queen yet.

### Leader election and heartbeat

Several queens may run; one leads and the rest are reserves ([`election.ts`](../apps/queen/src/election.ts)). The **lease** is one message on `hive.sys.queen.lease` in the `HIVE_QUEEN` stream. That stream keeps one message per subject and forgets it after 15 s. Writing the lease requires naming the sequence number of the message it replaces (JetStream's expected-last-subject-sequence):

- the leader renews every 5 s, naming its own last sequence;
- a reserve may write only into an empty subject, which happens after the leader has been silent for 15 s;
- the winning write's sequence number is the **term**, and terms only grow.

The leader publishes `hive.sys.queen.heartbeat` (`leader`, `term`) every 5 s. Reserves read the same streams silently, so after a takeover they already have the hive in mind and do not repeat open plans.

### Homeostasis ladder

Each app has a ladder. Its input is the app's worst active cell: p95 divided by the cell's SLO p95 (`stepFor`):

| Step | Ratio p95 / SLO | Intended reaction | Who acts on it |
|---|---|---|---|
| 0 | < 0.8 | none | |
| 1 | 0.8 – 1.0 | cache | orchestrator: routes listed in `pressure.cache` are cached at the entrance ([`pressure.ts`](../apps/orchestrator/src/pressure.ts)) |
| 2 | 1.0 – 1.5 | more instances | capacity plans (below) |
| 3 | 1.5 – 2.5 | simplified responses | not built yet |
| 4 | ≥ 2.5 | shed background work | not built yet |

The ladder climbs after 2 readings in a row and comes down after 3. If the entrance's fuse turns away at least 1 request/s for a cell, the app is put on step 2 at least, because what the fuse lets through is served in time and so hides the demand from p95. The pressure cache stays on until the app has been below the cache step for `regulation.hysteresis.cooldown` (120 s). Each change is published as `hive.sys.homeostasis.step`, carrying the app and a map of every app's step.

### Capacity plans

- If a cell's average load stays at or above `threshold.max` for 3 readings (or the cell is shedding), the queen proposes `scale-instances` n → n+1, up to `maxInstances`.
- If load stays at or below `threshold.min` for 6 readings, with no shedding, she proposes n → n−1, down to `max(1, minInstances)`. Removing is slower than adding, so a pause between bursts does not shrink the cell.
- The forecast is the load after the change, `load × n / (n±1)`, or, when shedding made the plan, the shed rate after it.
- There is one open plan per cell until it is decided or expires.

### Quota plans

The entrance reports each app's admitted, refused and shed requests every 5 s (`hive.sys.quota.usage.<app>`). An app is *pressed* when at least 1% of its requests are refused or it uses 90% of `rpsApp`. After 3 pressed reports in a row, the queen proposes `tune-thresholds` to raise `rpsApp` (or `rpsUser`) by at most `regulation.hysteresis.maxChangePerPlan` (20%). The next plan waits for the cooldown (120 s) after the last one is decided. The queen only raises quotas; lowering one is a person's job. She never touches storage or connection quotas. The forecast is the refused share 5 minutes later.

### Forecasts and earned autonomy

When a plan's forecast falls due, the quorum measures the metric and publishes `hive.sys.plan.verified`. A forecast came true if the result is within half of the promised change of the target, and never closer than 0.1 (`forecastCameTrue` in [`quorum.ts`](../apps/quorum/src/quorum.ts)). If demand dropped by more than half since the plan was written, the forecast counts neither way.

Trust (`queen.autonomy` in `hive.config.yaml`) sets the class the quorum actually gives each plan:

- until 5 forecasts have been checked, every plan is at least `startAt` (default **B**, so everything goes through a canary);
- after that a plan keeps its own class while at least `minAccuracy` (default 80%) of the last 20 forecasts came true;
- below that, every plan is one class stricter: A becomes B, and B becomes C, which needs a human.

## The quorum

[`apps/quorum`](../apps/quorum) reads the manifests, vectors, quota reports and storage snapshots itself and shares nothing with the queen except the bus, so a misreading by the queen is not repeated. It runs the checks in order, and the first one that fails rejects the plan. Each check is published as `hive.sys.plan.voted`.

1. **Policy.** The plan has not expired, its operations come from the catalogue and the orchestrator can carry them out, the instance counts stay within the manifest's bounds, and the rollback is the exact inverse.
2. **Dry run.** The plan matches the hive as it is now (the cell has exactly `from` instances, the config holds exactly the `from` quota, the table exists and the index does not), and the forecast after the change does not push the cell past its threshold.
3. **Second reviewer.** It waits for a reading taken *after* the plan was written (up to 15 s for vectors, 150 s for storage snapshots) and confirms the pressure itself instead of trusting the queen.
4. **Canary** (classes B and C). The quorum asks the orchestrator for a canary (`hive.sys.plan.canary`, share 0.2, window `HIVE_CANARY_WINDOW_MS`, 60 s by default) and judges what it measured:
   - an added instance must be no worse than the others on errors and p95, and must actually have served requests;
   - when an instance is removed, the rest must stay under the threshold without more errors;
   - the cell must not leave its SLO during the trial if it was inside it before;
   - a quota canary is the new quota itself, judged against the SLO of the app's cells;
   - an index canary is a trial on a masked copy (see [Storage evolution](#storage-evolution)).
5. **Human** (class C). The plan waits in the console under *Plans → Awaiting decision* until it expires. hive.stream publishes `hive.sys.plan.human` with the address the decision came from. A plan that expires without a decision is rejected.

The verdict is `hive.sys.plan.approved` (with the class and the checks passed) or `hive.sys.plan.rejected` (with the failed check and the reason). On start, the quorum replays the plan history, so a decided plan is never voted on again. The pure decision functions are in [`quorum.ts`](../apps/quorum/src/quorum.ts); the bus loop is in [`main.ts`](../apps/quorum/src/main.ts).

## The orchestrator

[`apps/orchestrator`](../apps/orchestrator) runs every cell under `cells/`. It acts only on approvals that come from a quorum source (`cell://_system/quorum/…`), and the bus does not let it approve anything itself.

- **Processes on their own ports.** Each instance is a child process on a free port with its own supervisor token ([`runner.ts`](../apps/orchestrator/src/runner.ts)). A new instance gets traffic only after `/health/ready` answers. If it does not answer within 90 s (`HIVE_READY_TIMEOUT_MS`), it is stopped and `hive.sys.plan.applied` reports `rolledBack: true`. An instance on its way out is taken out of rotation first, then drained. A crashed instance is replaced, with growing pauses between attempts. Stops go through IPC, because on Windows a signal kills a process outright.
- **Routing, not proxying.** Once a second, the orchestrator compares each cell's routing table with what it last sent: ready instances, the canary and its share, cached routes, the SLO. It publishes the table on `hive.sys.routing.<app>.<cell>` on every change and at least every 5 s. The entrance serves traffic from that table. The orchestrator is not in the request path.
- **Canary.** For `scale-instances` up, the added instance gets 20% of requests (every fifth one). For scale-down, the leaving instance is held out of rotation but keeps running. Approval promotes the canary; rejection or expiry puts everything back.
- **Adoption after a restart.** Instances start detached and are recorded in `.hive/instances/<cell>.json` (pid, port, token, log file) ([`registry.ts`](../apps/orchestrator/src/registry.ts)). If the orchestrator dies, the instances keep serving from the last routing and wait up to 10 minutes (`HIVE_ORPHAN_MS`) to be adopted. A new orchestrator verifies each one by token (`POST /_hive/supervise`) and readiness, takes it back, and from then on drives it over HTTP (`/_hive/shutdown`). Stopping the orchestrator on purpose (Ctrl+C, SIGTERM) still drains every instance.
- **Rollback of an adopted canary.** The registry marks a canary instance as `canary` (added) or `held` (out of rotation). The canary's window and verdict lived in the old process, so the new orchestrator rolls the trial back: an added instance is drained, and a held one returns to rotation. If the plan is still open, the quorum asks for the canary again.
- **Plans it applies:** `scale-instances`, `tune-thresholds` (a compare-and-set edit of the number in `hive.config.yaml`, after validating the whole file), `set-cache` and `add-index` / `drop-index` ([`storage.ts`](../apps/orchestrator/src/storage.ts)).
- **Logs** go to `.hive/logs/<cell>-<instance>.log` and are echoed to the orchestrator's terminal. Files older than 3 days are removed.

Under `npm run hive -- dev`, turbo stops the whole run when the orchestrator dies, cells included. Restart without a gap works when the orchestrator runs on its own (`npm run start -w @hive/orchestrator`, or under systemd with `KillMode=process`). See [operations.md](operations.md).

## Storage evolution

Hive does not choose a database for you. It uses Postgres and changes *how* the database is used, based on measurements, with less autonomy the less reversible the change is ([ADR-0009](adr/0009-storage-evolution.md)).

1. **Observe.** Once a minute (`HIVE_STORAGE_EVERY_MS`), the [collector](../apps/collector/src/main.ts) reads each cell's schema *with that cell's own role*, connecting directly to Postgres. It reads its statements from `pg_stat_statements`, their generic plans (`EXPLAIN (GENERIC_PLAN)` in a read-only transaction), and table statistics from `pg_stat_user_tables` and the catalog. It plans statements but never runs them. Snapshots go to `hive.sys.storage.snapshot.<app>` (stream `HIVE_STORAGE`, kept 2 days).
2. **Propose.** [`@hive/storage`](../packages/storage) compares snapshots using four rules:
   - hot reads of rarely changed data → cache;
   - a slow filter with no index → index;
   - fast time-ordered table growth → monthly partitions;
   - a frequent filter on a JSONB field → a column.

   The thresholds are `regulation.storage` (`slowReadMs` 100, `minRowsForIndex` 10 000). The queen turns index and cache findings into plans; partitions and JSONB columns remain advice in the console.
3. **Check.**
   - **Index** (`add-index`, class B). The orchestrator first asks the planner about a *hypothetical* index via **HypoPG**, installed in the `hive_stats` schema of each app database. If the planner would not use it, the canary fails. Otherwise the orchestrator copies the table, masked, into unlogged tables inside a transaction that is always rolled back, builds the index on one copy, and alternately measures the filter and batches of inserts. The quorum accepts the index if reads are at least 3× faster and inserts at most 2× slower (`hive.sys.plan.trialed`).
   - **Cache** (`set-cache`, class A). Caches a GET route that the cell names in an SQL comment (`/* route: GET /orders/:id */`) for at most an hour. The canary is the cache itself, judged against the cell's SLO.
4. **Apply.** The orchestrator runs `CREATE INDEX CONCURRENTLY` with the cell's role and drops the index if the build left it invalid. The index is also recorded in `cells/<cell>/storage.migrations.json`, so a fresh database gets it.
5. **Verify and roll back.**
   - **Index:** 10 minutes after the build, the quorum checks the forecast. If reads do not use the index, or it did not make them at least 2× faster, the quorum sends `hive.sys.plan.revert`, and the orchestrator drops only that index (`DROP INDEX CONCURRENTLY`) and answers `hive.sys.plan.reverted`. The queen then does not propose the same finding for a week.
   - **Cache:** if fewer than half of the route's database reads went away after 5 minutes, the cache is turned off.

**JSONB expression index** (protocol 1.13): a slow full-table read filtered on a key read as text (`details->>'promo'`) gets an `add-index` plan with a `path`. That is an index on the exact expression the read uses, and it goes through the same HypoPG, masked copy, build and rollback steps ([`indexKey.ts`](../packages/storage/src/indexKey.ts)).

Not built yet: replay of recorded traffic before an index, expand/contract schema changes on a live database, and applying partitions or JSONB-to-column changes.

## Backups

A backup counts only once it has been restored. [`apps/keeper`](../apps/keeper) runs three jobs and reports their state every 30 s on `hive.sys.backup.state`:

- **The database, continuously.** Postgres hands every finished WAL segment to **WAL-G** (`archive_command`, with `archive_timeout=60`, so at most about a minute of writes exists only on the machine). A base backup is taken daily (`HIVE_BACKUP_EVERY_MS`): a full backup, then up to 6 deltas. 4 full chains are kept (`HIVE_BACKUP_KEEP_FULL`). Data is compressed with zstd and encrypted with libsodium before it leaves the machine.
- **Files.** **restic** backs up the NATS volume, `hive.config.yaml` and `infra/` every 6 hours (`HIVE_FILES_EVERY_MS`), keeping 7 daily and 4 weekly snapshots. The key files are excluded.
- **Restore drill**, weekly (`HIVE_DRILL_EVERY_MS`). The latest backup and the WAL are restored into a throw-away container and compared with the live hive: same databases, row counts within a minute's worth of writes, and intact B-tree indexes (`amcheck`). The result goes to `hive.sys.backup.drill`.

The storage is S3. Locally that is MinIO from Docker Compose (bucket `hive-backups`); on a server, any S3-compatible service. `hive up` generates the keys once into `infra/.env.backup` (not in git). Without `WALG_LIBSODIUM_KEY` and `RESTIC_PASSWORD` the backups cannot be read, so keep a copy of that file somewhere other than the hive machine.

**Time machine:** from the console or the CLI you can bring up a copy of the hive at any moment since the earliest backup, on `127.0.0.1:5533` (`HIVE_BACKUP_COPY_PORT`). The console cannot replace live data. `npm run hive -- backup restore --to <ISO time>` does that on the hive machine: it takes a safety backup first, then restores in place onto a new timeline. See [operations.md](operations.md).

## The entrance and pollen

### The entrance

[`apps/entrance`](../apps/entrance) is the single HTTP door, port 8080 by default. Frontends start with a handshake (`POST /v1/hello`): the publishable key (`pk_…`) only names the app, and the rights come from a short-lived Ed25519 JWT (5 minutes). Behind the handshake it serves:

- collections (`/v1/data`), compiled to parameterized SQL with the access rules applied ([`packages/data`](../packages/data));
- sign-in (`/v1/auth`);
- server functions over NATS (`/v1/call` → `hive.call.<app>.<cell>.<name>`);
- files streamed to MinIO (`/v1/files`);
- cells' public HTTP (`/v1/cells/<app>/<cell>/…`).

It also keeps a census of client versions and sessions in Postgres, and checks that new app declarations stay compatible with deployed frontends. See [connecting-apps.md](connecting-apps.md) and [security.md](security.md).

### Pollen (ADR-0010)

Before ADR-0010, every cell request passed through the orchestrator's front, which checked, cached and shed in the path. Load tests showed this punished everyone during overload, needed fragile tuning, and dropped all traffic when the orchestrator restarted. [ADR-0010](adr/0010-pollen.md) splits protection into two levels, like innate and acquired immunity:

- **Innate, in the path: cheap and simple.** Each cell gets a **door** in the entrance ([`door.ts`](../packages/door/src/door.ts)). A request meets, in this order:
  1. the pollen marker: any client-sent `x-hive-pollen` is wiped, and a signed one is stamped with a `traceparent`;
  2. the guard's targeted rules: 403 for a blocked key, 429 for a limited one;
  3. the app's `rpsApp` quota (429);
  4. the cache;
  5. the **fuse** ([`admission.ts`](../packages/door/src/admission.ts)), a limit on requests in flight that is learned, not configured. Requests over the limit get 503 at once instead of queueing. The limit shrinks by a quarter when some route runs at least twice as slow as usual *and* what was let in already uses more than half the SLO (or when latency is far past the SLO). Otherwise it holds or grows.

  Then the request goes **directly** to the next instance from the orchestrator's routing table (a canary gets only its share), over keep-alive HTTP. If the orchestrator goes quiet, the entrance keeps the last table.
- **Pollen** links the two levels. The marker carries app, cell, route, the caller's key (`x-hive-key`, or else its address) and a trace id, signed with HMAC (`HIVE_POLLEN_SECRET`). Instances verify it. Doors and instances count traffic per route and key, and every 5 s each sends a summary on `hive.sys.pollen.<app>.<cell>`: core NATS only, not stored and unacknowledged, with the top 20 keys and full traces only for errors, slow and suspicious requests plus a 1% sample ([`packages/cell-kit/src/pollen.ts`](../packages/cell-kit/src/pollen.ts)).
- **Acquired, on the side: smarter and slower.** The **guard** ([`apps/guard`](../apps/guard)) reads the summaries and learns each route's and key's usual behaviour:

  | Anomaly | What the guard does |
  |---|---|
  | Enumeration (many 404s on an `:id` route from one key) | Blocks the key for 15 minutes |
  | Flood (one key far above the usual per-key rate) | Limits the key for 15 minutes |
  | Error spike, slowdown, heavy reads | Reports only |

  A key that is only an address (`ip:…`) is treated more strictly in the caller's favour, because one address can be thousands of people behind NAT. It is never limited for a flood, and it is blocked for enumeration only with at least 100 not-found answers making up at least 90% of its requests, and then for 2 minutes. Rules are published as `hive.sys.rules.<app>` and audited as `hive.sys.guard.rule-set` and `rule-cleared`. Address blocks are also written to `.hive/perimeter` as a list and a Caddy snippet, with optional reload and CrowdSec hooks. Caddy and CrowdSec are not run by this repository. `--observe` makes the guard report without acting.

Since protocol 1.18 a cell has exactly one HTTP door, the entrance, and one `rpsApp` bucket. Instances never get an outside port of their own. `HIVE_ENTRANCE_WORKERS=N` runs the entrance as N processes on one port that share the quota by demand and publish as one voice ([`primary.ts`](../apps/entrance/src/primary.ts)).

Not built yet: heavy guard rules through the quorum, a "serve from cache" rule, Cedar policies ([ADR-0005](adr/0005-policy-engine.md)), and a screen showing norms and active rules (the console shows anomalies in the journal).

## What the console shows: live and demo

The console ([`apps/dashboard`](../apps/dashboard)) gets its state from hive.stream. `npm run console` runs the **scripted demo**: a simulation from [`packages/simulation`](../packages/simulation), with no Docker needed. `npm run console -- --live` reads the live hive from NATS. The source is shown in the UI: *Live hive*, *Demo stream from the server*, or *Demo scenario in the browser*. See [console.md](console.md).

Even on the live hive, features Hive does not have yet are drawn from demo data and labelled *demo*:

| Live (with `--live` and the hive running) | Always demo data, labelled |
|---|---|
| Cells, groups, journal | Updates |
| Plans, quorum votes per check, orchestrator applying plans | Access log |
| Queen: election, heartbeat, homeostasis ladder, capacity plans | Apiary page |
| Storage evolution findings and changes | Project costs and deployments |
| Threat level and breakers (computed by hive.stream from its own WebSocket door) | The queen's chat answers (rule-based, no language model) |
| Apps and keys from `hive.config.yaml`, entrance census and clients | |
| Backups, drills, time machine | |

In the demo scenario, the class C plan is scripted and cannot really be rejected; storage changes are applied or rejected for real.
