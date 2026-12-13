# Architecture

This page shows how Hive's processes, infrastructure and data fit together: which component talks to which, how a request and a plan travel through the system, how NATS and Postgres are laid out, which ports are in use, and where everything lives in the repository. For the vocabulary (cell, queen, quorum, pollen and the rest) read [concepts.md](concepts.md) first. Everything below was checked against the code on the `hive/pollen` branch. Where a part is planned but not built yet, the page says so.

## Contents

- [Components](#components)
- [A request through the hive](#a-request-through-the-hive)
- [A plan's lifecycle](#a-plans-lifecycle)
- [NATS: subjects, streams and accounts](#nats-subjects-streams-and-accounts)
- [Postgres layout](#postgres-layout)
- [Ports](#ports)
- [Repository layout](#repository-layout)
- [Architecture decision records](#architecture-decision-records)
- [Configured but not enforced yet](#configured-but-not-enforced-yet)

## Components

```mermaid
flowchart LR
  client["Frontend or API client"]

  subgraph procs["Hive processes, Node 24"]
    entrance["Entrance :8080<br/>doors, quota, cache, fuse"]
    cells["Cell instances<br/>one process each, own port"]
    orchestrator["Orchestrator"]
    queen["Queen"]
    quorum["Quorum"]
    collector["Collector"]
    keeper["Keeper"]
    guard["Guard"]
    stream["hive.stream :8787"]
  end

  console["Console, Vite :5173"]

  subgraph infra["Docker Compose"]
    pgb["PgBouncer :6432"]
    pg[("Postgres 17 :5532")]
    nats[["NATS JetStream :4222"]]
    minio[("MinIO :9120")]
  end

  client -->|HTTP| entrance
  entrance -->|direct path| cells
  entrance -->|data, census, sessions| pgb
  entrance -->|files| minio
  entrance <-->|calls, pollen, quota, routing, rules| nats
  cells -->|queries| pgb
  cells <-->|events, vitals, pollen| nats
  pgb --> pg
  orchestrator -->|spawns, supervises| cells
  orchestrator -->|index trials and builds| pg
  orchestrator <-->|plans, routing| nats
  queen <-->|reads vitals, proposes| nats
  quorum <-->|votes, verdicts| nats
  collector -->|statistics, cell roles| pg
  collector -->|snapshots| nats
  guard <-->|pollen in, rules out| nats
  keeper -->|WAL-G, restic| minio
  pg -->|WAL archive| minio
  keeper <-->|backup state, requests| nats
  stream -->|reads streams| nats
  stream -->|history| pgb
  console -->|WebSocket| stream
  console -->|census, handshake check| entrance
```

| Component | Role | Started by | NATS user | Code |
|---|---|---|---|---|
| Entrance | The single HTTP door: handshake, data, auth, files, server functions, cells' HTTP; census and sessions | `npm run entrance`, or `npm run console` | `hive-entrance` | [`apps/entrance`](../apps/entrance) |
| Cell instances | Business logic built on the cell frame | the orchestrator | one per cell, in the app account | [`cells/`](../cells), [`packages/cell-kit`](../packages/cell-kit) |
| Orchestrator | Runs instances, publishes routing, applies approved plans | `npm run hive -- dev` | `hive-orchestrator` | [`apps/orchestrator`](../apps/orchestrator) |
| Queen | Homeostasis ladder, capacity, quota and storage plans (proposes only) | `npm run hive -- dev` | `hive-queen` | [`apps/queen`](../apps/queen) |
| Quorum | Checks plans, runs canaries and the human step, verifies forecasts | `npm run hive -- dev` | `hive-quorum` | [`apps/quorum`](../apps/quorum) |
| Collector | Storage snapshots from `pg_stat_statements` and generic plans | `npm run hive -- dev` | `hive-collector` | [`apps/collector`](../apps/collector) |
| Keeper | WAL-G base backups, restic file backups, restore drills, copies | `npm run hive -- dev` | `hive-keeper` | [`apps/keeper`](../apps/keeper) |
| Guard | Learns norms from pollen, sets short targeted rules | `npm run hive -- dev` | `hive-guard` | [`apps/guard`](../apps/guard) |
| hive.stream | WebSocket feed for the console (live bus or scripted demo), app report, change history, human decisions | `npm run stream:live`, or `npm run console -- --live` | `hive-stream` | [`apps/stream`](../apps/stream) |
| Console | Web UI | `npm run console` | none | [`apps/dashboard`](../apps/dashboard) |

`npm run hive -- up` starts only the infrastructure and creates the streams. `npm run hive -- dev` runs `up` and then uses turbo to start the queen, quorum, orchestrator, collector, keeper and guard ([`tools/hive.ts`](../tools/hive.ts)). On an Ubuntu server, [`scripts/install-server.sh`](../scripts/install-server.sh) runs each service as its own systemd unit instead. See [getting-started.md](getting-started.md) and [operations.md](operations.md).

## A request through the hive

The example cells show the full path: an HTTP order becomes a row and an event in one transaction, and a second cell consumes the event idempotently ([`cells/orders`](../cells/orders), [`cells/receipts`](../cells/receipts)).

```mermaid
sequenceDiagram
  autonumber
  participant C as Client
  participant E as Entrance
  participant O as orders instance
  participant DB as PgBouncer and Postgres
  participant N as NATS JetStream
  participant R as receipts instance

  C->>E: POST /v1/cells/letok/orders/orders
  Note over E: door: wipe and sign pollen marker,<br/>guard rules, rpsApp, cache, fuse
  E->>O: POST /orders with x-hive-pollen and traceparent
  O->>DB: BEGIN, INSERT order, INSERT outbox row, COMMIT
  O-->>E: 201 Created
  E-->>C: 201 Created
  Note over O: outbox relay, FOR UPDATE SKIP LOCKED
  O->>N: publish app.letok.orders.created.v1, msgID = event id
  N-->>O: ack from stream HIVE_APP
  O->>DB: mark outbox row published
  N->>R: deliver to durable consumer
  R->>DB: BEGIN, INSERT processed_events, INSERT receipt, INSERT outbox row, COMMIT
  R->>N: ack
  R->>N: relay publishes app.letok.receipts.issued.v1
```

- **Steps 1–2.** The entrance strips the `/v1/cells/<app>/<cell>` prefix and forwards the request to an instance from the routing table on `hive.sys.routing.<app>.<cell>` ([`apps/entrance/src/cells.ts`](../apps/entrance/src/cells.ts), [`packages/door/src/door.ts`](../packages/door/src/door.ts)). The orchestrator is not in this path.
- **Step 3.** Cells send queries through PgBouncer in transaction mode. Migrations go directly to Postgres, under an advisory lock.
- **Steps 6–10.** Delivery is at least once. A repeated publish is dropped within the stream's 2-minute duplicate window; after that, `processed_events` makes the consumer skip it ([`outbox.ts`](../packages/cell-kit/src/outbox.ts), [`inbox.ts`](../packages/cell-kit/src/inbox.ts)).
- **Failed events.** An event that fails its contract goes straight to the dead-letter stream. A failing handler is retried after 1, 5, 15 and 60 s, then dead-lettered with the reason in `Hive-Dead-Reason` ([`bus.ts`](../packages/cell-kit/src/bus.ts)).
- **Off the path.** Every 5 s, both the door and the instance send a pollen summary on `hive.sys.pollen.<app>.<cell>`, and the instance sends its signal vector on `hive.sys.cell.vitals.<cellId>`.

Other entrance routes take different paths. `/v1/data` goes to the app's own database with the `<app>-data` role through PgBouncer; live queries hold `LISTEN` on a direct Postgres connection. `/v1/call` is NATS request–reply on `hive.call.<app>.<cell>.<name>`. `/v1/files` streams to MinIO. See [connecting-apps.md](connecting-apps.md).

## A plan's lifecycle

Every arrow below is an event on `hive.sys.plan.*` in the `HIVE_SYS` stream, kept for a year for audit. Each process may publish only its own subjects (see the [account table](#accounts-and-who-may-publish-what)).

```mermaid
sequenceDiagram
  autonumber
  participant Q as Queen
  participant QU as Quorum
  participant O as Orchestrator
  participant S as hive.stream and console
  participant H as Person

  Q->>QU: plan.proposed, ops plus rollback plus forecast
  Note over QU: class = stricter of plan ops and earned trust
  QU->>QU: plan.voted policy
  QU->>QU: plan.voted dry-run
  QU->>QU: plan.voted reviewer, on a fresh reading
  opt class B or C
    QU->>O: plan.canary, share 0.2, window 60 s
    O-->>QU: plan.canary-started, or plan.trialed for an index
    Note over QU: watches the window
    QU->>QU: plan.voted canary
  end
  opt class C
    S->>H: plan awaits a decision
    H->>S: Approve or Reject
    S->>QU: plan.human, with the address it came from
    QU->>QU: plan.voted human
  end
  QU->>O: plan.approved, or plan.rejected at the first failed check
  O-->>QU: plan.applied, rolledBack true or false
  Note over QU: when the forecast is due
  QU->>QU: plan.verified, feeds earned autonomy
  opt index that did not keep its promise
    QU->>O: plan.revert
    O-->>QU: plan.reverted
  end
```

- **Classes.** A runs the first three checks, B adds the canary, and C adds the human step (`checksFor` in [`apps/quorum/src/quorum.ts`](../apps/quorum/src/quorum.ts)). Until 5 forecasts have been verified, every plan is at least `queen.autonomy.startAt` (default B).
- **Canary.** For a capacity plan, the orchestrator adds an instance that gets 20% of requests, or holds a leaving instance out of rotation. For an index, the canary is a HypoPG check followed by a masked-copy trial. For a cache or quota plan, it is the change itself, judged against the SLO.
- **History.** Every process replays the plan history on start. A decided plan is never voted on again. An applied plan is never applied twice. An approved but unapplied plan is applied if it has not expired.
- **Expiry.** A plan that expires before a verdict is rejected. A canary still running at that point is rolled back.

## NATS: subjects, streams and accounts

NATS 2.15 with JetStream. The configuration [`infra/nats/nats.conf`](../infra/nats/nats.conf) is generated from the cell manifests and `hive.config.yaml` by [`tools/natsConfig.ts`](../tools/natsConfig.ts). Event envelopes are CloudEvents 1.0 ([`packages/contracts/src/bus.ts`](../packages/contracts/src/bus.ts)).

### Subject families

| Subject | What | Stored |
|---|---|---|
| `app.<app>.<cell>.<event>.v<N>` | Business events. Only the named cell may publish its own. | `HIVE_APP` in the app's account |
| `dlq.<subject>` | Dead letters | `HIVE_DLQ` in the app's account |
| `hive.sig.<signal>.<app>.<cell>` | Fading self-regulation signals (for example tremble) | no |
| `hive.call.<app>.<cell>.<name>` | Server functions, request–reply from the entrance | no |
| `hive.sys.cell.register` | A cell instance's manifest at start | `HIVE_SYS` |
| `hive.sys.cell.vitals.<cellId>` | Signal vector every 5 s | `HIVE_VITALS`, latest only |
| `hive.sys.queen.lease` | Leader election lease | `HIVE_QUEEN`, 15 s |
| `hive.sys.queen.heartbeat` | Leader heartbeat every 5 s | `HIVE_VITALS`, latest only |
| `hive.sys.homeostasis.step` | Ladder moved | `HIVE_SYS` |
| `hive.sys.plan.*` | `proposed`, `voted`, `canary`, `canary-started`, `trialed`, `human`, `approved`, `rejected`, `applied`, `verified`, `revert`, `reverted` | `HIVE_SYS` |
| `hive.sys.quota.usage.<app>` | Admitted, refused and shed requests, every 5 s, from the entrance | `HIVE_VITALS`, latest only |
| `hive.sys.routing.<app>.<cell>` | A cell's instances, canary and cached routes, from the orchestrator | `HIVE_VITALS`, latest only |
| `hive.sys.rules.<app>` | The guard's rule table for an app | `HIVE_VITALS`, latest only |
| `hive.sys.guard.*` | `anomaly`, `rule-set`, `rule-cleared` | `HIVE_SYS` |
| `hive.sys.pollen.<app>.<cell>` | 5-second traffic summaries from doors and instances | no (core NATS) |
| `hive.sys.storage.snapshot.<app>` | Collector snapshots | `HIVE_STORAGE` |
| `hive.sys.entrance.clients.<app>` | Client versions, sessions and refusals every 10 s | `HIVE_VITALS`, latest only |
| `hive.sys.backup.state` / `.drill` / `.request` | Keeper state (latest only), drill results and console requests (audited) | `HIVE_VITALS` / `HIVE_SYS` |
| `hive.sys.threat.level`, `hive.sys.winter.*` | Defined in the contracts, exported to app accounts, but **no service publishes them yet** | `HIVE_SYS` |

### Streams

Defined in [`packages/cell-kit/src/bus.ts`](../packages/cell-kit/src/bus.ts) and created by the admin users during `npm run hive -- up`, never by cells.

| Stream | Account | Subjects | Retention |
|---|---|---|---|
| `HIVE_APP` | each `APP_<APP>` | `app.>` | 7 days, file, deduplicated by event id (2 min window), 75% of the app's disk share, refuses new messages when full |
| `HIVE_DLQ` | each `APP_<APP>` | `dlq.>` | 30 days, file, 20% of the app's disk share |
| `HIVE_SYS` | `HIVE` | audited `hive.sys.*` (register, threat, winter, homeostasis, plan, backup drill and request, guard) | 365 days, file |
| `HIVE_VITALS` | `HIVE` | vitals, heartbeat, backup state, quota usage, entrance clients, rules, routing | 1 message per subject, 60 s, memory |
| `HIVE_QUEEN` | `HIVE` | `hive.sys.queen.lease` | 1 message, 15 s, memory |
| `HIVE_STORAGE` | `HIVE` | `hive.sys.storage.>` | 2 days, file |

### Accounts and who may publish what

Each app gets an account, `APP_<APP>` (for example `APP_LETOK`), with its own JetStream limits. The hive's services live in `HIVE`. The two are connected only by explicit exports and imports:

- **App → HIVE.** The app account sends `hive.sys.cell.register`, `hive.sys.cell.vitals.<app>.>` and `hive.sys.pollen.<app>.>` into `HIVE` as service imports, so an app can report only its own vitals.
- **App → HIVE.** It exports `hive.call.<app>.>` as a service, so the entrance can call its functions.
- **HIVE → app.** It receives the streams `hive.sys.threat.level` and `hive.sys.winter.>`.
- An app's events never reach `HIVE`, and `HIVE` cannot read them.

| User | Account | May publish | May subscribe (besides `_INBOX.>`) |
|---|---|---|---|
| `<app>-<cell>` (generated per manifest) | `APP_<APP>` | its own `app.<app>.<cell>.*` events, `hive.sig.*.<app>.<cell>`, `hive.sys.cell.register`, its own `hive.sys.cell.vitals.<cellId>`, `hive.sys.pollen.<app>.<cell>`, the JetStream API of its own durable consumers, `dlq.<consumed subject>` | `hive.sig.>`, threat and winter, the `hive.call.<app>.<cell>.<name>` subjects it declares (with `allow_responses`) |
| `admin-<app>` | `APP_<APP>` | everything (creates the app's streams) | |
| `admin` | `HIVE` | everything (creates system streams) | |
| `hive-queen` | `HIVE` | `hive.sys.queen.lease`, `hive.sys.queen.heartbeat`, `hive.sys.homeostasis.step`, `hive.sys.plan.proposed` | reads `HIVE_SYS`, `HIVE_VITALS`, `HIVE_STORAGE`, `HIVE_QUEEN` via consumers |
| `hive-quorum` | `HIVE` | `hive.sys.plan.voted`, `.approved`, `.rejected`, `.canary`, `.verified`, `.revert` | reads `HIVE_SYS`, `HIVE_VITALS`, `HIVE_STORAGE` |
| `hive-orchestrator` | `HIVE` | `hive.sys.plan.applied`, `.canary-started`, `.trialed`, `.reverted`, `hive.sys.routing.>` | the same streams, and `hive.sys.pollen.>` |
| `hive-collector` | `HIVE` | `hive.sys.storage.snapshot.>` | |
| `hive-keeper` | `HIVE` | `hive.sys.backup.state`, `hive.sys.backup.drill` | `hive.sys.backup.request` |
| `hive-entrance` | `HIVE` | `hive.call.>`, `hive.sys.entrance.>`, `hive.sys.pollen.>`, `hive.sys.quota.usage.>` | `hive.sys.routing.>`, `hive.sys.rules.>` |
| `hive-guard` | `HIVE` | `hive.sys.guard.>`, `hive.sys.rules.>` | `hive.sys.pollen.>` |
| `hive-stream` | `HIVE` | `hive.sys.plan.human`, `hive.sys.backup.request` | reads `HIVE_SYS`, `HIVE_VITALS`, `HIVE_STORAGE` |

The separation of powers is enforced by these permissions:

- the queen cannot approve or apply;
- the quorum cannot apply;
- the orchestrator cannot approve;
- only hive.stream can carry a human decision, and only the keeper can act on a backup request.

All passwords in `infra/` are public development values. See [security.md](security.md).

## Postgres layout

Postgres 17, built from [`infra/postgres/Dockerfile`](../infra/postgres/Dockerfile) (the official image plus WAL-G, HypoPG, pgvector and the `hive-restore` script). PgBouncer 1.26 runs in front of it in transaction mode. The SQL is generated by [`tools/postgresConfig.ts`](../tools/postgresConfig.ts) into [`init.sql`](../infra/postgres/init.sql) and [`system.sql`](../infra/postgres/system.sql). `hive up` re-applies `system.sql` on every start; re-running it changes nothing.

| Database | Schemas | Roles | Used by |
|---|---|---|---|
| `<app>` (for example `letok`), one per app ([ADR-0004](adr/0004-postgres-isolation.md)) | one per cell (`orders`, `receipts`), owned by that cell's role, with `search_path` set to it | `<app>-<cell>`, for example `letok-orders` | the cell; the collector and the orchestrator's index work also connect as the cell's role |
| | `data`: SDK collections, `hive_users`, `hive_files` | `<app>-data` | the entrance (`/v1/data`, `/v1/auth`, `/v1/files`) |
| | `hive_stats`: `pg_stat_statements` and `hypopg` | `USAGE` granted to the app's cell roles only | collector, HypoPG trials |
| | `public` | closed to everyone | |
| `hive_system` | `analytics` (rollups and events for "What changed") | `hive-stream` | hive.stream history |
| | `entrance` (census, sessions, contract versions) | `hive-entrance` | the entrance |
| `hive` | default database of the `hive` superuser | `hive` | administration, restore drills and copies |

- Only an app's own roles may `CONNECT` to its database. A cell cannot enter a neighbour's schema; cells talk to each other over the bus.
- Statement and idle-in-transaction timeouts are set per role: 30 s / 60 s for cells and system roles, 15 s / 30 s for the data role.
- Postgres starts with `shared_preload_libraries=pg_stat_statements`, `archive_mode=on` with `archive_command=wal-g wal-push %p`, `archive_timeout=60` and `max_connections=200` ([`infra/docker-compose.yml`](../infra/docker-compose.yml)).

**Connection budget** (`connectionBudget` in [`tools/postgresConfig.ts`](../tools/postgresConfig.ts)):

| Share | Connections |
|---|---|
| `max_connections` | 200 |
| Kept for direct connections (migrations, `LISTEN`, backups, collector): 20% | 40 |
| `hive_system` through PgBouncer | 5 |
| Pool split between apps by `quotas.rpsApp`, clamped to 3–20 each, or fixed by `quotas.dbConnections` | 155 |

Each app's share becomes `max_db_connections` in [`pgbouncer.ini`](../infra/pgbouncer/pgbouncer.ini), so adding cells to an app does not multiply its Postgres connections. PgBouncer accepts up to 1000 client connections. `npm run hive -- config` reports a budget that does not fit.

## Ports

Everything in Docker Compose is published on `127.0.0.1` only ([`infra/docker-compose.yml`](../infra/docker-compose.yml)). The Node services also default to loopback.

| Service | Port | Bound to | Notes |
|---|---|---|---|
| Entrance | 8080 | `127.0.0.1` (`HOST`, `PORT`) | All outside HTTP traffic. Put a TLS proxy in front on a server (the installer does not set one up yet). |
| hive.stream | 8787 | `127.0.0.1` (`HIVE_HOST`, `HIVE_PORT`) | WebSocket at `/hive.stream`, plus `GET /apps`, `GET /changes`, `GET /health` |
| Console (Vite dev server) | 5173 | `localhost` | `npm run console -- --port 5188` picks another port |
| Postgres | 5532 → 5432 | `127.0.0.1` | Direct access for migrations, `LISTEN` and `psql`. 5532 avoids clashing with a local 5432. |
| PgBouncer | 6432 | `127.0.0.1` | All cell and service queries |
| NATS client | 4222 | `127.0.0.1` | |
| NATS monitoring | 8222 | `127.0.0.1` | for example `http://127.0.0.1:8222/jsz` |
| MinIO S3 API | 9120 → 9000 | `127.0.0.1` | Backups (`hive-backups`) and files (`hive-files`) |
| MinIO web console | 9121 → 9001 | `127.0.0.1` | |
| Backup copy (time machine) | 5533 | `127.0.0.1` | Only while a copy is running (`HIVE_BACKUP_COPY_PORT`) |
| Cell instances | random | see note | The orchestrator picks a free port on `127.0.0.1` and passes it as `PORT`. The routing table points the entrance at `127.0.0.1:<port>`. |

Note on cell instances: the cell frame listens on `HOST`, which defaults to `0.0.0.0` ([`packages/cell-kit/src/cell.ts`](../packages/cell-kit/src/cell.ts)), and the orchestrator does not set `HOST`. On a machine reachable from outside, set `HOST=127.0.0.1` in the orchestrator's environment (instances inherit it) or firewall the ephemeral ports. See [security.md](security.md).

## Repository layout

npm workspaces with turbo. Node 24 runs TypeScript directly, so packages export their sources (`"exports": "./src/index.ts"`) and have no build step.

```
apps/
  entrance/      the single HTTP door: handshake, data, auth, files, calls, /v1/cells direct path, census
  orchestrator/  runs cell instances, publishes routing, applies plans, adoption registry
  queen/         ladder, capacity, quota and storage plans; leader election
  quorum/        plan checks, canaries, human step, forecast verification
  collector/     storage snapshots per app
  keeper/        WAL-G and restic backups, restore drills, copies, in-place restore
  guard/         pollen norms, anomalies, targeted rules, perimeter files
  stream/        hive.stream: console feed (live or demo), apps report, history, human decisions
  dashboard/     the console (React, react-three-fiber)
packages/
  contracts/     TypeBox schemas, the single source of truth: events, manifest, plans, config, entrance protocol
  cell-kit/      the cell frame: manifest, health, metrics, bus, outbox, inbox, vitals, pollen, permissions
  door/          the per-cell door: pollen marker, rules, cache, fuse (admission), client address
  data/          collections to SQL, live queries, files, codegen
  storage/       storage snapshots, advisor rules, live index and cache plans
  client/        the frontend SDK (@hive/client)
  analytics/     rollups, baselines and "What changed"
  scan/          `hive scan`: reads a frontend and proposes a backend
  simulation/    the scripted demo hive shared by the browser and hive.stream
cells/
  orders/        example: HTTP order, row and event in one transaction
  receipts/      example: idempotent consumer, receipt and its own event
infra/
  docker-compose.yml   Postgres, PgBouncer, NATS, MinIO
  nats/          nats.conf (generated)
  pgbouncer/     pgbouncer.ini, userlist.txt (generated)
  postgres/      Dockerfile, hive-restore.sh, init.sql and system.sql (generated)
tools/
  hive.ts        the CLI: install, up, dev, status, down, config, infra-config, scan, codegen, app, backup
  console.ts     `npm run console`: stream, entrance and console together
  install.ts, natsConfig.ts, postgresConfig.ts, backupKeys.ts   machine checks and generators
  loadtest/      `npm run loadtest`, report and table fill
scripts/
  install-server.sh    Ubuntu 24.04 server install with systemd units
docs/
  adr/           architecture decision records (Russian)
hive.config.yaml       thresholds, quotas, mechanism switches, apps
```

Runtime state that is not in git: `.hive/instances` (orchestrator registry with tokens), `.hive/logs` (instance logs), `.hive/perimeter` (guard block lists), `.runs/` (load-test output), and `infra/.env.backup` and `infra/.env.files` (keys).

Related guides: [getting-started.md](getting-started.md), [configuration.md](configuration.md), [writing-cells.md](writing-cells.md), [connecting-apps.md](connecting-apps.md), [console.md](console.md), [security.md](security.md), [operations.md](operations.md), [load-testing.md](load-testing.md).

## Architecture decision records

The ADRs in [`docs/adr`](adr/README.md) are written in Russian. Each has context, options, the decision and its consequences.

| ADR | Topic | Decision, in one line | Status |
|---|---|---|---|
| [0001](adr/0001-core.md) | Core: build or adopt Supabase | Own control core; ready-made components (Postgres, NATS) underneath | Accepted |
| [0002](adr/0002-pilot.md) | Pilot application | Which real app goes on the hive first, and which second | Accepted |
| [0003](adr/0003-audience.md) | Who it is for | Own projects and clients; one owner per hive | Accepted |
| [0004](adr/0004-postgres-isolation.md) | App isolation in Postgres | Database per app, schema and role per cell, RLS planned for end users (the entrance currently enforces rules in compiled SQL) | Accepted |
| [0005](adr/0005-policy-engine.md) | Policy engine | Cedar for the guard, TypeScript for plan checks (Cedar is not integrated yet) | Accepted |
| [0006](adr/0006-cell-runtime.md) | Running cells | A runtime interface: processes and Docker now, Kubernetes later (only the process runner exists today) | Accepted |
| [0007](adr/0007-pricing.md) | Pricing model | By hive size with a hard cap; self-hosting free; figures later | Accepted |
| [0008](adr/0008-positioning.md) | One-sentence positioning | A backend for a developer with many projects: one server, holds its own load, the bill never exceeds what you set | Under review |
| [0009](adr/0009-storage-evolution.md) | Storage: choose a database or evolve | Postgres by default; evolve usage by measurement in risk classes; `add-index` is class B | Accepted |
| [0010](adr/0010-pollen.md) | Request path: front gate or fast path with a guard on the side | A cheap fuse in the path, norms and targeted rules on the side via pollen, direct path from the entrance; each stage measured | Accepted, stages 0–3 built |

## Configured but not enforced yet

`hive.config.yaml` validates the whole intended configuration, but some sections are not read by any service yet. Do not rely on them for protection:

- `security.tls`, `security.cells` (mTLS, read-only filesystem, run as root), `security.egress`, `security.images`, `security.admin`;
- `queen.enabled`, `queen.model`, `queen.cycle`, `queen.maxPlansPerHour` (the live queen is rule-based and always runs when started; `queen.autonomy` **is** used, by the quorum);
- `quotas.aiTokensPerDay`;
- the threat level: hive.stream computes one from what its own WebSocket door sees, and the console shows it, but it is not published on the bus, and the entrance's threat level is always 0 in the default setup.

See [configuration.md](configuration.md) for the keys that are in effect.
