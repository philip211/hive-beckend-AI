# Getting started

This guide takes you from a fresh clone to a running hive. First you open the console on a demo scenario, which needs no Docker. Then you start the real backend, send an order through the entrance, and watch the receipt cell react.

> The console UI is currently in Russian. Every screen is described in English in [console.md](console.md).

## Prerequisites

| | Version | Needed for |
|---|---|---|
| Node.js | 24 or newer | everything. Node runs the TypeScript sources directly, so there is no build step for the backend |
| npm | 11 (ships with Node 24) | workspaces |
| Docker | Docker Engine with Compose v2, or Docker Desktop | the real backend: Postgres, PgBouncer, NATS, MinIO |
| CPU | x86-64 | the Postgres image bundles the amd64 build of WAL-G |
| Memory | 4 GB free | Postgres, NATS and a few Node processes |

Windows, Linux and macOS on Intel work for development. For a server, use the Ubuntu 24.04 installer described in [operations.md](operations.md).

## 1. Install

```bash
git clone -b hive/pollen https://github.com/philip211/hive-beckend-AI.git hive
cd hive
npm install
```

## 2. Open the console on a demo scenario

```bash
npm run console
```

This starts three processes, already pointed at each other:

| Process | Address |
|---|---|
| Console (web UI) | http://localhost:5173 |
| `hive.stream`, a demo hive of 812 simulated cells | ws://127.0.0.1:8787/hive.stream |
| Entrance, the only door for frontends | http://127.0.0.1:8080 |

Open http://localhost:5173. You should see the sphere. Each hexagon is a cell, and it lights up while it works. The scenario walks through traffic peaks, failures, a quorum vote and an attack, so the screens fill up within a minute. If one process exits, the others stop too, so nothing is left half-running.

![Overview](media/overview.jpg)

Press `Ctrl K` (or `/`) for the command palette and `?` for the keyboard cheat sheet. To see every screen, read [console.md](console.md).

## 3. Check the machine

Before you start the real backend, let the installer check the machine:

```bash
npm run hive -- install --check
```

It checks the OS, CPU cores, memory, free disk, Docker with Compose and a running daemon, and ports 5532, 6432, 4222 and 8222. Each failed check prints a line telling you what to do. Add `--json` for a single machine-readable object, or `--quiet` to print only the problems.

## 4. Start the backend

```bash
npm run hive -- up
```

`up` starts the infrastructure in Docker and creates the streams:

- Postgres 17 on 127.0.0.1:5532;
- PgBouncer on 6432;
- NATS with JetStream on 4222 (monitoring on 8222);
- MinIO for backups on 9120/9121.

Every port binds to 127.0.0.1 only. The first run builds the Postgres image (with WAL-G, HypoPG and pgvector), so it takes a few minutes.

Then start the hive's own services:

```bash
npm run hive -- dev
```

`dev` runs `up` and then starts the hive's services:

| Service | Role |
|---|---|
| queen | watches the hive and proposes plans |
| quorum | checks every plan |
| orchestrator | runs the cells and applies plans |
| collector | storage analysis |
| keeper | backups |
| guard | flood and enumeration detection |

The orchestrator starts every cell instance on its own port. It also rolls instances to new code when you edit a cell. For load tests, use `npm run hive -- dev --no-watch`.

`dev` does not start the entrance or the stream. In a second terminal, start them together with the console on the live hive:

```bash
npm run console -- --live
```

## 5. Send an order

The example app `letok` has two cells. `orders` takes an order over HTTP and writes the row and an event in one transaction. `receipts` consumes the event and issues a receipt.

```bash
curl -X POST http://127.0.0.1:8080/v1/cells/letok/orders/orders \
  -H 'Content-Type: application/json' \
  -d '{"customerId":"c-1","currency":"RUB","items":[{"sku":"honey","quantity":2,"priceMinor":45000}]}'
```

PowerShell:

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:8080/v1/cells/letok/orders/orders -ContentType 'application/json' -Body '{"customerId":"c-1","currency":"RUB","items":[{"sku":"honey","quantity":2,"priceMinor":45000}]}'
```

Then check the state of the hive:

```bash
npm run hive -- status
```

The `orders` and `receipts` cells light up on the sphere in the live console, and the journal shows the order and its receipt.

## 6. Tests

```bash
npm test                  # unit tests across all packages (no Docker)
npm run typecheck
npm run test:integration  # real Postgres and NATS through Testcontainers (needs Docker)
npm run hive -- config    # validates hive.config.yaml, cell manifests and generated infra files
```

## 7. Stop

Stop `dev` and `console` with `Ctrl C`, then stop the containers:

```bash
npm run hive -- down
```

Data stays in Docker volumes. The next `up` starts where you left off.

## Where next

- [Concepts](concepts.md): cells, the queen, the quorum, plans and the signal vector.
- [Architecture](architecture.md): components, NATS subjects, the Postgres layout and ports.
- [Connecting an app](connecting-apps.md): the handshake and the client SDK.
- [Writing a cell](writing-cells.md): manifests, contracts, the outbox and the inbox.
- [Operations](operations.md): running the hive on an Ubuntu server under systemd.
