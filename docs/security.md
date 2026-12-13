# Security

This page describes how a hive protects itself and the apps it hosts: where secrets live, how apps are kept apart, what the entrance checks on every request, how the guard reacts to abuse, and what the logs leave out. It also lists what is **not** done yet, so you can decide what has to be in place before a hive faces the internet. Every claim below is backed by the code it links to. Where a protection is planned but not built, the page says so.

For the request flow, see [connecting-apps.md](connecting-apps.md). For deployment and day-to-day running, see [operations.md](operations.md). For config fields, see [configuration.md](configuration.md).

## The threat model in one paragraph

A frontend is fully known to an attacker: its code, its publishable key, its requests. The entrance therefore treats nothing the client says as a right. The publishable key only names the app, and every right comes as a short-lived token the hive signs. Inside the hive, each app gets its own database, its own NATS account and its own budgets, so one app cannot read another's data or starve it. Everything except the entrance listens on `127.0.0.1` only.

## Secrets

**A frontend holds no secrets.** Publishable keys (`pk_…`) are public by design and live in the open in `hive.config.yaml` ([`AppConfig`](../packages/contracts/src/config.ts)). A Telegram bot token never goes into that file: the config names only the environment variable that holds it (`telegramBotTokenEnv`).

| Secret | Where it lives | Created by |
|---|---|---|
| Entrance signing key (Ed25519, PKCS#8 PEM) | `HIVE_ENTRANCE_KEY` in the entrance's environment; on a server, `/etc/hive/entrance.env` | you, or `scripts/install-server.sh` |
| Pollen secret (HMAC key for the door's marker) | `HIVE_POLLEN_SECRET`, or `~/.hive/pollen-secret` (created on first use, mode `0600`); on a server, `/etc/hive/hive.env` | [`pollenSecret()`](../packages/cell-kit/src/pollen.ts), or the install script |
| Backup keys (storage account, WAL-G libsodium key, restic password) | `infra/.env.backup` (mode `0600`) | `npm run hive -- up` ([`backupKeys.ts`](../tools/backupKeys.ts)) |
| File storage account (a MinIO user limited to the `hive-files` bucket) | `infra/.env.files` (mode `0600`) | `npm run hive -- up` |
| Telegram bot tokens | the environment variables named by `telegramBotTokenEnv` | you |
| Instance supervisor tokens | `.hive/instances` (the orchestrator's registry, mode `0600`) | the orchestrator |

None of these are committed. `.gitignore` excludes `.env`, `.env.*` and the whole `.hive/` directory. The install script copies the code with `rsync` but skips `.hive/`, `infra/.env.backup` and `infra/.env.files`.

On a server, [`scripts/install-server.sh`](../scripts/install-server.sh) creates `/etc/hive` owned by `root:hive` with mode `0750`, and its env files with mode `0640`. The pollen secret goes to `hive.env`, which every service reads. The entrance's signing key goes to `entrance.env`, which only the entrance reads. The orchestrator passes its environment on to the cells, which is why the signing key is kept out of `hive.env`.

Keep a copy of `infra/.env.backup` away from the machine. Without `WALG_LIBSODIUM_KEY` and `RESTIC_PASSWORD`, the backups cannot be read.

Without `HIVE_ENTRANCE_KEY`, the entrance signs with a fresh key at every start and logs a warning. Every token then dies with the process. That is acceptable for development, but set a key for anything else.

## Isolation between apps

| Layer | How apps are kept apart | Source |
|---|---|---|
| Postgres | One database per app, one schema and one role per cell. `CONNECT` on an app's database is revoked from `PUBLIC` and granted to that app's roles only. A cell's `search_path` points at its own schema. Collections served through the entrance live in the app's `data` schema, under the role `<app>-data`, which only the entrance uses | [ADR-0004](adr/0004-postgres-isolation.md), [`postgresConfig.ts`](../tools/postgresConfig.ts) |
| The hive's own database | `hive_system` has one schema and one role per stateful system service (`entrance` for the entrance, `analytics` for hive.stream) | [`postgresConfig.ts`](../tools/postgresConfig.ts) |
| Connection budget | PgBouncer caps each app's server connections (`max_db_connections`): `quotas.dbConnections` if set, otherwise a share of the pool by `rpsApp`, between 3 and 20. `hive config` and `hive app create` refuse a config whose budgets exceed the pool | [`connectionBudget`](../tools/postgresConfig.ts) |
| NATS | One account per app (`APP_<ID>`): another app's cells cannot see its subjects at all. Only declared subjects cross into the hive's `HIVE` account. Each app account has its own JetStream limits, so one app's burst fills its own account. Each cell connects as its own user, with publish and subscribe rights generated from its manifest | [`natsConfig.ts`](../tools/natsConfig.ts) |
| System users on the bus | The entrance's NATS user may publish only `hive.call.>` and `hive.sys.entrance.>`. A cell answers only the server functions it declares. The queen may only propose plans, never apply them | [`natsConfig.ts`](../tools/natsConfig.ts) |
| Files | The entrance uses a MinIO user whose policy allows only the `hive-files` bucket. It never holds the root key and cannot reach the backups. Objects are keyed `<app>/<bucket>/<id>` | [`backupKeys.ts`](../tools/backupKeys.ts) |
| Tokens | A token's `aud` is its app. The entrance refuses a token on another app's routes (`forbidden`) and a token whose app is gone (`unauthorized`) | [`api.ts`](../apps/entrance/src/api.ts) |

Generated files (`infra/nats/nats.conf`, `infra/postgres/init.sql`, `system.sql`, PgBouncer's files) come from the manifests and the config (`npm run hive -- infra-config`). They are never written by hand, so a cell's rights are exactly what its manifest declares.

## Entrance protections

The entrance ([`entrance.ts`](../apps/entrance/src/entrance.ts), [`api.ts`](../apps/entrance/src/api.ts)) is the only service meant to receive outside traffic.

| Protection | Behavior |
|---|---|
| Nonce replay | Each hello carries a fresh nonce. A nonce seen for the same app in the last 10 minutes gets `409 replay` |
| Handshake rate per address | 20 hellos a minute per client address (a token bucket with a burst of 20), then `429` with `Retry-After` |
| Uniform `unknown_app` | A wrong app id and a wrong key get the same `401 unknown_app`, so the handshake does not reveal which apps exist |
| Origin checks | A request's `Origin` must be one of the app's `origins` (always `https://`) or `HIVE_DEV_ORIGINS`. A `web` hello without `Origin` is refused. CORS preflights are answered only for known origins. This stops other websites from using your key in a browser. It does not stop scripts, which can send any `Origin` |
| Telegram attestation | `initData` is checked with HMAC-SHA256 under a key derived from the bot token, compared in constant time, and refused when older than 24 hours ([`telegram.ts`](../apps/entrance/src/telegram.ts)) |
| Short tokens | Ed25519 JWTs: 5 minutes for the anonymous token; `security.tokens.accessTtl` (15 minutes by default) for a person's token. Refresh tokens are stored only as hashes and rotated when `rotateRefresh` is on |
| Passwords | scrypt (N = 2^15, r = 8, p = 1) with a salt per person. A wrong email and a wrong password get one answer ([`auth.ts`](../apps/entrance/src/auth.ts)) |
| Rate per session and per app | `quotas.rpsUser` per session, `quotas.rpsApp` per app, both `429 rate_limited` |
| Body limits | Hello: 8 KB, after which the rest is drained and the connection closed. API JSON: 64 KB. Uploads: the bucket's `maxMb`, and exactly `Content-Length` bytes. Headers must arrive within 10 seconds, and the whole request within 120 seconds |
| File content checks | The type is checked against the bucket's list and against the first bytes before anything reaches storage. Downloads carry `nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`, and only images, video, audio and PDF are shown inline |
| Challenge at threat level ≥ 1 | Implemented: from threat level 1, a hello must carry a `challenge` answer that a verifier accepts, and no challenge is asked without a verifier, since nobody could pass it. **Not wired in the standard entrance yet**: [`serve.ts`](../apps/entrance/src/serve.ts) passes neither a threat level nor a verifier, so no challenge is ever asked and `Welcome.threatLevel` is `0` |
| Census on loopback only | `/v1/census` answers only to `127.0.0.1` / `::1` with no `X-Forwarded-For` header. Browsers may read it only from `HIVE_CONSOLE_ORIGINS` |
| Guard blocks | An address the guard blocked is dropped when its connection opens, before a byte of the request is read. Behind a trusted proxy, it is refused per request with `403 blocked` instead |

Things to know:

- `GET /health` is public. It names the cells the entrance serves directly (`<app>.<cell>`) and their instance counts.
- `/v1/cells/<app>/…` answers `404` for an unknown app and `503` for a known app whose cell has no routing yet. Unlike the handshake, this path does reveal which app ids exist.
- With `HIVE_ENTRANCE_WORKERS=N`, the nonce memory, the per-address handshake limit and the per-session buckets are kept per process. A replayed nonce or a burst that lands on another process is not seen by the first.
- The SDK keeps a signed-in person's session, including the refresh token, in `localStorage` by default. Any script running on your page can read it, so treat XSS in your frontend as account theft. Pass a different `storage` to `createHive` if that matters for your app.
- `hive.files.signedUrl()` puts the current token in the URL's query string. It lasts as long as that token, but it can end up in browser history or proxy logs.

## The guard

The guard ([`apps/guard`](../apps/guard)) watches traffic from the side, not in the request path ([ADR-0010](adr/0010-pollen.md)). Every door (the entrance's direct path to cells, `/v1/cells/…`) sends a summary every 5 seconds of what passed, by route and caller key. The guard learns each route's usual traffic and raises anomalies, which are kept a year on `hive.sys.guard.anomaly` for the audit.

| Anomaly | Detected when | Action |
|---|---|---|
| `enumeration` | One key gets at least 20 `404`s on a route with an id, and they are at least half its requests | Blocks the key for 15 minutes. For an address key (`ip:…`), blocks only past 100 `404`s that make up at least 90% of its requests, and then only for 2 minutes |
| `flood` | Among at least 5 keys on a route, one sends at least 20 requests a second, 10 times the median key, and 30% of the route | Limits the key to 3 times the median key's rate (at least 5 a second) for 15 minutes. An address key is reported, never limited |
| `error-spike` | A route answers 5xx far more than usual | Reported only: it is the cell's failure, not a caller's |
| `slowdown` | A route's p95 is at least twice its usual | Reported only, for the queen |
| `heavy-read` | One key reads 10 times more rows per request than the route usually returns | Reported only |

Addresses get softer treatment because an address is not a person: behind a mobile carrier's CGNAT or an office NAT, one address can be thousands of people. The guard's main weapon is the key a frontend states in `x-hive-key`. Rules are light by definition (a limit, or a block of at most 15 minutes) and end on their own. Anything heavier is a person's decision. Run the guard with `--observe` (or `HIVE_GUARD_ACT=0`) to report without setting rules.

**Rules.** Each app's rules go to the doors on `hive.sys.rules.<app>` on every change and every 5 seconds ([`rules.ts`](../packages/door/src/rules.ts)). A blocked key gets `403` (`error: "blocked"`), and a limited key gets `429` beyond its rate. A rule past its `until` is ignored even if no new table arrives, so a guard that went quiet does not keep anyone punished. The guard reads its last tables back after a restart.

**Blocks of an address (`ip:` keys)** apply to the whole entrance, not just the direct path. They also go to the perimeter ([`perimeter.ts`](../apps/guard/src/perimeter.ts)) in `HIVE_PERIMETER_DIR` (`.hive/perimeter` by default):

- `blocked-ips.txt`: one address a line, with when its block ends;
- `caddy-blocked.caddy`: a snippet to `import` inside a Caddy site block, so Caddy answers those addresses `403` itself;
- `HIVE_PERIMETER_RELOAD`: a command run after the list changes (for example, `caddy reload --config /etc/caddy/Caddyfile`);
- `HIVE_CROWDSEC_CSCLI`: the path to `cscli`; each new block becomes a CrowdSec decision for the rule's duration.

Loopback addresses are never blocked: behind a local proxy, every request comes from loopback.

**Limits of the guard.**

- `x-hive-key` is declared by the client and not authenticated. A hostile client can rotate keys to stay under the flood threshold, and the app's `rpsApp` quota is then the backstop.
- The guard sees only traffic that passes through a door. The API routes (`/v1/data`, `/v1/auth`, `/v1/call`, `/v1/files`) send no summaries. They are protected by the token, the rate limits and the quotas above, and by `ip:` blocks.

The older threat-level guard in hive.stream is a separate mechanism, described under [The stream server](#the-stream-server).

## The door and the pollen marker

A door ([`packages/door`](../packages/door), [`door.ts`](../packages/door/src/door.ts)) stands in front of each cell. On the direct path, the entrance runs one per cell. In order, a request meets:

1. **The pollen marker.** Any `x-hive-pollen` header the client sent is deleted. The door then writes its own, signed with the hive's pollen secret: `<base64url JSON>.<base64url HMAC-SHA256, 128 bits>` over app, cell, route, caller key, trace id and time ([`pollen.ts`](../packages/cell-kit/src/pollen.ts)). A `traceparent` is added, keeping the client's trace id if it sent a valid one. Cells and the guard trust these fields only with a valid signature, checked in constant time. A request with no valid marker is counted as `unsigned`, so nobody outside can forge "trusted pollen".
2. **The guard's rules** for the caller's key: `403` or `429`.
3. **The app's quota** (`rpsApp`): `429`.
4. **The cache**, if a plan or the pressure ladder turned it on for the route.
5. **The fuse** ([`admission.ts`](../packages/door/src/admission.ts)): beyond what keeps the cell's SLO, `503` at once with `x-hive-shed: overload`.

The supervisor's paths on an instance (`/_hive/…`) are never passed through a door. The instance itself also answers them only to the token it was started with (`HIVE_SUPERVISOR_TOKEN`).

Cells do not verify the entrance's JWTs today. The direct path is the cell's own public HTTP, and the token-checked data, auth, call and file routes stay at the entrance.

## Client address behind proxies

Behind a proxy (Caddy, a load balancer, a CDN), every connection comes from the proxy, and the caller's address is only in `X-Forwarded-For`. Anyone can write that header, so the hive believes it only from proxies you trust ([`address.ts`](../packages/door/src/address.ts)):

- `HIVE_TRUSTED_PROXIES` takes addresses and subnets, comma-separated (for example, `127.0.0.1,10.0.0.0/8`). The default is loopback only (`127.0.0.0/8,::1/128`), for a proxy on the same machine.
- If the connection's peer is not trusted, the peer's address is the caller, and the header is ignored.
- If the peer is trusted, the header is read **right to left**. Each trusted proxy appends the address it saw, so the first address from the right that is not a trusted proxy is the caller. Anything to its left was written by the caller and is not believed. A malformed entry stops the walk at the last address that could be vouched for.
- `::ffff:10.0.0.1` and `10.0.0.1` are the same address.

The same rule applies everywhere an address matters: the per-address handshake limit, public file reads, the guard's `ip:` keys and blocks.

If your traffic goes through a CDN such as Cloudflare before your proxy, add the CDN's published IP ranges to `HIVE_TRUSTED_PROXIES`. Otherwise every caller looks like a CDN edge server, and one abusive client can get a whole edge blocked. Each proxy in the chain must also append to `X-Forwarded-For` rather than replace it. Check your proxy's own trusted-proxy setting for this.

## Logs

**Scrubbing.** Cells log through `createLog` in [`packages/cell-kit/src/log.ts`](../packages/cell-kit/src/log.ts): one JSON object per line, with the cell name and the trace id. Before a line is written:

- any field whose name looks like a secret or a contact is replaced with `[скрыто]` ("hidden"), at any depth: `password`, `passwd`, `passphrase`, `secret`, `token`, `authorization`, `cookie`, `api_key`, `private_key`, `init_data`, `credential`, `email`, `phone`;
- in every string, including the message and an error's message and stack, these are masked: a password in a URL (`scheme://user:***@host`), `Bearer` tokens, JWTs (`[jwt]`) and email addresses (`[email]`);
- identifiers such as order ids and trace ids are kept: an incident needs them, and they name no one by themselves.

Objects deeper than 5 levels are cut. Scrubbing is a safety net, not a licence: still avoid logging request bodies. The hive's own services (entrance, guard, orchestrator and so on) write plain text lines without this scrubber. They log no tokens or passwords themselves.

**Instance log files.** Each cell instance writes to its own file, `.hive/logs/<cell>-<instance>.log` ([`logs.ts`](../apps/orchestrator/src/logs.ts)). The directory is created with mode `0700` and each file with mode `0600`, so only the hive's user can read them. Files of instances that are gone are removed after **3 days**. On a server, all services also write to `/var/log/hive/hive.log`, which is rotated daily and kept for 7 days.

## The stream server

hive.stream ([`apps/stream`](../apps/stream)) feeds the console over a WebSocket on port 8787 ([`hiveServer.ts`](../apps/stream/src/hiveServer.ts)). It is meant for local consoles, not the public.

| Protection | Default |
|---|---|
| Interface | `127.0.0.1` (`HIVE_HOST`) |
| Origins | `HIVE_ALLOWED_ORIGINS`; **empty means any origin** |
| Frame size | 4 KB (`maxPayload`); a larger frame ends that connection only |
| Connections | 200 at once (`HIVE_MAX_CLIENTS`), halved at threat level 2 and above; 20 per address (`HIVE_MAX_PER_IP`) |
| Slowloris | Headers and request must arrive within 10 seconds, checked every second |
| Message rate | 5 messages a second per connection, burst 10; beyond that the connection is closed (`1008`) |
| Slow readers | A dashboard more than 4 MB behind is dropped, and reconnects from a fresh snapshot |
| Control | Jumping the demo scenario, deciding plans and requesting backups are allowed only when the server listens on loopback (or `HIVE_CONTROL=on`), and never at threat level 2 or above |

The stream's guard ([`apps/stream/src/guard.ts`](../apps/stream/src/guard.ts)) scores the last 10 seconds of suspicious events: foreign origin, oversized frame, flood, over capacity, junk messages. It raises the threat level at once (scores of 15, 80 and 400 for levels 1, 2 and 3) and lowers it one step only after 15 calm seconds.

The console has no sign-in yet. Anyone who can open a WebSocket to hive.stream with control enabled can approve plans and request backups. Keep it on loopback.

## Before exposing a hive to the internet

This list is deliberately blunt. Today the hive is safe on a laptop or behind a firewall. An open server needs the steps below.

- [ ] **Replace every development password.** The repository's passwords are fixed and public: the cells' and services' Postgres and NATS users (`hive-*-dev`, `<app>-<cell>-dev`, `<app>-data-dev`, and in general anything ending in `-dev`), the NATS admin user (`admin` / `admin-dev`) and the Postgres superuser (`hive` / `hive-dev`). They appear in `infra/docker-compose.yml`, the generated `infra/nats/nats.conf`, `infra/pgbouncer/userlist.txt`, `infra/postgres/*.sql` and the services' defaults. The install script does **not** change them. Override them through each service's `*_URL` / `NATS_USER` / `NATS_PASSWORD` variables, and change them in the infrastructure.
- [ ] **Set `HIVE_ENTRANCE_KEY`** to a persistent Ed25519 key (the install script does this), and keep `HIVE_POLLEN_SECRET` private.
- [ ] **Keep every service on `127.0.0.1`.** That is the default for the entrance (`HOST`), hive.stream (`HIVE_HOST`), and the Docker ports of Postgres (5532), PgBouncer (6432), NATS (4222, 8222) and MinIO (9120, 9121). Do not change it. Expose only the entrance, through a proxy.
- [ ] **Bind cell instances to loopback, or firewall them.** The cell frame listens on `HOST`, which defaults to `0.0.0.0`, and the orchestrator does not set it. Set `HOST=127.0.0.1` in the orchestrator's environment (it passes its environment on to the cells), or block the cells' ports in the firewall. Otherwise a cell can be reached directly, bypassing the entrance.
- [ ] **Put a TLS proxy in front of the entrance on ports 80 and 443.** The hive does not provide one yet. `npm run hive -- install --domain` checks that the ports are free and the DNS resolves, but configures no proxy. `security.tls` in `hive.config.yaml` is declared, not enforced.
- [ ] **Set `HIVE_TRUSTED_PROXIES`** to your proxy and any CDN ranges in front of it, so limits and blocks apply to real clients.
- [ ] **Leave `HIVE_DEV_ORIGINS` unset**, and keep only `https://` origins in the config.
- [ ] **Keep hive.stream and the console private**: on loopback, reached over SSH or a VPN, with `HIVE_ALLOWED_ORIGINS` set. The console has no sign-in yet.
- [ ] **Know what is not built yet:**
  - mobile attestation (Play Integrity, App Attest): `react-native` and `unity` clients are accepted without proof of where they run;
  - captcha challenges: the mechanism exists but is not wired in the standard entrance;
  - JWT verification inside cells;
  - the remaining `security` settings in `hive.config.yaml` (`cells.mtls`, `egress`, `images.requireSignature`, `admin.requireVpn`, `admin.requirePasskey`, `audit`): declared in the schema, enforced by no service. Only `security.tokens` is used.
- [ ] **Back up `infra/.env.backup`** somewhere other than the server.
- [ ] **Review exposed details**: `GET /health` lists the cells, and `/v1/cells/` reveals which app ids exist.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Instead, open a **private security advisory** on this repository's GitHub page (**Security** tab, then **Report a vulnerability**). Include what you found, how to reproduce it, and which commit or version you tested. You will get an answer in the advisory thread, and the fix will be coordinated there before anything is made public.
