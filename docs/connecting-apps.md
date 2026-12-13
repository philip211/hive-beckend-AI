# Connecting apps

A frontend (a website, a Telegram mini app, a mobile or Unity client, a server script) reaches the hive through a single HTTP service, the **entrance** ([`apps/entrance`](../apps/entrance)). Every session starts with a handshake: the client sends `Hello` and gets back `Welcome`, which holds a short-lived token and the capability versions it may use. After that the client reads and writes data, signs people in, uploads files and calls server functions, each request carrying that token. This page covers the handshake, the client SDK [`@hive/client`](../packages/client), how to register an app, how `hive scan` proposes a backend from your frontend code, and the quotas and error codes your frontend has to handle.

For the ideas behind cells, apps and capabilities, see [concepts.md](concepts.md). For how the parts fit together, see [architecture.md](architecture.md). The security model is in [security.md](security.md).

## The entrance

The entrance is the hive's only door from outside. Cells have no public ports of their own. Their HTTP is served through the entrance, and each app's request quota is counted there, once ([ADR-0010](adr/0010-pollen.md)).

| Setting | Default | Source |
|---|---|---|
| Port | `8080` (`PORT`) | [`serve.ts`](../apps/entrance/src/serve.ts) |
| Interface | `127.0.0.1` (`HOST`) | [`serve.ts`](../apps/entrance/src/serve.ts) |
| Config | `hive.config.yaml` at the repository root (`HIVE_CONFIG`), re-read when it changes | [`serve.ts`](../apps/entrance/src/serve.ts) |
| Processes | 1 (`HIVE_ENTRANCE_WORKERS=N` runs N processes on one port) | [`main.ts`](../apps/entrance/src/main.ts) |

Start it locally with `npm run entrance`. For collections, sign-in and files it also needs Postgres, PgBouncer, NATS and MinIO running (`npm run hive -- up`, see [getting-started.md](getting-started.md)). If one of them is missing, the entrance still starts, and the requests that need it fail with `unavailable`.

When you edit `hive.config.yaml`, the entrance picks up the change within about a second, with no restart. If the edited file is invalid, the entrance logs the problems and keeps the last valid config.

### Routes

| Method and path | What it does | Token |
|---|---|---|
| `POST /v1/hello` | The handshake: `Hello` in, `Welcome` out | none |
| `GET /.well-known/jwks.json` | The public Ed25519 key(s) that verify the entrance's tokens (JWKS) | none |
| `POST /v1/data/query`, `/insert`, `/update`, `/delete` | Collections declared under `apps.<app>.data` | Bearer |
| `POST /v1/data/live` | A live query, streamed as server-sent events | Bearer |
| `POST /v1/auth/sign-up`, `/sign-in`, `/refresh`, `/sign-out` | Email and password accounts stored in the app's own database | Bearer |
| `POST /v1/call/<cell>.<function>` | A server function: a request over NATS to the cell that declares it | Bearer |
| `POST /v1/files/<app>/<bucket>` | Upload a file into a bucket | Bearer |
| `GET`, `DELETE /v1/files/<app>/<bucket>/<id>` | Download or delete a file | Bearer, `?token=`, or none for a public bucket |
| `ANY /v1/cells/<app>/<cell>/<path>` | The cell's own HTTP, passed to one of its instances as `/<path>` | none (see below) |
| `GET /v1/census` | Who has connected, by app, platform, SDK version and app version | loopback only |
| `GET /health` | The entrance's own health | none |

Browsers get CORS preflight answers (`OPTIONS`) only for origins that belong to an app in the config, or that are listed in `HIVE_DEV_ORIGINS`.

**The direct path to cells.** `/v1/cells/letok/orders/orders/3f0c…` reaches an instance of the `letok` app's `orders` cell as `GET /orders/3f0c…`. The orchestrator publishes where each cell's instances are, and the entrance keeps serving the last known instances if the orchestrator goes quiet. This path is the cell's own public HTTP: it does not check the handshake token. Callers are identified by the key they state in the `x-hive-key` header, or else by their address. It is subject to the app's `rpsApp` quota and the guard's rules ([security.md](security.md#the-guard)). To write the cell behind it, see [writing-cells.md](writing-cells.md).

**The census.** `GET /v1/census` answers only to requests from the same machine (`127.0.0.1` or `::1`) that carry no `X-Forwarded-For` header. A browser may read it across origins only if its origin is listed in `HIVE_CONSOLE_ORIGINS`. The console ([console.md](console.md)) uses it.

## The handshake

### Hello

`POST /v1/hello` with a JSON body. The schema is `Hello` in [`packages/contracts/src/entrance.ts`](../packages/contracts/src/entrance.ts). Unknown fields are rejected.

```json
{
  "appId": "letok",
  "publishableKey": "pk_dev_letok_4f9a1c7e2b",
  "client": {
    "platform": "web",
    "sdkVersion": "0.3.0",
    "appVersion": "1.4.2",
    "contractHash": "<64 hex chars, optional>"
  },
  "wants": [
    { "capability": "data", "range": "^1" },
    { "capability": "auth", "range": "^1" }
  ],
  "resumeFrom": "<sessionId of an earlier Welcome, optional>",
  "attestation": "<Telegram initData, optional>",
  "nonce": "9b1e4c0f2a7d4e8b8c3f5a6d7e8f9a0b"
}
```

| Field | Rules |
|---|---|
| `appId` | `^[a-z][a-z0-9_-]*$`, up to 64 characters; the key under `apps:` in `hive.config.yaml` |
| `publishableKey` | `^pk_[A-Za-z0-9_]{16,64}$`; must be one of the app's `publishableKeys` |
| `client.platform` | `web`, `telegram`, `react-native`, `unity` or `server`; must be in the app's `platforms` |
| `client.sdkVersion` | semver; below the entrance's minimum (`0.1.0`) gets `426 upgrade_required` |
| `client.appVersion` | your frontend's own version, 1 to 64 characters; it is counted in the census and the compatibility guard |
| `client.contractHash` | the hash of the app contract the frontend was built against (from `npm run hive -- codegen`) |
| `wants` | 1 to 5 entries of capability (`data`, `stream`, `ai`, `files`, `auth`) and a range (`1`, `^1`, `~1.2`, `1.2.3`) |
| `attestation` | Telegram `initData` for `platform: "telegram"`; up to 4096 characters |
| `challenge` | the answer to a challenge (see below); up to 4096 characters |
| `resumeFrom` | a `sessionId` from an earlier `Welcome` |
| `nonce` | 16 to 128 characters, fresh for every hello |

The whole body may be at most 8 KB. Anything larger is refused with `bad_request`, and the connection is closed.

### What the entrance checks, in order

1. **Rate per address.** At most 20 hellos a minute from one client address, with a burst of the same size. Beyond that you get `429 rate_limited` with `retryAfter` (and a `Retry-After` header).
2. **Schema.** A body that is not JSON or breaks the schema gets `400 bad_request`.
3. **App and key.** A wrong `appId` and a wrong key get the same answer, `401 unknown_app`, so the entrance does not reveal which apps exist.
4. **Platform.** A platform the app does not list gets `403 origin_denied`.
5. **Origin.** If the request has an `Origin` header, it must be one of the app's `origins` or one of `HIVE_DEV_ORIGINS`. A `web` client with no `Origin` header is refused. Other platforms may omit it.
6. **Telegram.** For `platform: "telegram"`, `attestation` must be valid Telegram `initData`, signed with the bot token held in the environment variable that the app's `telegramBotTokenEnv` names, and at most 24 hours old ([`telegram.ts`](../apps/entrance/src/telegram.ts)). Without that variable, every Telegram client of the app is refused.
7. **Replay.** A nonce seen for this app in the last 10 minutes gets `409 replay`.
8. **SDK version.** An `sdkVersion` older than `0.1.0` gets `426 upgrade_required` with `minSdk`.
9. **Challenge.** If the entrance was given a threat level of 1 or higher and a way to verify answers, it asks for a challenge (`403 challenge`) until the hello carries a valid `challenge` answer. The standard entrance ([`serve.ts`](../apps/entrance/src/serve.ts)) wires neither yet, so it never asks, and `Welcome.threatLevel` is always `0`.
10. **Capabilities.** Each `wants` entry gets the newest version that the client asks for, that the app enables (`capabilities` in the config) and that the hive still serves ([`catalog.ts`](../apps/entrance/src/catalog.ts)). A version stays served for at least six months after its successor is released.
    - No common version, and the client asks only for versions the hive has retired: `426 upgrade_required` naming the `capability`.
    - The app does not enable the capability: listed in `denied` with reason `not_enabled`.
    - The client asks for a version that does not exist yet: listed in `denied` with reason `version`. An update would not help it.

### Welcome

```json
{
  "sessionId": "0b6f7c1e-3d2a-4f5b-9c8d-7e6f5a4b3c2d",
  "resumed": true,
  "anonToken": "eyJhbGciOiJFZERTQSIs…",
  "granted": [
    { "capability": "data", "version": "1.0.0", "limits": { "rps": 10, "payloadKb": 64 } },
    { "capability": "auth", "version": "1.0.0", "limits": { "rps": 10, "payloadKb": 64 } }
  ],
  "denied": [],
  "contract": { "hash": "<64 hex>", "compatible": true, "minSdk": "0.1.0" },
  "threatLevel": 0
}
```

- **`anonToken`** is a JWT signed with Ed25519 (`alg: EdDSA`), valid for **5 minutes**. Its claims are `iss` (`hive:<hive name>`), `aud` (the app id), `sub` (the session id), `scope` (`anon` plus each granted `capability@version`), `iat`, `exp` and `jti`. It allows public operations and sign-in only. Once a person signs in, they get their own access token, which adds `uid` and the scope `user` ([`api.ts`](../apps/entrance/src/api.ts)). The entrance verifies tokens against its own public keys, which it also serves at `/.well-known/jwks.json`.
- **The signing key** comes from `HIVE_ENTRANCE_KEY` (an Ed25519 private key, PKCS#8 PEM). Without it, the entrance generates a fresh key at every start: tokens then die with the process, and it logs a warning. Generate a key with `openssl genpkey -algorithm ed25519`. With several entrance processes, they all share one key.
- **`limits.rps`** is the app's `quotas.rpsUser`. **`limits.payloadKb`** is the largest JSON body after the handshake (64 KB).
- **`threatLevel`** lets a frontend show a captcha ahead of time. The standard entrance always reports `0` today (see step 9).

### Sessions and `resumeFrom`

Every launch of a frontend is a session. Later hellos from the same tab continue it when they send `resumeFrom`: the token renewal every 5 minutes, or a page reload. The entrance continues a session if it knows it, it belongs to the same app and platform, and its last hello was at most 24 hours ago. `Welcome` then repeats the same `sessionId` with `resumed: true`. Otherwise a new session starts. `resumeFrom` grants nothing a fresh hello would not.

Sessions are kept in Postgres (`hive_system`, schema `entrance`) for 30 days, next to the census ([`sessions.ts`](../apps/entrance/src/sessions.ts)). If Postgres is unreachable, sessions and the census are kept in memory until the next start, and the handshake does not wait for the database.

### The compatibility guard

The entrance stores every version of each app's contract by its hash: the capability versions, collections and buckets ([`compat.ts`](../packages/contracts/src/compat.ts)). A frontend built with `contractHash` gets `contract.compatible: true` as long as nothing it uses has changed. Additions break nobody: a new collection, an optional field, an index, a bucket, a minor capability version. These changes break existing clients:

- a removed field, collection, bucket or capability;
- a changed field type, or a removed enum value;
- a field that became required, or a new required field, in a collection frontends write to;
- a collection that is no longer live;
- a different major capability version.

Stricter rules, shorter text limits, new uniqueness and smaller buckets are reported as warnings: such a client may be refused now. `npm run hive -- config` compares the declaration in the file with the frontend versions seen over the last week and names those a change would break. Every 10 seconds the entrance publishes each app's clients (hellos, refusals by reason, live sessions, up to 20 frontend versions with their status) on `hive.sys.entrance.clients.<app>`, which the console shows. A frontend built without `contractHash` always gets `compatible: true` in `Welcome`, and the clients report lists it as `unknown`.

## The client SDK: `@hive/client`

The SDK runs the handshake, keeps tokens fresh, and handles each refusal the way the contract says ([`hive.ts`](../packages/client/src/hive.ts), [`handshake.ts`](../packages/client/src/handshake.ts)). It works in browsers and in Node, and holds no secrets. Its version (`SDK_VERSION`) is `0.3.0`.

> `@hive/client` is a private workspace package and is not published to npm yet. It ships as TypeScript sources (`exports: ./src/index.ts`): use it from inside this monorepo, or with a bundler that compiles TypeScript.

### Creating a client

```ts
import { createHive } from '@hive/client'

export const hive = createHive({
  url: 'http://127.0.0.1:8080',          // the entrance
  appId: 'letok',
  publishableKey: 'pk_dev_letok_4f9a1c7e2b',
  platform: 'web',                       // default: web
  appVersion: '1.4.2',                   // default: 0.0.0
  wants: ['data@^1', 'auth@^1', 'files@^1'], // default: data@^1 and auth@^1
})
```

`createHive` returns at once. The handshake happens on the first request, or when you call `await hive.ready()`, which resolves to the `Welcome`. `connectHive(options)` does both and resolves once the hive has answered.

| Option | Meaning |
|---|---|
| `url`, `appId`, `publishableKey` | Required |
| `platform` | `web` by default. From Node, use `server` (and list it in the app's `platforms`): Node's `fetch` sends no `Origin`, so a `web` hello from Node is refused |
| `appVersion` | Your frontend's version |
| `wants` | Capabilities as `capability@range`. Ask for `files@^1` if you upload or download files: file routes require the `files` grant |
| `contractHash` | From `npm run hive -- codegen` |
| `attestation` | A function that returns Telegram `initData`; called again at every handshake |
| `challenge` | A function that returns a captcha answer after a `challenge` refusal |
| `sessionStore` | Where the session id is kept between page loads: the tab's `sessionStorage` by default, `null` for memory only |
| `storage` | Where the signed-in session is kept: `localStorage` in a browser, memory elsewhere |
| `maxAttempts` | Attempts on network failures and rate limits (default 6) |
| `fetch`, `sleep`, `random` | Injection points for tests |

`npm run hive -- codegen <app> [--out <file>]` writes a typed client for one app: row types for its collections, the bucket names as a type, the contract hash, and a ready `createHive` call ([`codegen.ts`](../packages/data/src/codegen.ts)). A misspelled collection or bucket then fails at compile time.

### Data

Collections are declared under `apps.<app>.data.collections` in `hive.config.yaml` (fields, owner, `read`/`write` rules, `live`, indexes; see [configuration.md](configuration.md)). The entrance creates them as tables in the app's own database and enforces the rules on every request.

```ts
type Review = { sku: string; authorId: string; stars: number; text?: string; createdAt: string }
const hive = createHive<{ reviews: Review }, 'review-photos'>({ /* options as above */ })

// read
const latest = await hive.data('reviews').where({ sku: 'honey' }).orderBy('createdAt', 'desc').limit(20).get()
const one = await hive.data('reviews').where({ stars: { gte: 4 } }).first()

// write (insert needs a signed-in person when write is "owner")
const row = await hive.data('reviews').insert({ sku: 'honey', stars: 5, text: 'Lovely' })
await hive.data('reviews').where({ id: row.id }).update({ stars: 4 })
const removed = await hive.data('reviews').where({ id: row.id }).delete()

// live: the rows now and after every change, until you call stop()
const stop = hive.data('reviews')
  .where({ sku: 'honey' })
  .orderBy('createdAt', 'desc')
  .live((rows) => render(rows), (error) => console.error(error.code, error.message))
```

- A condition is a value (equality) or one operator: `eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in` (up to 100 values). Up to 8 fields per `where`, up to 3 `orderBy` fields. `limit` goes up to 500; the default is 100.
- `insert` takes one row or up to 100. The hive fills `id`, the owner field and `auto: now` timestamps. Setting the owner to someone else is `forbidden`.
- `update` and `delete` always apply to the rows the `where` names; a request without `where` is refused.
- `live` needs `live: true` on the collection. A session may hold up to 20 live queries. A live query reconnects by itself after a network failure, when its token expires, and when the person signs in or out. Errors that a retry cannot fix stop it and go to the error callback.

### Auth

```ts
const user = await hive.auth.signUp({ email, password })   // password: 8 to 200 characters
await hive.auth.signIn({ email, password })
hive.auth.user                                             // { id, email } or null
const unsubscribe = hive.auth.onChange((user) => updateHeader(user))
await hive.auth.signOut()
```

People live in the app's own database (`data.hive_users`). Passwords are hashed with scrypt. A wrong email and a wrong password get the same answer. The access token lasts `security.tokens.accessTtl` (15 minutes in the default config). The refresh token lasts `refreshTtl` (30 days), is stored only as a hash, and is replaced at every refresh when `rotateRefresh` is on. The SDK refreshes the access token 30 seconds before it expires. If the hive no longer knows the refresh token, the person is signed out and the app carries on anonymously.

### Server functions

```ts
const stats = await hive.call<{ total: number }>('orders.stats', { from: '2026-12-01' })
```

The name is `<cell>.<function>` (or `<cell>.<group>.<function>`). The call becomes a NATS request on `hive.call.<app>.<cell>.<function>`, answered by an instance of the cell that declares the function in its manifest ([writing-cells.md](writing-cells.md)). No such function, or its cell is not running: `not_found`. No answer within 10 seconds: `unavailable`. If the function answers with an error, the entrance returns `bad_request` with the function's message.

### Files

Buckets are declared under `apps.<app>.files.buckets`, each with `maxMb`, allowed `types` and `read`/`write` rules ([configuration.md](configuration.md)).

```ts
const photo = await hive.files.upload('review-photos', input.files[0])  // { id, bucket, name, type, size, createdAt, url }
img.src = photo.url                                   // a public bucket opens without a token
img.src = await hive.files.signedUrl(photo)           // a private one: the current token in the URL
const blob = await hive.files.download(photo)
await hive.files.remove(photo)
```

The entrance checks the file type twice: against the bucket's list, and against the first bytes of the body, before anything is stored. A body longer or shorter than its `Content-Length` is refused. Files are served with `X-Content-Type-Options: nosniff` and a sandboxing `Content-Security-Policy`. Public files can be read without a token, up to 50 requests a second from one address.

### Errors and retries

Every refusal is thrown as a `HiveError` with `code` (one of the codes below, or `network`), `message` and `details` (the entrance's body: `minSdk`, `capability`, `retryAfter`). `error.upgradeRequired` is true for `upgrade_required`, so you can show an "update the app" screen.

The SDK handles some refusals by itself:

- `unauthorized`: renews the token once, then repeats the request;
- `rate_limited`: waits `retryAfter` seconds;
- `network`, `unavailable` and `replay`: retries with backoff (1, 2, 4… up to 30 seconds, with jitter), up to `maxAttempts` times.

It throws everything else at once.

### Telegram mini apps

```ts
const hive = createHive({
  url: 'https://hive.example.com',
  appId: 'letok',
  publishableKey: 'pk_dev_letok_4f9a1c7e2b',
  platform: 'telegram',
  attestation: () => window.Telegram.WebApp.initData,
})
```

The app needs `telegram` in `platforms` and `telegramBotTokenEnv: HIVE_LETOK_BOT_TOKEN` in its entry, and the entrance's environment needs `HIVE_LETOK_BOT_TOKEN` set to the bot token.

### Other platforms

`react-native` and `unity` clients can complete the handshake today. Platform attestation (Play Integrity, App Attest) is not built yet: the `attestation` field is accepted but only checked for Telegram. There is no Unity SDK yet: a Unity client calls `POST /v1/hello` itself, following the `Hello` schema.

The `stream` and `ai` capabilities can be negotiated in the handshake, but the entrance serves no routes for them yet. Live queries belong to the `data` capability.

## Registering an app

An app is an entry under `apps:` in `hive.config.yaml`, validated against `AppConfig` in [`packages/contracts/src/config.ts`](../packages/contracts/src/config.ts). You can write the entry by hand, use the console's connection wizard ([console.md](console.md)), or generate it:

```bash
npm run hive -- app create my-app --title "My app" --platform web --domain my-app.example.com
npm run hive -- app create my-app --platform web --domain my-app.example.com --scan ../my-frontend
```

| Option | Meaning |
|---|---|
| `<id>` | Lowercase Latin letters, digits, `-` and `_`, starting with a letter |
| `--title` | A human name; defaults to the id |
| `--platform` | `web` (default), `mobile` (written as `react-native`), `telegram`, `unity` or `server` |
| `--domain` | The site's host; becomes the `https://` origin. It must contain a dot, so `localhost` is not accepted (use `HIVE_DEV_ORIGINS` instead) |
| `--scan <folder>` | Scans a frontend first; the capabilities follow what the scan found |

The command:

1. writes a new development key (`pk_dev_…`) and small starting quotas (`rpsUser: 10`, `rpsApp: 500`, `storageGb: 1`, `aiTokensPerDay: 0`) and an SLO (`p95Ms: 200`, `errorRate: 0.001`);
2. checks the whole file (schema, rules, the Postgres connection budget) and writes nothing if the new entry would break it;
3. regenerates the infrastructure files (`npm run hive -- infra-config`);
4. prints the `createHive` snippet for your frontend.

A `web` app must have at least one origin, so for `--platform web` pass `--domain`. Without it, the config check fails and nothing is written. For a Telegram app, the command fills in `telegramBotTokenEnv` as `HIVE_<ID>_BOT_TOKEN`. After adding an app, run `npm run hive -- up` to apply its connection budget. The entrance re-reads the config by itself.

A complete entry, adapted from the repository's own config:

```yaml
apps:
  letok:
    title: Letok
    platforms: [web, telegram]
    origins: ["https://letok.example.com"]       # https only; local origins go in HIVE_DEV_ORIGINS
    publishableKeys: [pk_dev_letok_4f9a1c7e2b]   # public by design; rotate by adding a new one first
    telegramBotTokenEnv: HIVE_LETOK_BOT_TOKEN    # the variable's name, never the token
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

The config rules ([`configProblems`](../packages/contracts/src/config.ts)) also require: a Telegram app has `telegramBotTokenEnv`; no publishable key belongs to two apps; `rpsUser` is not above `rpsApp`; collections need the `data` capability and buckets the `files` capability. Check the file at any time with `npm run hive -- config`.

**Key rotation.** Add the new key to `publishableKeys`, ship frontends with it, then remove the old one.

**Local development.** Origins in the config must be `https://`. To let a local dev server through, start the entrance with `HIVE_DEV_ORIGINS=http://localhost:5173` (comma-separated). Never set it in production.

## Scanning a frontend: `hive scan`

```bash
npm run hive -- scan ../my-frontend
npm run hive -- scan ../my-frontend --json
```

`hive scan` reads a frontend's `.ts`, `.tsx`, `.js` and `.jsx` files and proposes a backend as a diff for you to review ([`packages/scan`](../packages/scan)). It changes nothing. It skips `node_modules`, build output, tests, stories and declaration files. A relative path is resolved from the folder you ran the command in.

What it recognizes:

| In your code | Becomes |
|---|---|
| `hive.data('x')…` and supabase-js `supabase.from('x')…` chains | tables, columns and types, indexes from `where` + `orderBy`, ownership from filters on the signed-in user's id |
| `.live(…)`, Supabase `postgres_changes` channels | realtime on the table |
| `hive.files.upload('b', …)`, `supabase.storage.from('b').upload(…)` | a bucket (images only, if the name or the input suggests it) |
| `auth.signIn…` / `auth.signUp…` | email and password sign-in |
| `hive.call('cell.fn', …)` | a server function stub |
| `fetch(…)` and `axios.*` calls with a literal URL | a question: make it a function or a table? |

Each `+` line is something to create. Each `?` line is a decision the scan leaves to you. When the code does not show who may read a table, the plan keeps it closed and asks. It also flags fields a browser should not decide (`price`, `rating`, `role`…) and fields that look like personal data. `--json` prints the raw findings and the plan as JSON (`{ scan, plan }`). The plan's text is in Russian at the moment.

Using the plan with `app create --scan` only chooses the app's capabilities (`stream` for realtime, `auth` for sign-in, `files` for buckets; `data` always). It does not write collections into the config. You add those yourself, using the plan as a guide.

## Quotas

Each app's `quotas` block sets its limits. They are enforced at the entrance ([`quota.ts`](../apps/entrance/src/quota.ts), [`api.ts`](../apps/entrance/src/api.ts)).

| Quota | What it limits | When exceeded |
|---|---|---|
| `rpsUser` | Requests a second per session (token), with a one-second burst. Applies to `/v1/data`, `/v1/auth`, `/v1/call` and `/v1/files` | `429 rate_limited`, `retryAfter: 1` |
| `rpsApp` | Requests a second for the whole app: one bucket shared by the API routes and `/v1/cells/`. A quiet minute does not bank a burst | `429 rate_limited`, `retryAfter: 1` |
| `storageGb` | The app's database size plus its stored files, measured at most once a minute | `507 quota_exceeded` on inserts, updates and uploads; reads and deletes keep working, so the app can get back under |
| `dbConnections` | Postgres connections the app may hold through PgBouncer. Optional: without it, the app gets a share of the budget by `rpsApp`, between 3 and 20 | Requests wait in PgBouncer's queue |
| `aiTokensPerDay` | Declared in the schema; not enforced yet | — |

Handshakes are limited per address (20 a minute), not by `rpsApp`. Every 5 seconds the entrance publishes each app's use of its quota on `hive.sys.quota.usage.<app>`. With `HIVE_ENTRANCE_WORKERS=N`, each app's `rpsApp` is divided among the processes by demand. The per-session and per-address limits are kept per process. See [operations.md](operations.md) and [load-testing.md](load-testing.md).

## Error codes

Every refusal from the handshake and the API is a JSON body `{ "error": "<code>", "message": "…" }`, sometimes with `minSdk`, `capability` or `retryAfter` ([`EntranceError`](../packages/contracts/src/entrance.ts)). Messages are written for developers and are currently in Russian, so branch on `error`, never on `message`.

| Code | HTTP | When | SDK |
|---|---|---|---|
| `bad_request` | 400 | Body breaks its schema or is not JSON; hello over 8 KB; API body over 64 KB; a server function answered with an error; unknown path on the entrance itself | throws |
| `unknown_app` | 401 | Wrong `appId` or wrong publishable key (one answer for both) | throws |
| `origin_denied` | 403 | Origin not in the app's list; `web` without `Origin`; platform not allowed; Telegram `initData` missing, invalid, too old, or no bot token configured | throws |
| `replay` | 409 | This nonce was seen in the last 10 minutes | retries with a new nonce |
| `upgrade_required` | 426 | SDK older than `minSdk`, or a capability range the hive no longer serves | throws; `error.upgradeRequired` |
| `challenge` | 403 | Threat level 1 or higher and a verifier configured (not wired in the standard entrance) | throws; solve the captcha, pass `challenge`, retry |
| `rate_limited` | 429 | Hellos per address, `rpsUser`, `rpsApp`, public file reads per address, live query limits | waits `retryAfter`, retries |
| `unauthorized` | 401 | No token, an expired or foreign token, the app was removed, wrong email or password, unknown refresh token | renews the token once |
| `forbidden` | 403 | Capability not granted in the handshake; the collection's or bucket's rules; a token for another app; setting someone else as owner | throws |
| `not_found` | 404 | No such collection, bucket, file, server function or API path | throws |
| `conflict` | 409 | A unique field already has this value (for example, an email already registered) | throws |
| `quota_exceeded` | 507 | The app has used its `storageGb`; writes stop | throws, no retry |
| `unavailable` | 503 | The app's store, the bus or file storage is down; a server function did not answer within 10 seconds | retries with backoff |

The direct path `/v1/cells/…` answers with the door's own bodies rather than these codes, so rely on the HTTP status there. You may see `404` (unknown app or cell), `503` (no instance known yet, or the cell is full and shedding load to keep its SLO, with `x-hive-shed: overload`), `429` (over `rpsApp`, or a guard limit on your key), `403` with `error: "blocked"` (a guard block), and `502` (the instance did not answer). A `403 blocked` can also come from the entrance itself for an address the guard blocked.

## End to end

This example uses the `letok` app from the repository's config. The infrastructure (`npm run hive -- up`) must be running.

**1. Start the entrance** and allow a local origin:

```bash
HIVE_DEV_ORIGINS=http://localhost:5173 npm run entrance
```

```powershell
$env:HIVE_DEV_ORIGINS = 'http://localhost:5173'; npm run entrance
```

**2. Do the handshake** by hand:

```bash
curl -s http://127.0.0.1:8080/v1/hello \
  -H 'content-type: application/json' \
  -H 'origin: http://localhost:5173' \
  -d '{"appId":"letok","publishableKey":"pk_dev_letok_4f9a1c7e2b",
       "client":{"platform":"web","sdkVersion":"0.3.0","appVersion":"1.0.0"},
       "wants":[{"capability":"data","range":"^1"}],
       "nonce":"'"$(openssl rand -hex 16)"'"}'
```

```powershell
$hello = @{
  appId = 'letok'; publishableKey = 'pk_dev_letok_4f9a1c7e2b'
  client = @{ platform = 'web'; sdkVersion = '0.3.0'; appVersion = '1.0.0' }
  wants = @(@{ capability = 'data'; range = '^1' })
  nonce = [guid]::NewGuid().ToString('N')
} | ConvertTo-Json -Depth 5
$welcome = Invoke-RestMethod -Method Post http://127.0.0.1:8080/v1/hello `
  -ContentType 'application/json' -Headers @{ Origin = 'http://localhost:5173' } -Body $hello
$welcome.granted
```

**3. Read a public collection** with the token:

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:8080/v1/data/query `
  -ContentType 'application/json' `
  -Headers @{ Authorization = "Bearer $($welcome.anonToken)"; Origin = 'http://localhost:5173' } `
  -Body '{"collection":"reviews","where":{"sku":"honey"},"limit":10}'
```

**4. Do the same from the frontend** with the SDK, served from `http://localhost:5173`:

```ts
import { createHive, HiveError } from '@hive/client'

type Review = { sku: string; authorId: string; stars: number; text?: string; createdAt: string }

const hive = createHive<{ reviews: Review }, 'review-photos'>({
  url: 'http://127.0.0.1:8080',
  appId: 'letok',
  publishableKey: 'pk_dev_letok_4f9a1c7e2b',
  appVersion: '1.0.0',
  wants: ['data@^1', 'auth@^1', 'files@^1'],
})

try {
  const welcome = await hive.ready()
  console.log('granted', welcome.granted.map((grant) => `${grant.capability}@${grant.version}`))

  const stop = hive.data('reviews').where({ sku: 'honey' }).orderBy('createdAt', 'desc').live((rows) => console.log(rows))

  await hive.auth.signUp({ email: emailInput.value, password: passwordInput.value })
  await hive.data('reviews').insert({ sku: 'honey', stars: 5, text: 'Lovely' }) // the live query sees it

  stop()
} catch (error) {
  if (error instanceof HiveError && error.upgradeRequired) showUpdateScreen()
  else throw error
}
```
