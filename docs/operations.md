# Operations

This guide covers running a hive as a long-lived service: installing it on an Ubuntu server, managing it with systemd, and reading its logs. It also covers backups and restores, configuration changes, and upgrades.

> Read [security.md](security.md) before you expose a hive to the internet. The service-to-service passwords are still public development defaults.

## Install on Ubuntu 24.04

[`scripts/install-server.sh`](../scripts/install-server.sh) turns a clean Ubuntu 24.04 (x86-64) machine into a running hive in production mode. Production mode means no file watching and no turbo: every service is a plain `node` process under systemd.

```bash
git clone -b hive/pollen https://github.com/philip211/hive-beckend-AI.git hive
cd hive
sudo bash scripts/install-server.sh
```

| Option | Meaning |
|---|---|
| `--entrance-workers N` | run the entrance in N processes on one port (default 1). Use it on multi-core servers |
| `--fill-orders ROWS` | fill `orders.orders` with ROWS synthetic rows, for load tests comparable with another machine |
| `--no-start` | install and write the units, but do not start the hive |
| `--force` | continue even if the OS is not Ubuntu 24.04 |

What the script does:

1. **Installs Docker Engine and Node 24.** Docker Engine (not Desktop) and the Compose plugin come from Docker's apt repository. Node 24 comes from NodeSource.
2. **Creates the `hive` user.** Its home is `/var/lib/hive`, and it is in the `docker` group.
3. **Copies the code to `/opt/hive`** and runs `npm ci` as `hive`. Local data, keys and `node_modules` are not copied.
4. **Writes the secrets to `/etc/hive`.** The files are mode 0640, owned by `root:hive`, and are generated once:
   - `hive.env` holds `HIVE_POLLEN_SECRET` and is read by every service;
   - `entrance.env` holds `HIVE_ENTRANCE_KEY` (the token signing key) and `HIVE_ENTRANCE_WORKERS`. Only the entrance reads it, because the orchestrator passes its own environment on to the cells.
5. **Installs the systemd units** and starts `hive.target`.
6. **Waits until the hive is ready.** It checks that NATS is healthy, the entrance answers, both example cells report ready, and the stream answers.

Running the script again updates the code and restarts the services. Data in the Docker volumes and the secrets in `/etc/hive` are kept.

## Services

| Unit | Process |
|---|---|
| `hive-infra` | `node tools/hive.ts up`: Postgres, PgBouncer, NATS, MinIO and the streams (a oneshot unit; stop runs `docker compose stop`) |
| `hive-queen` | `apps/queen` |
| `hive-quorum` | `apps/quorum` |
| `hive-orchestrator` | `apps/orchestrator`, which runs the cell instances |
| `hive-collector` | `apps/collector` |
| `hive-keeper` | `apps/keeper`, for backups |
| `hive-guard` | `apps/guard` |
| `hive-entrance` | `apps/entrance`, the only door, on 127.0.0.1:8080 |
| `hive-stream` | `apps/stream --live`, which feeds the console, on 127.0.0.1:8787 |

`hive.target` groups them all:

```bash
sudo systemctl status hive.target
sudo systemctl restart hive.target
sudo systemctl stop hive.target
journalctl -u 'hive-*' -f
```

Each service restarts when it crashes and runs with `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=full` and a limit of 65 536 open files.

**The orchestrator stops alone** (`KillMode=process`). If it crashes or restarts, the cell instances keep serving. The new orchestrator *adopts* them from its registry (`.hive/instances/`) without a gap in traffic. An instance that was a canary when the orchestrator died is rolled back rather than adopted as a full member. To kill only the orchestrator and leave the cells running:

```bash
sudo systemctl kill --kill-whom=main -s KILL hive-orchestrator
```

`systemctl stop hive-orchestrator` still drains and stops the cells.

## Logs

| What | Where | Kept |
|---|---|---|
| All services (systemd) | `/var/log/hive/hive.log`, and `journalctl -u 'hive-*'` | 7 days (logrotate) |
| Each cell instance | `.hive/logs/<cell>-<instance>.log`, mode 0600 | 3 days |

Instance logs go to files, so an adopted instance's output is not lost when its orchestrator dies. The orchestrator echoes them to its own output, and after adoption it follows each file from its end.

Logs are scrubbed before they are written. Passwords in URLs, bearer tokens, JWTs, e-mail addresses and fields named like `password`, `token`, `secret`, `cookie`, `authorization`, `apiKey`, `initData`, `email` or `phone` become `[скрыто]` ("hidden"). See [security.md](security.md).

The entrance logs its own stalls. A turn of its event loop longer than 10 ms is logged as `slow:`, and longer than 50 ms as `stall:`, together with the CPU time it used. Once a minute it writes a summary.

## Configuration changes

Most settings live in `hive.config.yaml` (see [configuration.md](configuration.md)). The entrance, the stream and the orchestrator's quota buckets re-read it without a restart. A broken edit is not applied: the last valid file stays in force, and the log says what is wrong.

After you change a cell manifest or an app entry, regenerate the infrastructure files:

```bash
npm run hive -- config         # validate first
npm run hive -- infra-config   # regenerate nats.conf, init.sql, system.sql, pgbouncer.ini, userlist.txt
```

`infra-config` writes only the files that changed. It then makes a running NATS reload its configuration (a restart when accounts change) and sends SIGHUP to PgBouncer. `system.sql` is applied on the next `hive up`.

## Backups

The keeper (`apps/keeper`) counts a backup only after a restore from it has been tested.

- **Databases, continuously.** Postgres ships every closed WAL segment to WAL-G, and an idle minute still closes a segment, so at most about a minute of writes lives only on the machine. A base backup runs daily: one full backup, then up to six deltas. Four full chains are kept. Data is compressed with zstd and encrypted with libsodium before it leaves the machine.
- **Files.** restic backs up the NATS volume, `hive.config.yaml` and `infra/` every 6 hours. It keeps 7 daily and 4 weekly snapshots.
- **Restore drill, weekly.** The latest backup and the whole WAL are restored into a temporary container. The result is compared with the live hive: the same databases, row counts per table, and intact B-tree indexes (`amcheck`).

On a local hive, backups go to MinIO (bucket `hive-backups`). On a server, they can go to any S3-compatible storage. `hive up` generates the keys once into `infra/.env.backup` (mode 0600, never committed) and never replaces that file.

> **Keep a copy of `infra/.env.backup` away from the machine.** Without `WALG_LIBSODIUM_KEY` and `RESTIC_PASSWORD`, nobody can read the backups.

```bash
npm run hive -- backup list
npm run hive -- backup now
npm run hive -- backup drill
npm run hive -- backup restore --to 2026-12-09T16:18:00Z
```

`restore` asks you to confirm by typing a word, or takes `--yes`. It works in this order, so nothing it replaces is lost:

1. Stops PgBouncer.
2. Takes a safety backup.
3. Waits until the WAL is archived.
4. Restores the base backup into the Postgres volume and replays the WAL up to the target time, on a new timeline.
5. Restarts PgBouncer.
6. Takes a fresh full backup on the new timeline.

At the end it prints the command that undoes the restore.

In the console, **Backups → Time machine** brings up a copy of the hive at any moment on `127.0.0.1:5533` without touching live data.

![Backups](media/backups.jpg)

## Upgrading

On a server, pull the new code in the folder you cloned, then run the installer again:

```bash
cd hive && git pull
sudo bash scripts/install-server.sh
```

It syncs `/opt/hive`, runs `npm ci` and restarts the services. Cells are restarted by the orchestrator.

## Health and status

```bash
npm run hive -- status                     # infrastructure, services and cells
curl -s http://127.0.0.1:8080/health       # entrance
curl -s http://127.0.0.1:8222/healthz      # NATS
curl -s http://127.0.0.1:8787/health       # stream: clients, threat level, event-loop delay
```

## Load testing

See [load-testing.md](load-testing.md). To compare two machines, use the same seed and the same table size on both.
