# Configuration

A hive is configured in two places. `hive.config.yaml`, at the repository root, holds every app, quota, threshold and mechanism switch, and lives in version control. Environment variables hold what differs per machine or must stay secret: ports, connection strings, signing keys, bot tokens. This page covers both. It also covers the infrastructure files the hive generates from cell manifests and the config. The schema is [`HiveConfig` in packages/contracts](../packages/contracts/src/config.ts). If this page and the code disagree, the code is right.

## Checking the file

```sh
npm run hive -- config
```

The command ([tools/hive.ts](../tools/hive.ts), `checkConfig`) runs these checks in order and exits with code 1 if any of them fails:

1. **Schema.** The file is checked against `HiveConfig`. Every object is closed, so an unknown or misspelled key is an error. All schema problems are reported on one line.
2. **Rules the schema cannot express** (`configProblems`, `dataProblems`). These run only after the schema check passes. See [Validation rules](#validation-rules).
3. **Cell manifests.** Every manifest listed in `MANIFESTS` in `tools/hive.ts` is checked against the manifest rules (see [writing-cells.md](writing-cells.md)).
4. **Budgets.** The apps' Postgres connection budget must fit in what PgBouncer may open, and their JetStream disk and memory must fit in the NATS limits.
5. **Postgres ceiling.** `infra/docker-compose.yml` must start Postgres with `-c max_connections=200`, the number the connection budget is split from.
6. **Generated files.** `nats.conf`, `init.sql`, `system.sql`, `pgbouncer.ini` and `userlist.txt` must match what `npm run hive -- infra-config` would write now.
7. **Compatibility guard.** Every frontend version that connected in the last 7 days (from the entrance's census in Postgres) is compared with the contract the file now declares. A version the new file would break is reported as a **warning**, not an error: removing something nobody uses any more is the contract step of expand/contract. If the census is unreachable, the command says so and moves on. Set `HIVE_COMPAT=off` to skip this step.

A sound file prints one line, for example:

```text
hive.config.yaml is valid: hive my-hive, apps letok, mafia; 2 cell manifests are sound, nats.conf, init.sql, system.sql, pgbouncer.ini, userlist.txt match them
```

To add an app without editing YAML by hand, run `npm run hive -- app create <id> [--title <name>] [--platform <platform>] [--domain <host>] [--scan <frontend folder>]`. It checks the whole file with the new entry (schema, rules and connection budget) before writing anything, then regenerates the infrastructure files. See [connecting-apps.md](connecting-apps.md).

## File reference

Durations are strings matching `^\d+(ms|s|m|h|d)$`, for example `250ms`, `30s`, `5m`, `24h`, `365d`. A *share* is a number from 0 to 1.

The file has five top-level sections, all required: `hive`, `security`, `regulation`, `queen` and `apps`. The header comment of the file and of the schema describe who may change what. The queen may propose changes to `regulation` and `apps.*.quotas` (class B plans). Only a person changes `security` and `queen` (`mayChangeConfig` in [config.ts](../packages/contracts/src/config.ts)).

Many keys are already validated but not yet read by any running service. The **Read by** column says which keys have an effect today.

### `hive`

```yaml
hive:
  name: my-hive
  region: eu-central
  stage: A          # A: one server, B: two sites
```

| Key | Type | Meaning | Read by |
|---|---|---|---|
| `name` | `^[a-z][a-z0-9-]*$` | The hive's name. The entrance puts it in the issuer of the tokens it signs (`iss: hive:<name>`). | entrance, console |
| `region` | non-empty string | Where the hive runs. | not read yet |
| `stage` | `A` \| `B` | `A` is one server, `B` is two sites. Only stage A is built. | not read yet |

### `security`

Only a person changes this section.

```yaml
security:
  tls: { minVersion: "1.3", hsts: true }
  tokens: { accessTtl: 15m, refreshTtl: 30d, rotateRefresh: true }
  cells: { mtls: true, certTtl: 1h, runAsRoot: false, readOnlyFs: true }
  egress: { default: deny, blockPrivateRanges: true }
  images: { requireSignature: true }
  admin: { requireVpn: true, requirePasskey: true }
  threat: { autoRaiseTo: 3, autoLowerFrom: 1 }
  audit: { retention: 365d, immutableCopy: true }
```

| Key | Type | Meaning | Read by |
|---|---|---|---|
| `tokens.accessTtl` | duration | Lifetime of a signed-in person's access token. | entrance (live) |
| `tokens.refreshTtl` | duration | Lifetime of the refresh token. Must be longer than `accessTtl`. | entrance (live) |
| `tokens.rotateRefresh` | boolean | Issue a new refresh token on every refresh. | entrance (live) |
| `tls.minVersion` | `"1.2"` \| `"1.3"` | Minimum TLS version. | not read yet: TLS ends at your proxy (see [security.md](security.md)) |
| `tls.hsts` | boolean | Send HSTS. | not read yet |
| `cells.mtls`, `cells.certTtl` | boolean, duration | Mutual TLS between cells and certificate lifetime. | not built yet |
| `cells.runAsRoot`, `cells.readOnlyFs` | boolean | Container hardening of cell instances. | not built yet: instances run as plain Node processes |
| `egress.default`, `egress.blockPrivateRanges` | `deny`\|`allow`, boolean | Outbound policy for cells. | not built yet |
| `images.requireSignature` | boolean | Refuse unsigned cell images. | not built yet (manifest digests are placeholders) |
| `admin.requireVpn`, `admin.requirePasskey` | boolean | How the console is reached. | not built yet |
| `threat.autoRaiseTo` | `1`\|`2`\|`3` | The highest threat level the guard may set by itself. | not read yet |
| `threat.autoLowerFrom` | `1`\|`2`\|`3` | The guard lowers the level by itself only from this level. Must not be above `autoRaiseTo`. | not read yet |
| `audit.retention`, `audit.immutableCopy` | duration, boolean | Audit trail retention. | not read yet (the `HIVE_SYS` stream keeps a year, fixed in code) |

### `regulation`

The self-regulation mechanisms. Each one has its own `enabled` flag, so you can compare the hive with and without it.

```yaml
regulation:
  thresholds:   { enabled: true, spread: [0.5, 2.0] }
  dance:        { enabled: false, poolShare: 0.3 }
  tremble:      { enabled: true, handoffWaitMs: 250, ttl: 30s }
  homeostasis:  { enabled: true, ladder: [cache, scale, degrade, shed] }
  winter:       { enabled: true, enterAt: { cpu: 0.85, budget: 1.0 } }
  hygiene:      { enabled: true, anomalySigma: 4, minHistory: 24h }
  hysteresis:   { cooldown: 120s, maxChangePerPlan: 0.2 }
  storage:      { slowReadMs: 100, minRowsForIndex: 10000 }
```

| Key | Type | Meaning | Read by |
|---|---|---|---|
| `homeostasis.enabled`, `homeostasis.ladder` | boolean, list of `cache`, `scale`, `degrade`, `shed` | The steps of the homeostasis ladder. The orchestrator turns on the `pressure.cache` routes cells declare when a project reaches the step where `cache` sits in this list. If the ladder has no `cache` step, or the mechanism is off, pressed cells are not cached. | orchestrator (at start) |
| `hysteresis.cooldown` | duration | How long things must stay calm before a reaction is undone. The orchestrator uses it to turn the pressure cache off. The queen waits this long between two quota plans for one app. | orchestrator (at start), queen (live) |
| `hysteresis.maxChangePerPlan` | share | The largest relative change one quota plan may make. The queen sizes plans by it and the quorum refuses plans above it. | queen, quorum (live) |
| `storage.slowReadMs`, `storage.minRowsForIndex` | number, integer | The index rule: a filtered read slower than `slowReadMs` on a table with at least `minRowsForIndex` rows is worth an index. Optional. Without it the defaults hold (100 ms, 10 000 rows). | queen (live, at every storage snapshot) |
| `thresholds.enabled`, `thresholds.spread` | boolean, `[low, high]` | Spread of reaction thresholds across workers. `low` must not be above `high`. | not read yet: the queen scales cells by each manifest's `threshold` |
| `tremble.enabled`, `tremble.handoffWaitMs`, `tremble.ttl` | boolean, number, duration | The tremble signal when a cell cannot hand work over in time. | not read yet: cell-kit takes the limit from `HIVE_TREMBLE_MS` (default 250) and the signal lives 30 s |
| `dance.*`, `winter.*`, `hygiene.*` | | Recruitment dance, winter mode, hygiene. | not built yet |

### `queen`

Only a person changes this section.

```yaml
queen:
  enabled: false
  model: { primary: <model id>, fallback: none }
  cycle: 5m
  maxPlansPerHour: 6
  autonomy: { startAt: B, minAccuracy: 0.8 }
  heartbeat: { every: 5s, electAfter: 15s }
```

| Key | Type | Meaning | Read by |
|---|---|---|---|
| `autonomy.startAt` | `A`\|`B`\|`C` | The risk class every plan starts at until the queen has a track record of checked forecasts. Autonomy is earned. | quorum (at start) |
| `autonomy.minAccuracy` | share | The share of forecasts that must come true for plans to keep their own class. Below it, plans are judged one class stricter. | quorum (at start) |
| `enabled`, `model.primary`, `model.fallback`, `cycle`, `maxPlansPerHour` | | Settings of a model-driven queen. | not built yet |
| `heartbeat.every`, `heartbeat.electAfter` | duration | Heartbeat and election timing. `electAfter` must cover at least two heartbeats. | not read yet: the beat (5 s) and the lease (15 s) are fixed in code |

The queen service that runs today ([apps/queen](../apps/queen/src/main.ts)) is rule-based. It runs whatever `enabled` says. See [concepts.md](concepts.md).

### `apps`

One entry per application, keyed by its id (`^[a-z][a-z0-9_-]*$`). The id is what machines use: the SDK, NATS accounts (`APP_<ID>`), the Postgres database name and cell ids (`<app>.<cell>.v<N>`).

```yaml
apps:
  letok:
    title: Letok
    platforms: [web, telegram]
    origins: ["https://letok.example.com"]
    publishableKeys: [pk_dev_letok_4f9a1c7e2b]
    telegramBotTokenEnv: HIVE_LETOK_BOT_TOKEN
    capabilities: { data: "^1", stream: "^1", auth: "^1", files: "^1" }
    quotas: { rpsUser: 10, rpsApp: 2000, storageGb: 5, aiTokensPerDay: 0 }
    slo: { p95Ms: 150, errorRate: 0.001 }
    data:
      collections:
        reviews:
          fields:
            sku: { type: text, maxLength: 64 }
            authorId: { type: uuid }
            stars: { type: integer }
            text: { type: text, maxLength: 2000, optional: true }
            createdAt: { type: timestamp, auto: now }
          owner: authorId
          read: public
          write: owner
          live: true
          indexes: [[sku, createdAt]]
    files:
      buckets:
        review-photos: { maxMb: 5, types: ["image/png", "image/jpeg", "image/webp"], read: public, write: owner }
```

| Key | Type | Meaning |
|---|---|---|
| `title` | string, 1–60 chars, optional | The name people see in the console. |
| `platforms` | list of `web`, `telegram`, `react-native`, `unity`, `server`, at least one | Platforms the entrance accepts in the handshake. A client on another platform is refused. |
| `origins` | list of `https://host[:port]` | Browser origins allowed to connect. Only lowercase `https` origins are accepted here. For local frontends on `http://localhost`, use `HIVE_DEV_ORIGINS`. |
| `publishableKeys` | list of `^pk_[A-Za-z0-9_]{16,64}$`, at least one | Keys the entrance accepts for this app. They only name the app, so they are safe in a frontend and live in this file. To rotate: add the new key, ship frontends with it, then remove the old one. |
| `telegramBotTokenEnv` | `^[A-Z][A-Z0-9_]*$`, optional | For a Telegram mini app: the **name** of the environment variable that holds the bot token, used to check the signature of `initData`. The token itself is a secret and never goes in this file. |
| `capabilities` | map of `data`, `stream`, `ai`, `files`, `auth` to a semver range (`^1`, `~1.2`, `1.0.0`), at least one | The capability versions the app is enabled for. The handshake negotiates against them. The `ai` capability is in the catalog, but no AI endpoint is built yet. |
| `quotas.rpsUser` | integer ≥ 1 | Requests per second for one session. Must not be above `rpsApp`. |
| `quotas.rpsApp` | integer ≥ 1 | Requests per second for the whole app: one bucket at the entrance, shared by `/v1/data` and the direct path to cells (`/v1/cells/...`). It also weights the app's share of Postgres connections. |
| `quotas.storageGb` | number > 0 | Storage the app may hold (its database and its files). At the limit, writes through the entrance are refused, while reads and deletes keep working. |
| `quotas.aiTokensPerDay` | integer ≥ 0 | AI token budget. Not enforced yet. |
| `quotas.dbConnections` | integer 1–100, optional | Postgres connections the app may hold through PgBouncer. Without it, the app gets a share of the pool weighted by `rpsApp`, between 3 and 20. |
| `slo.p95Ms`, `slo.errorRate` | number > 0, share | The app's promise: p95 latency and error rate. Shown in the console. The SLO the hive enforces is each cell manifest's `slo`. |
| `data.collections` | map, optional | Collections the frontend reaches through the SDK (`hive.data('reviews')`). Requires `capabilities.data`. See below. |
| `files.buckets` | map, optional | File buckets the frontend uploads to (`hive.files.upload('review-photos', blob)`). Requires `capabilities.files`. See below. |

#### `data.collections.<name>`

The entrance makes each collection a table in the app's own database (schema `data`, role `<app>-data`). As the declaration grows, it adds columns and indexes. It never drops anything. Collection names match `^[a-z][a-z0-9_]{0,40}$`, and field names match `^[a-z][A-Za-z0-9_]{0,40}$`. Every row gets an `id` (uuid) made by the hive.

| Key | Meaning |
|---|---|
| `fields.<field>.type` | `text`, `integer`, `number`, `boolean`, `timestamp`, `json`, `enum` or `uuid`. |
| `fields.<field>.optional` | The field may be null. Every field is required otherwise. |
| `fields.<field>.unique` | Unique values. |
| `fields.<field>.values` | For `enum` only: the allowed values (required for an enum). |
| `fields.<field>.auto: now` | For `timestamp` only: the hive sets it on insert, whatever the frontend sends. |
| `fields.<field>.maxLength` | For `text` only. |
| `owner` | The `uuid` field that holds the id of the person a row belongs to. It is filled from the signed-in person's token, never from what the frontend sends. |
| `read` | `public` (anyone with the app's key), `signed-in` or `owner`. |
| `write` | `signed-in`, `owner`, or `nobody` (only a cell writes). |
| `live` | Frontends may subscribe with `.live()`. |
| `indexes` | Extra indexes as lists of 1–4 fields, for example `[[sku, createdAt]]`. |

#### `files.buckets.<name>`

Bucket names match `^[a-z][a-z0-9-]{0,40}$`.

| Key | Meaning |
|---|---|
| `maxMb` | Largest file, up to 100 MB. |
| `types` | Allowed MIME types or families (`image/png`, `image/*`), 1–32 entries. The type is checked against this list and against the file's first bytes. |
| `read` | `public`, `signed-in` or `owner`. |
| `write` | `signed-in` (any signed-in person uploads and removes any file), `owner` (removes only their own) or `nobody`. |

### Validation rules

Beyond the schema, `npm run hive -- config` and every service that validates the file refuse a config where any of these is true:

- `security.threat.autoLowerFrom` is above `autoRaiseTo`.
- `security.tokens.accessTtl` is not shorter than `refreshTtl`.
- `regulation.thresholds.spread` does not go from low to high.
- `queen.heartbeat.electAfter` is shorter than two `heartbeat.every`.
- An app with platform `web` has no origin.
- An app with platform `telegram` has no `telegramBotTokenEnv`.
- A publishable key belongs to two apps.
- `quotas.rpsUser` is above `quotas.rpsApp`.
- An app declares `data` without `capabilities.data`, or `files` without `capabilities.files`.
- A collection name starts with `hive_`, or declares its own `id` field.
- `values` is set on a non-enum field or missing on an enum, `auto: now` is set on a non-timestamp field, or `maxLength` is set on a non-text field.
- `read` or `write` is `owner` but there is no `owner` field, or the owner field is missing or not a `uuid`.
- An index names a field that does not exist.

## How changes are picked up

No service needs a restart for an app, key, origin or quota change. Each service reads the file in its own way:

| Service | What it reads | When |
|---|---|---|
| entrance (`apps/entrance`) | The whole file, validated (schema and rules). | Checks the file every second. An invalid edit is logged and **ignored**: the last sound config stays in force. At start, an invalid file stops the entrance. On reload it also creates or extends the tables of declared collections. |
| orchestrator (`apps/orchestrator`) | `apps.*.quotas.rpsApp`; `regulation.homeostasis` and `regulation.hysteresis.cooldown`. | Checks the file every 2 seconds. When an existing app's `rpsApp` changes, it reruns `infra-config` and sends PgBouncer a `SIGHUP` if `pgbouncer.ini` changed. It also does this once at start. It reads the regulation keys only at start. |
| queen (`apps/queen`) | `regulation.hysteresis`, `regulation.storage`. | At every quota usage report and every storage snapshot. |
| quorum (`apps/quorum`) | `queen.autonomy` (validated); `regulation.hysteresis.maxChangePerPlan` and `apps.*.quotas`. | Autonomy at start. The others at every vote. |
| hive.stream (`apps/stream`) | The whole file, for `GET /apps` (the console's projects page). | On every request. |
| guard (`apps/guard`) | The list of app ids. | At start, to read back its last rule tables. |

A quota plan approved by the quorum changes the file itself. The orchestrator rewrites only the one number under `apps.<app>.quotas`, and only if it still has the value the plan was written for (compare-and-set). Comments and layout stay as they were, and the whole file is validated before it is written.

Some changes need more than a reload:

- **Bot tokens** are read from the entrance's environment. Set the variable named by `telegramBotTokenEnv` before you start the entrance.
- **A new app with `data` or `files`** needs its database, role and connection budget. Run `npm run hive -- infra-config`, then `npm run hive -- up` (it applies `system.sql` and reloads PgBouncer). The entrance picks up the entry by itself.
- **`quotas.dbConnections`** changes the connection budget, but the orchestrator follows only `rpsApp`. Run `npm run hive -- infra-config` after you change it.

`HIVE_CONFIG` points the entrance, queen, quorum and hive.stream at a different file. The orchestrator, the guard and the `npm run hive` commands always read `hive.config.yaml` at the repository root.

## Generated infrastructure files

`npm run hive -- infra-config` (alias `nats-config`) writes these files from the cell manifests (`MANIFESTS` in [tools/hive.ts](../tools/hive.ts)) and from the apps in `hive.config.yaml`. Never edit them by hand: `npm run hive -- config` fails if they drift.

| File | Generated by | What it holds |
|---|---|---|
| `infra/nats/nats.conf` | [natsConfig.ts](../tools/natsConfig.ts) | One NATS account per app with its own JetStream limits, plus the `HIVE` account for system services. One user per cell, with publish and subscribe permissions derived from its manifest (`emits`, `consumes`, `calls`). Users for the system services, each allowed only its own topics. |
| `infra/postgres/init.sql` | [postgresConfig.ts](../tools/postgresConfig.ts) | One database per app, plus one role and one schema per cell. Postgres runs it **only on a fresh volume**. |
| `infra/postgres/system.sql` | postgresConfig.ts | The hive's own database `hive_system` (schemas for hive.stream and the entrance), `pg_stat_statements` and HypoPG in each app database, the `<app>-data` role for apps with collections or files, and statement time limits per role. `npm run hive -- up` runs it on every start, and running it again changes nothing. |
| `infra/pgbouncer/pgbouncer.ini` | postgresConfig.ts | Transaction pooling, one entry per app database with `max_db_connections` set to the app's share of the connection budget. |
| `infra/pgbouncer/userlist.txt` | postgresConfig.ts | PgBouncer users for the cell, data and system roles. |

After writing, the command makes running services read what changed. Otherwise a config would be silently not in force:

- **nats.conf**: if only users changed, NATS gets a `SIGHUP`, which keeps the in-memory streams. If accounts or their imports changed, NATS is restarted and the streams are created again.
- **pgbouncer.ini / userlist.txt**: PgBouncer gets a `SIGHUP`.
- **system.sql**: applied by the next `npm run hive -- up`.
- **init.sql**: runs only when the Postgres volume is created.

A service that is not running reads the new file when it starts.

All passwords in these files and in the cells' `.env.example` files follow the pattern `<role>-dev` (for example `letok-orders-dev`). They are public development defaults. A real deployment must use its own credentials. See [security.md](security.md).

## Environment variables

Defaults are the values the code uses when the variable is unset. Passwords ending in `-dev` are public development defaults. Where a variable takes a fixed set of words (`on`/`off`, `postgres`/`memory`), any other value counts as the default unless noted.

### Shared by every service that uses the bus

| Variable | Default | Meaning |
|---|---|---|
| `NATS_URL` | `127.0.0.1:4222` | NATS servers, comma-separated. Required for cells. |
| `NATS_USER` | per service: `hive-entrance`, `hive-stream`, `hive-queen`, `hive-quorum`, `hive-orchestrator`, `hive-collector`, `hive-keeper`, `hive-guard` | The service's own NATS user, generated in `nats.conf`. For a cell, set in its `.env.example` (`<app>-<cell>`). |
| `NATS_PASSWORD` | `<user>-dev` | The password of that user. |
| `HIVE_POLLEN_SECRET` | the contents of `~/.hive/pollen-secret`, created on first use (mode 0600) | The HMAC secret the entrance's doors sign request markers with and cells check them with. The entrance and every cell instance must share it. The orchestrator passes its value on to the instances it starts. The Ubuntu install script puts a generated one in `hive.env`. |
| `HIVE_CONFIG` | `<repo>/hive.config.yaml` | Path of the config file. Read by the entrance, queen, quorum and hive.stream. |

### Entrance (`apps/entrance`)

Started by `npm run entrance`, or by `npm run console`. See [serve.ts](../apps/entrance/src/serve.ts) and [main.ts](../apps/entrance/src/main.ts).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | HTTP port. |
| `HOST` | `127.0.0.1` | Listen address. |
| `HIVE_ENTRANCE_KEY` | a fresh key per start | The Ed25519 private key that signs tokens, as **PKCS#8 PEM**. Without it, tokens stop being valid after every restart, which is fine only for development. The value may be one line with literal `\n` sequences in place of line breaks, as a systemd `EnvironmentFile` needs. Literal `\n` is converted only if the value contains no real line breaks. Generate one with `openssl genpkey -algorithm ed25519`. |
| `HIVE_ENTRANCE_WORKERS` | `1` | Run the entrance in N processes on one port. The primary process deals connections round robin, restarts a worker that exits, and shares one signing key with all workers (`HIVE_ENTRANCE_KEY`, or one key generated per start of the primary). Each worker holds a share of every quota, dealt by demand each second. |
| `HIVE_ENTRANCE_WORKER` | set by the primary | Internal: the worker's slot number. Do not set it. |
| `HIVE_TRUSTED_PROXIES` | `127.0.0.0/8,::1/128` | Addresses and CIDR subnets, comma-separated, whose `X-Forwarded-For` is believed. See [Trusted proxies](#trusted-proxies). |
| `HIVE_DEV_ORIGINS` | empty | Extra allowed origins for local frontends, comma-separated, for example `http://localhost:5173`. |
| `HIVE_CONSOLE_ORIGINS` | empty | Origins of local consoles allowed to read `/v1/census`, comma-separated. The census answers only to loopback requests without `X-Forwarded-For` in any case. |
| `HIVE_CENSUS` | `postgres` | `postgres` or `memory`. Where the census (who connects, by app, platform and version), the sessions and the contract declarations live. If Postgres is unreachable at start, they stay in memory until the next start. |
| `HIVE_CENSUS_URL` | `postgres://hive-entrance:hive-entrance-dev@127.0.0.1:6432/hive_system` | Census reads and writes, through PgBouncer. |
| `HIVE_CENSUS_MIGRATE_URL` | `postgres://hive-entrance:hive-entrance-dev@127.0.0.1:5532/hive_system` | Census migrations, direct to Postgres. Also read by `npm run hive -- config` for the compatibility guard. |
| `HIVE_DATA` | `postgres` | `postgres` or `off`. Serves collections, sign-in and file metadata from each app's database. |
| `HIVE_DATA_URL` | `postgres://{role}:{role}-dev@127.0.0.1:6432/{app}` | Template for data queries, through PgBouncer. `{app}` and `{role}` are substituted. |
| `HIVE_DATA_MIGRATE_URL` | `postgres://{role}:{role}-dev@127.0.0.1:5532/{app}` | Template for table changes and `LISTEN`, direct to Postgres. |
| `HIVE_CALLS` | `nats` | `nats` or `off`. Server functions and the direct path to cells go over NATS as `NATS_USER`. |
| `HIVE_FILES` | `s3` | `s3` or `off`. |
| `HIVE_FILES_ENDPOINT` | `http://127.0.0.1:9120` | S3 endpoint (MinIO locally). |
| `HIVE_FILES_REGION` | `us-east-1` | S3 region used for signing. |
| `HIVE_FILES_BUCKET` | `hive-files` | Bucket for app files. |
| `HIVE_FILES_ACCESS_KEY`, `HIVE_FILES_SECRET_KEY` | from `infra/.env.files` | The files storage account. `npm run hive -- up` generates the file. Without the account, uploads are refused as unavailable. |
| `HIVE_SLOW_TASK_MS` | `10` | Periodic work slower than this is named in the stall log. |
| *the names in `telegramBotTokenEnv`* | none | Bot tokens, one variable per Telegram app. Without its token, an app's Telegram clients are refused. |

#### Trusted proxies

Behind a proxy, every connection comes from the proxy. The caller's address is then only in `X-Forwarded-For`, and anyone can write that header. The entrance believes it only from addresses in `HIVE_TRUSTED_PROXIES`. It reads the header right to left and skips every trusted hop. The first untrusted address is the caller, and whatever is to its left was written by the caller and is ignored ([address.ts](../packages/door/src/address.ts)). A caller that states no key in `x-hive-key` is counted, limited and blocked by this address (`ip:<address>`). The guard's perimeter list is built from these addresses too.

- Setting the variable **replaces** the loopback default. If a local proxy such as Caddy also connects from `127.0.0.1`, include `127.0.0.1,::1` in the list.
- **If a CDN fronts the hive, such as Cloudflare, add its published IP ranges** (for Cloudflare, the list at <https://www.cloudflare.com/ips/>). Otherwise every caller looks like a CDN edge address: quotas and guard blocks then hit the CDN, not the caller. Also make sure your proxy appends to the `X-Forwarded-For` chain it receives from the CDN instead of replacing it.
- An entry that is not an address or a subnet stops the entrance at start.

```sh
HIVE_TRUSTED_PROXIES=127.0.0.1,::1,203.0.113.0/24,2001:db8::/32
```

### hive.stream (`apps/stream`)

The WebSocket feed for the console. See [apps/stream/src/main.ts](../apps/stream/src/main.ts).

| Variable | Default | Meaning |
|---|---|---|
| `HIVE_PORT` | `8787` | Port. `npm run console` also reads it. |
| `HIVE_HOST` | `127.0.0.1` | Listen address. |
| `HIVE_SOURCE` | `simulation` | `simulation` (the scripted demo) or `nats` (the live hive). `--live` does the same as `nats`. |
| `HIVE_CELLS` | `812` | Number of simulated cells. |
| `HIVE_ALLOWED_ORIGINS` | empty | Allowed origins, comma-separated. **Empty allows any origin.** |
| `HIVE_CONTROL` | on only on loopback | `on` or `off`. Whether dashboards may control the scenario. When set, any value other than `on` means off. |
| `HIVE_MAX_CLIENTS` | `200` | Maximum connected clients. |
| `HIVE_MAX_PER_IP` | `20` | Maximum clients per address. |
| `HIVE_HISTORY` | `postgres` | `postgres` or `memory`. Where the "what changed" history lives (live source only). |
| `HIVE_HISTORY_URL` | `postgres://hive-stream:hive-stream-dev@127.0.0.1:6432/hive_system` | History reads and writes, through PgBouncer. |
| `HIVE_HISTORY_MIGRATE_URL` | `postgres://hive-stream:hive-stream-dev@127.0.0.1:5532/hive_system` | History migrations, direct to Postgres. |

### Orchestrator (`apps/orchestrator`)

| Variable | Default | Meaning |
|---|---|---|
| `HIVE_READY_TIMEOUT_MS` | `90000` | How long a new instance may take to answer `/health/ready` before the change is rolled back. |

The orchestrator does not pass its own `NATS_USER` and `NATS_PASSWORD` to the instances it starts, so each cell connects as its own user. Pass `--watch-cells` (as `npm run hive -- dev` does) to roll a new build through a cell when its code changes.

### Cells (`packages/cell-kit`)

Read by every cell through `readConfig` and `createCell`. Each cell keeps its values in its own `.env.example`, which the orchestrator loads, followed by an optional `.env`. See [writing-cells.md](writing-cells.md).

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | **required** | Queries, through PgBouncer (transaction mode). |
| `MIGRATION_DATABASE_URL` | `DATABASE_URL` | Migrations, direct to Postgres (they hold a session advisory lock). |
| `NATS_URL` | **required** | NATS servers. |
| `NATS_USER`, `NATS_PASSWORD` | none | The cell's generated NATS user (`<app>-<cell>`, password `<app>-<cell>-dev` locally). |
| `PORT` | the port passed to `readConfig`, else `0` | HTTP port. The orchestrator gives each instance a free port of its own. `.env.example` must still name a `PORT`, because the orchestrator refuses a cell without one. |
| `HOST` | `0.0.0.0` | Listen address. |
| `HIVE_INSTANCE` | random | Instance id. Set by the orchestrator. |
| `HIVE_SUPERVISOR_TOKEN` | empty | Token for the supervisor paths (`/_hive/supervise`, `/_hive/shutdown`). Set by the orchestrator. Without it the instance cannot be adopted after the orchestrator restarts. |
| `HIVE_ORPHAN_MS` | `600000` | How long an instance whose orchestrator is gone keeps serving, waiting to be adopted, before it drains. |
| `HIVE_DRAIN_MS` | `2000` | Time between turning unready and closing, for traffic to move away. |
| `HIVE_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `HIVE_TREMBLE_MS` | `250` | Outbox handoff wait above which the cell emits the tremble signal. |

### Quorum, queen, collector, guard, keeper

| Variable | Service | Default | Meaning |
|---|---|---|---|
| `HIVE_CANARY_WINDOW_MS` | quorum | `60000` | How long a running canary is watched before the quorum votes on what it measured. |
| `HIVE_STORAGE_EVERY_MS` | collector | `60000` | Interval of storage snapshots (table sizes, slow statements). |
| `HIVE_GUARD_ACT` | guard | acts | `0` makes the guard observe only, as `--observe` does. |
| `HIVE_PERIMETER_DIR` | guard | `<repo>/.hive/perimeter` | Where the guard writes `blocked-ips.txt` and the Caddy snippet `caddy-blocked.caddy`. |
| `HIVE_PERIMETER_RELOAD` | guard | none | A command run after the block list changes, for example `caddy reload --config /etc/caddy/Caddyfile`. |
| `HIVE_CROWDSEC_CSCLI` | guard | none | Path of `cscli`. Each new block is sent to CrowdSec as a decision. |
| `HIVE_BACKUP_EVERY_MS` | keeper | `86400000` (24 h) | Base backup interval. |
| `HIVE_FILES_EVERY_MS` | keeper | `21600000` (6 h) | Files backup interval (NATS data, `hive.config.yaml`, `infra/`). |
| `HIVE_DRILL_EVERY_MS` | keeper | `604800000` (7 d) | Restore drill interval. |
| `HIVE_BACKUP_KEEP_FULL` | keeper, `hive backup restore` | `4` | Full backups kept. |
| `HIVE_BACKUP_COPY_PORT` | keeper | `5533` | Port on 127.0.0.1 of a point-in-time copy of the hive, a separate Postgres restored from a backup for you to inspect. |
| `HIVE_RESTORE_TIMEOUT_MS` | keeper | `900000` (15 min) | Restore and recovery time limit. |
| `HIVE_DOCKER_NETWORK` | keeper | `hive_default` | Docker network of the compose project. |
| `HIVE_POSTGRES_IMAGE` | keeper | `hive/postgres:17` | Postgres image used for restores. |
| `HIVE_RESTIC_IMAGE` | keeper | `restic/restic:0.18.1` | restic image for file backups. |
| `HIVE_POSTGRES_VOLUME` | keeper | `hive_postgres` | The Postgres data volume an in-place restore replaces. |

The keeper's storage keys (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `MINIO_ROOT_USER`, `MINIO_ROOT_PASSWORD`, `WALG_LIBSODIUM_KEY`, `RESTIC_PASSWORD`) live in `infra/.env.backup`. `npm run hive -- up` generates that file the first time. Keep a copy away from the machine, because without it the backups cannot be read. Never commit `infra/.env.backup` or `infra/.env.files`. See [operations.md](operations.md).

### Command-line tools

| Variable | Tool | Default | Meaning |
|---|---|---|---|
| `NATS_ADMIN_PASSWORD` | `npm run hive` | `admin-dev` | Password of the NATS `admin` user that creates the system streams. |
| `NATS_APP_ADMIN_PASSWORD` | `npm run hive` | `admin-<app>-dev` | Password of each app account's admin user, which creates that app's streams. |
| `NATS_MONITOR_URL` | `npm run hive` | `http://127.0.0.1:8222` | NATS monitoring endpoint, used to compare live accounts with `nats.conf`. |
| `HIVE_COMPAT` | `npm run hive -- config` | on | `off` skips the compatibility guard. |
| `HIVE_ENTRANCE_PORT` | `npm run console` | `8080` | Entrance port the console starts and points at. |
| `HIVE_CENSUS`, `HIVE_DATA`, `HIVE_CALLS` | `npm run console` | `memory`/`off`/`off` for the demo, `postgres`/`postgres`/`nats` with `--live` | Passed through to the entrance it starts. |
| `VITE_HIVE_STREAM_URL`, `VITE_HIVE_ENTRANCE_URL` | console build (`apps/dashboard`) | set by `npm run console` | Where the console finds hive.stream and the entrance. |
| `HIVE_POSTGRES_PORT`, `HIVE_POSTGRES_PASSWORD` | `npm run loadtest:fill` | `5532`, `hive-dev` | Direct Postgres access for filling test data. See [load-testing.md](load-testing.md). |

## See also

- [getting-started.md](getting-started.md): run a hive locally.
- [writing-cells.md](writing-cells.md): the cell manifest and its derived rights.
- [connecting-apps.md](connecting-apps.md): app entries, keys and the SDK.
- [security.md](security.md): secrets, proxies and production credentials.
- [operations.md](operations.md): backups, restores and running a server.
