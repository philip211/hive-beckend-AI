# Hive

**A self-hosted backend that regulates itself, for a developer with a dozen projects on one server.**

Hive runs your apps' backends as small *cells* on one machine you own. Each project gets its own database, its own message-bus account and its own quotas. A rule-based *queen* watches every cell's vital signs and proposes plans: add an instance, cache a hot read, build an index, raise a quota. A *quorum* checks each plan, runs a canary, and either applies it or asks you. Every decision comes with its reasons, and you can watch it all on a live 3D console.

![Console tour](docs/media/console-tour.gif)

<sub>The console on the built-in demo scenario: `npm run console`, no Docker needed. [Full video (MP4)](docs/media/console-tour.mp4). The console UI is in Russian for now; [docs/console.md](docs/console.md) explains every screen in English.</sub>

## Why Hive

- **One server, many projects, no noisy neighbours.** Each app has its own Postgres database, a schema and role per cell, its own NATS account and a connection budget. Each app also has quotas for requests per second, storage and memory, so one project hitting its limits does not slow the others.
- **Self-regulation you can audit.** Plans go queen → quorum → orchestrator, and each process may publish only its own step. Plans are checked by policy, a dry run, a second reviewer and a 20% canary. Plans of class C wait for a human. The queen earns autonomy only as its forecasts come true.
- **Storage that evolves with load.** The collector finds slow reads in `pg_stat_statements`. The hive tests an index with HypoPG on a masked copy, builds it, measures it and rolls it back if it does not help. The same pipeline handles response caches and JSONB expression indexes.
- **Backups that are proven.** WAL-G and restic encrypt everything before it leaves the machine, so at most about a minute of writes lives only on the machine. A weekly drill restores into a scratch container and compares the result with the live data. A time machine brings up a copy of the hive at any moment.
- **Frontends hold no secrets.** A frontend proves who it is with a publishable key, its Origin, and for Telegram mini apps a signed `initData`. In return it gets a 5-minute Ed25519 token. A compatibility guard tells you which deployed frontend versions a schema change would break.
- **Contracts first.** TypeBox schemas, CloudEvents envelopes, a transactional outbox and idempotent JetStream consumers.

## Screenshots

| | |
|---|---|
| ![Overview](docs/media/overview.jpg) | ![Group detail](docs/media/group-orders.jpg) |
| **Overview.** Health, traffic, the queen, threats, and what needs attention | **Groups.** Load, state, response thresholds and versions per group |
| ![Plans](docs/media/plans.jpg) | ![Mechanisms](docs/media/mechanisms.jpg) |
| **Plans.** Class C waits for a human; A and B are applied after the quorum's checks | **Mechanisms.** The twelve self-regulation mechanisms, drawn on the sphere |
| ![Sandbox](docs/media/sandbox.jpg) | ![Backups](docs/media/backups.jpg) |
| **Query sandbox.** Build a query with the mouse, get it in JS, C# and curl | **Backups.** Restore drills and the time machine |

## Quick start

You need Node.js 24 and, for the real backend, Docker on an x86-64 machine.

```bash
git clone -b hive/pollen https://github.com/philip211/hive-beckend-AI.git hive
cd hive
npm install
npm run console               # demo console on http://localhost:5173
```

The real backend:

```bash
npm run hive -- install --check   # check the machine
npm run hive -- dev               # Postgres, PgBouncer, NATS, MinIO + queen, quorum, orchestrator, …
npm run console -- --live         # second terminal: entrance, live stream and console

curl -X POST http://127.0.0.1:8080/v1/cells/letok/orders/orders \
  -H 'Content-Type: application/json' \
  -d '{"customerId":"c-1","currency":"RUB","items":[{"sku":"honey","quantity":2,"priceMinor":45000}]}'
```

For a server, one script installs Docker Engine and Node 24 on a clean Ubuntu 24.04 machine and runs the hive under systemd:

```bash
sudo bash scripts/install-server.sh
```

## Documentation

| | |
|---|---|
| [Getting started](docs/getting-started.md) | from a clone to an order flowing through two cells |
| [Concepts](docs/concepts.md) | cells, the signal vector, the queen, the quorum, plans and classes |
| [Architecture](docs/architecture.md) | components, request and plan flows, NATS subjects, Postgres layout, ports |
| [The console](docs/console.md) | every screen of the web UI, with screenshots |
| [Connecting an app](docs/connecting-apps.md) | the entrance, the handshake and the `@hive/client` SDK |
| [Writing a cell](docs/writing-cells.md) | manifests, contracts, the outbox and the inbox, migrations |
| [Configuration](docs/configuration.md) | `hive.config.yaml` and environment variables |
| [Operations](docs/operations.md) | Ubuntu server, systemd, logs, backups and restore, upgrades |
| [Security](docs/security.md) | secrets, isolation, protections, and what to do before going public |
| [Load testing](docs/load-testing.md) | reproducible load runs and comparing machines |

Design decisions are recorded as [ADRs](docs/adr/README.md) (in Russian, summarised in [architecture.md](docs/architecture.md#architecture-decision-records)). The original, more detailed Russian notes are in [README.ru.md](README.ru.md).

## Repository layout

```
apps/        entrance, queen, quorum, orchestrator, collector, keeper, guard, stream, dashboard (console)
packages/    contracts, cell-kit, client (SDK), door, data, scan, analytics, simulation
cells/       example cells: orders, receipts
infra/       Docker Compose: Postgres 17 (WAL-G, HypoPG, pgvector), PgBouncer, NATS JetStream, MinIO
tools/       the `hive` CLI, the console launcher, load tests
scripts/     install-server.sh for Ubuntu 24.04
docs/        documentation and ADRs
```

Node 24 runs the TypeScript sources directly, so the backend has no build step. Turborepo runs tasks in dependency order and caches them.

```bash
npm test && npm run typecheck     # all packages, no Docker
npm run test:integration          # real Postgres and NATS through Testcontainers
```

## Status

Hive is a working prototype, not production software yet:

- The service-to-service passwords are public development defaults, and there is no TLS proxy yet.
- Some console screens use demo data and are marked as such.

See [security.md](docs/security.md#before-exposing-a-hive-to-the-internet) before you put a hive on the internet.

To report a vulnerability, open a private security advisory on this repository.
