import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Transform } from 'node:stream'
import {
  AuthCredentials,
  AuthRefresh,
  CALL_NAME,
  DataDelete,
  DataInsert,
  DataQuery,
  DataUpdate,
  ENTRANCE_STATUS,
  type CallAnswer,
  type CallInvocation,
  type EntranceErrorCode,
  type FileBucket,
  type FileRecord,
  type HiveConfig,
} from '@hive/contracts'
import { compileCheck } from '@hive/contracts/validate'
import { clientAddress } from '@hive/door'
import { createQuota, type Quota } from './quota.ts'
import {
  assertRead,
  assertRemove,
  assertUpload,
  cleanName,
  collectionOf,
  contentProblem,
  DataRefusal,
  deleteSql,
  dispositionOf,
  insertSql,
  objectKey,
  refusalOf,
  selectSql,
  updateSql,
  type Caller,
  type LiveHub,
  type Statement,
} from '@hive/data'
import { refresh, signIn, signOut, signUp, type AuthSettings, type Store } from './auth.ts'
import type { S3 } from './s3.ts'
import { jwks, signToken, verifyToken, type SigningKey, type TokenClaims } from './tokens.ts'

/**
 * Everything after the handshake: the data capability (/v1/data/*), sign-up and sign-in (/v1/auth/*)
 * and server functions (/v1/call/<name>). Each request carries the token the handshake or the sign-in
 * gave (Authorization: Bearer …); the token names the app, the session and, once signed in, the person.
 *
 * Every request is checked in the same order: the token (signature, audience, expiry), the app is still
 * in the config, the origin is the app's, the capability was granted, the session's and the app's rate
 * (quotas.rpsUser, quotas.rpsApp), the body against its contract, then the collection's rules (@hive/data).
 */

export const DATA_PATH = '/v1/data/'
export const AUTH_PATH = '/v1/auth/'
export const CALL_PATH = '/v1/call/'
export const FILES_PATH = '/v1/files/'

/** Reads of public files without a token, a second, from one address. */
const PUBLIC_READS_PER_IP = 50
/** How long a measured storage use (quotas.storageGb) is trusted before it is measured again. */
export const STORAGE_EVERY_MS = 60_000
const GB = 1024 ** 3
const gb = (bytes: number) => (bytes / GB).toFixed(2)

export type ApiConfig = Pick<HiveConfig, 'hive' | 'apps'>

export type ApiOptions = {
  config: () => ApiConfig
  key: SigningKey
  /** The app's data store (a pool through PgBouncer), or null if it has none or it is not reachable. */
  store: (app: string) => Store | null
  live: LiveHub
  auth: () => AuthSettings
  /** Runs a server function over the bus; without it calls are refused as unavailable. */
  call?: (invocation: CallInvocation) => Promise<CallAnswer>
  /** The hive's object storage for files; without it file requests are refused as unavailable. */
  files?: S3 | null
  devOrigins?: string[]
  /** Largest body, in KB (the payloadKb the handshake promises). */
  payloadKb?: number
  /** Comment lines on a live stream, so proxies do not close an idle one. */
  heartbeatMs?: number
  /** The app's one quota (rpsApp), shared with the direct path to cells; its own if not given. */
  quota?: Quota
  now?: () => number
  log?: (line: string) => void
}

const checks = {
  query: compileCheck(DataQuery, 'query'),
  insert: compileCheck(DataInsert, 'insert'),
  update: compileCheck(DataUpdate, 'update'),
  delete: compileCheck(DataDelete, 'delete'),
  credentials: compileCheck(AuthCredentials, 'credentials'),
  refresh: compileCheck(AuthRefresh, 'refresh'),
}

const refuse = (code: EntranceErrorCode, message: string) => new DataRefusal(code, message)

type Bucket = { tokens: number; at: number }

export const createApi = (options: ApiOptions) => {
  const { config, key, store, live, auth, call, files = null, devOrigins = [], payloadKb = 64, heartbeatMs = 25_000, now = () => Date.now(), log = () => {} } = options
  const quota = options.quota ?? createQuota(now)
  const keys = jwks([key])
  const buckets = new Map<string, Bucket>()

  /** A bucket of `rate` requests a second, as deep as one second of them. */
  const take = (id: string, rate: number) => {
    const time = now()
    const bucket = buckets.get(id) ?? { tokens: rate, at: time }
    bucket.tokens = Math.min(rate, bucket.tokens + ((time - bucket.at) / 1000) * rate)
    bucket.at = time
    buckets.set(id, bucket)
    if (bucket.tokens < 1) return false
    bucket.tokens -= 1
    return true
  }

  const readJson = (request: IncomingMessage) =>
    new Promise<unknown>((resolve, reject) => {
      const max = payloadKb * 1024
      if (Number(request.headers['content-length'] ?? 0) > max) {
        request.resume()
        return reject(refuse('bad_request', `запрос больше ${payloadKb} КБ`))
      }
      let size = 0
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size <= max) chunks.push(chunk)
      })
      request.on('end', () => {
        if (size > max) return reject(refuse('bad_request', `запрос больше ${payloadKb} КБ`))
        try {
          resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {})
        } catch {
          reject(refuse('bad_request', 'тело запроса не JSON'))
        }
      })
      request.on('error', reject)
    })

  const parse = <T>(check: (value: unknown) => string | null, body: unknown) => {
    const problem = check(body)
    if (problem) throw refuse('bad_request', problem)
    return body as T
  }

  /** The token's claims, the app's entry and the origin the answer may be read from. */
  const bearer = (request: IncomingMessage) => {
    const header = request.headers.authorization ?? ''
    return header.startsWith('Bearer ') ? header.slice(7) : ''
  }

  const admit = (request: IncomingMessage, capability: string | null, token = bearer(request)) => {
    if (!token) throw refuse('unauthorized', 'нет токена: сначала рукопожатие (POST /v1/hello)')
    let audience = ''
    try {
      audience = (JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as { aud?: string }).aud ?? ''
    } catch {
      throw refuse('unauthorized', 'токен не разобран')
    }
    const claims = verifyToken(token, keys, audience, now())
    if (!claims) throw refuse('unauthorized', 'токен истёк или подписан не ульем: повторите рукопожатие')
    const hive = config()
    const app = hive.apps[claims.aud]
    if (!app) throw refuse('unauthorized', 'приложения больше нет в улье')
    const origin = request.headers.origin
    if (origin && !app.origins.includes(origin) && !devOrigins.includes(origin)) throw refuse('origin_denied', `источник ${origin} не в списке приложения`)
    if (capability && !claims.scope.split(' ').some((grant) => grant.startsWith(`${capability}@`))) {
      throw refuse('forbidden', `возможность ${capability} не выдана при рукопожатии`)
    }
    if (!take(`${claims.aud}:${claims.sub}`, app.quotas.rpsUser)) throw Object.assign(refuse('rate_limited', 'слишком много запросов от одной сессии'), { retryAfter: 1 })
    if (!quota.take(claims.aud, app.quotas.rpsApp)) throw Object.assign(refuse('rate_limited', 'приложение упёрлось в свою квоту запросов'), { retryAfter: 1 })
    const caller: Caller = { session: claims.sub, user: claims.uid ?? null }
    return { claims, app, appId: claims.aud, caller, origin: origin || undefined }
  }

  const storeOf = (appId: string) => {
    const found = store(appId)
    if (!found) throw refuse('unavailable', 'хранилище приложения недоступно')
    return found
  }

  const run = async (appId: string, statement: Statement) => {
    try {
      return await storeOf(appId).query(statement.text, statement.values)
    } catch (error) {
      if (error instanceof DataRefusal) throw error
      const known = refusalOf(error as { code?: string; message?: string; detail?: string })
      if (known) throw known
      log(`data: ${appId}: ${(error as Error).message}`)
      throw refuse('unavailable', 'хранилище приложения не ответило')
    }
  }

  /**
   * quotas.storageGb: what the app holds, its database (tables, indexes, everything in it) and its files,
   * measured at most once a STORAGE_EVERY_MS. An app at its quota is refused writes through the entrance
   * (insert, update, upload) with quota_exceeded; reads and deletes go on, so it can get back under.
   * A measurement that fails refuses nothing: the quota is not a reason to stop a working app.
   */
  const usage = new Map<string, { bytes: number | null; at: number }>()
  const measuring = new Map<string, Promise<number | null>>()
  const measure = async (appId: string, app: ApiConfig['apps'][string]) => {
    try {
      const database = await storeOf(appId).query('SELECT pg_database_size(current_database())::text AS bytes', [])
      const files = app.files ? await storeOf(appId).query('SELECT coalesce(sum(size), 0)::text AS bytes FROM data.hive_files', []) : null
      return Number(database.rows[0]?.bytes ?? 0) + Number(files?.rows[0]?.bytes ?? 0)
    } catch (error) {
      log(`storage: ${appId}: not measured: ${(error as Error).message}`)
      return null
    }
  }
  const storageUsed = async (appId: string, app: ApiConfig['apps'][string]) => {
    const known = usage.get(appId)
    if (known && now() - known.at < STORAGE_EVERY_MS) return known.bytes
    let pending = measuring.get(appId)
    if (!pending) {
      pending = measure(appId, app).finally(() => measuring.delete(appId))
      measuring.set(appId, pending)
    }
    const bytes = await pending
    const limit = app.quotas.storageGb * GB
    const before = known?.bytes ?? 0
    if (bytes !== null && bytes >= limit && before < limit) log(`storage: ${appId} reached its quota, ${gb(bytes)} of ${app.quotas.storageGb} GB: writes through the entrance are refused`)
    else if (bytes !== null && bytes < limit && before >= limit) log(`storage: ${appId} is under its quota again, ${gb(bytes)} of ${app.quotas.storageGb} GB`)
    usage.set(appId, { bytes, at: now() })
    return bytes
  }
  const assertRoom = async (appId: string, app: ApiConfig['apps'][string]) => {
    const bytes = await storageUsed(appId, app)
    if (bytes !== null && bytes >= app.quotas.storageGb * GB) {
      throw refuse('quota_exceeded', `приложение заняло ${gb(bytes)} ГБ из ${app.quotas.storageGb}: запись остановлена, чтение и удаление работают`)
    }
  }

  const send = (response: ServerResponse, status: number, body: unknown, origin?: string, extra: Record<string, string> = {}) => {
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}),
      ...extra,
    })
    response.end(JSON.stringify(body))
  }

  /** The person's access token: the scope of the handshake, with "user" for "anon". */
  const issuer = (claims: TokenClaims) => (person: { session: string; user: string }, ttlS: number) =>
    signToken(key, { iss: claims.iss, aud: claims.aud, sub: person.session, uid: person.user, scope: ['user', ...claims.scope.split(' ').filter((grant) => grant !== 'anon' && grant !== 'user')].join(' ') }, ttlS, now())

  const routes: Record<string, (request: IncomingMessage, response: ServerResponse) => Promise<void>> = {
    'data/query': async (request, response) => {
      const who = admit(request, 'data')
      const query = parse<DataQuery>(checks.query, await readJson(request))
      const { rows } = await run(who.appId, selectSql(who.app.data, query, who.caller))
      send(response, 200, { rows }, who.origin)
    },
    'data/insert': async (request, response) => {
      const who = admit(request, 'data')
      const insert = parse<DataInsert>(checks.insert, await readJson(request))
      await assertRoom(who.appId, who.app)
      const { rows } = await run(who.appId, insertSql(who.app.data, insert, who.caller))
      send(response, 200, { rows }, who.origin)
    },
    'data/update': async (request, response) => {
      const who = admit(request, 'data')
      const update = parse<DataUpdate>(checks.update, await readJson(request))
      await assertRoom(who.appId, who.app)
      const { rows } = await run(who.appId, updateSql(who.app.data, update, who.caller))
      send(response, 200, { rows }, who.origin)
    },
    'data/delete': async (request, response) => {
      const who = admit(request, 'data')
      const removal = parse<DataDelete>(checks.delete, await readJson(request))
      const { rowCount } = await run(who.appId, deleteSql(who.app.data, removal, who.caller))
      send(response, 200, { count: rowCount ?? 0 }, who.origin)
    },
    'data/live': async (request, response) => {
      const who = admit(request, 'data')
      const query = parse<DataQuery>(checks.query, await readJson(request))
      if (!collectionOf(who.app.data, query.collection).live) throw refuse('bad_request', `«${query.collection}» не живая коллекция: live: true в hive.config.yaml`)
      // The rules are compiled into the statement now, with this caller; the stream ends when the token does.
      const statement = selectSql(who.app.data, query, who.caller)
      storeOf(who.appId)
      response.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        ...(who.origin ? { 'access-control-allow-origin': who.origin, vary: 'Origin' } : {}),
      })
      const event = (name: string, data: unknown) => response.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      const subscription = live.subscribe({
        app: who.appId,
        collection: query.collection,
        session: who.caller.session,
        run: async () => (await run(who.appId, statement)).rows,
        push: (rows) => event('rows', { rows }),
        fail: (error) => event('error', { error: error instanceof DataRefusal ? error.code : 'unavailable', message: error.message }),
      })
      if ('refused' in subscription) {
        event('error', { error: 'rate_limited', message: subscription.refused })
        return void response.end()
      }
      const heartbeat = setInterval(() => response.write(': ♥\n\n'), heartbeatMs)
      const expiry = setTimeout(() => {
        event('expired', { message: 'токен истёк: переподключитесь с новым' })
        response.end()
      }, Math.max(0, who.claims.exp * 1000 - now()))
      const stop = () => {
        clearInterval(heartbeat)
        clearTimeout(expiry)
        subscription.stop()
      }
      response.on('close', stop)
    },
    'auth/sign-up': async (request, response) => {
      const who = admit(request, 'auth')
      const credentials = parse<AuthCredentials>(checks.credentials, await readJson(request))
      send(response, 200, await signUp(storeOf(who.appId), credentials, auth(), issuer(who.claims), now()), who.origin)
    },
    'auth/sign-in': async (request, response) => {
      const who = admit(request, 'auth')
      const credentials = parse<AuthCredentials>(checks.credentials, await readJson(request))
      send(response, 200, await signIn(storeOf(who.appId), credentials, auth(), issuer(who.claims), now()), who.origin)
    },
    'auth/refresh': async (request, response) => {
      const who = admit(request, 'auth')
      const { refreshToken } = parse<AuthRefresh>(checks.refresh, await readJson(request))
      send(response, 200, await refresh(storeOf(who.appId), refreshToken, auth(), issuer(who.claims), now()), who.origin)
    },
    'auth/sign-out': async (request, response) => {
      const who = admit(request, 'auth')
      const { refreshToken } = parse<AuthRefresh>(checks.refresh, await readJson(request))
      await signOut(storeOf(who.appId), refreshToken)
      send(response, 200, { ok: true }, who.origin)
    },
  }

  const callRoute = async (name: string, request: IncomingMessage, response: ServerResponse) => {
    const who = admit(request, null)
    if (!new RegExp(CALL_NAME).test(name)) throw refuse('bad_request', `имя функции «${name}» не подходит: ожидается, например, orders.summary`)
    const body = (await readJson(request)) as { args?: unknown }
    if (!call) throw refuse('unavailable', 'серверные функции этого улья не подключены')
    const answer = await call({ app: who.appId, name, args: body.args ?? null, caller: who.caller })
    if (!answer.ok) throw refuse('bad_request', answer.error)
    send(response, 200, { result: answer.result }, who.origin)
  }

  // Files: /v1/files/<app>/<bucket> to upload, /v1/files/<app>/<bucket>/<id> to read or delete.

  const bucketOf = (appId: string, name: string): FileBucket => {
    const bucket = config().apps[appId]?.files?.buckets[name]
    if (!bucket) throw refuse('not_found', `у приложения нет бакета «${name}»`)
    return bucket
  }

  const storage = () => {
    if (!files) throw refuse('unavailable', 'хранилище файлов этого улья не подключено')
    return files
  }

  const fileUrl = (appId: string, bucket: string, id: string) => `${FILES_PATH}${appId}/${bucket}/${id}`

  type FileRow = { id: string; bucket: string; owner: string | null; name: string; type: string; size: string | number; created_at: Date | string }

  const recordOf = (appId: string, row: FileRow): FileRecord => ({
    id: row.id,
    bucket: row.bucket,
    name: row.name,
    type: row.type,
    size: Number(row.size),
    createdAt: new Date(row.created_at).toISOString(),
    url: fileUrl(appId, row.bucket, row.id),
  })

  const fileRow = async (appId: string, bucket: string, id: string) => {
    if (!/^[0-9a-f-]{36}$/.test(id)) throw refuse('not_found', 'файла нет')
    const found = await run(appId, { text: 'SELECT id, bucket, owner, name, type, size, created_at FROM data.hive_files WHERE id = $1 AND bucket = $2', values: [id, bucket] })
    const row = found.rows[0] as FileRow | undefined
    if (!row) throw refuse('not_found', 'файла нет')
    return row
  }

  /**
   * Passes exactly `size` bytes on, and holds the first ones back until they prove the type: nothing
   * reaches the storage before the content check, and a body longer than it said is cut off.
   */
  const guarded = (type: string, size: number) => {
    let seen = 0
    let head: Buffer[] = []
    let checked = false
    const check = (stream: Transform) => {
      const start = Buffer.concat(head)
      head = []
      checked = true
      const problem = contentProblem(type, start)
      if (problem) return refuse('bad_request', problem)
      stream.push(start)
      return null
    }
    return new Transform({
      transform(chunk: Buffer, _encoding, done) {
        seen += chunk.length
        if (seen > size) return done(refuse('bad_request', 'тело больше, чем сказано в Content-Length'))
        if (checked) return done(null, chunk)
        head.push(chunk)
        if (seen < 12 && seen < size) return done()
        done(check(this))
      },
      flush(done) {
        if (!checked) {
          const problem = check(this)
          if (problem) return done(problem)
        }
        done(seen < size ? refuse('bad_request', 'тело короче, чем сказано в Content-Length') : null)
      },
    })
  }

  const upload = async (appId: string, bucketName: string, request: IncomingMessage, response: ServerResponse) => {
    const who = admit(request, 'files')
    if (who.appId !== appId) throw refuse('forbidden', 'токен выдан другому приложению')
    const bucket = bucketOf(appId, bucketName)
    const type = (request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()
    const size = Number(request.headers['content-length'] ?? NaN)
    assertUpload(bucket, who.caller, type, size)
    await assertRoom(appId, who.app)
    const rawName = String(request.headers['x-file-name'] ?? '')
    let name = 'file'
    try {
      name = cleanName(decodeURIComponent(rawName))
    } catch {
      throw refuse('bad_request', 'X-File-Name должен быть в URL-кодировке')
    }
    storeOf(appId)
    const s3 = storage()
    const id = randomUUID()
    const key = objectKey(appId, bucketName, id)
    try {
      await s3.put(key, request.pipe(guarded(type, size)), size, type)
    } catch (error) {
      request.resume()
      if (error instanceof DataRefusal) throw error
      log(`files: ${appId}/${bucketName}: ${(error as Error).message}`)
      throw refuse('unavailable', 'хранилище файлов не приняло файл')
    }
    try {
      const saved = await run(appId, {
        text: 'INSERT INTO data.hive_files (id, bucket, owner, name, type, size) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, bucket, owner, name, type, size, created_at',
        values: [id, bucketName, who.caller.user, name, type, size],
      })
      send(response, 201, recordOf(appId, saved.rows[0] as FileRow), who.origin)
    } catch (error) {
      await s3.remove(key).catch(() => {})
      throw error
    }
  }

  const download = async (appId: string, bucketName: string, id: string, request: IncomingMessage, response: ServerResponse) => {
    const bucket = bucketOf(appId, bucketName)
    const token = bearer(request) || (new URL(request.url ?? '/', 'http://hive').searchParams.get('token') ?? '')
    let caller: Caller = { session: '', user: null }
    let origin: string | undefined
    if (token) {
      const who = admit(request, 'files', token)
      if (who.appId !== appId) throw refuse('forbidden', 'токен выдан другому приложению')
      caller = who.caller
      origin = who.origin
    } else if (bucket.read === 'public') {
      const address = clientAddress(request)
      if (!take(`ip:${address}`, PUBLIC_READS_PER_IP)) throw Object.assign(refuse('rate_limited', 'слишком много запросов с одного адреса'), { retryAfter: 1 })
      const known = request.headers.origin
      const app = config().apps[appId]
      origin = known && (app?.origins.includes(known) || devOrigins.includes(known)) ? known : undefined
    }
    const row = await fileRow(appId, bucketName, id)
    assertRead(bucket, caller, row.owner)
    let body: IncomingMessage | null
    try {
      body = await storage().get(objectKey(appId, bucketName, id))
    } catch (error) {
      log(`files: ${appId}/${bucketName}/${id}: ${(error as Error).message}`)
      throw refuse('unavailable', 'хранилище файлов не ответило')
    }
    if (!body) throw refuse('not_found', 'файла нет')
    response.writeHead(200, {
      'content-type': row.type,
      'content-length': String(row.size),
      'content-disposition': dispositionOf(row.type, row.name),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'cache-control': bucket.read === 'public' ? 'public, max-age=31536000, immutable' : 'private, no-store',
      ...(origin ? { 'access-control-allow-origin': origin, vary: 'Origin' } : {}),
    })
    body.on('error', () => response.destroy())
    body.pipe(response)
  }

  const removeFile = async (appId: string, bucketName: string, id: string, request: IncomingMessage, response: ServerResponse) => {
    const who = admit(request, 'files')
    if (who.appId !== appId) throw refuse('forbidden', 'токен выдан другому приложению')
    const bucket = bucketOf(appId, bucketName)
    const row = await fileRow(appId, bucketName, id)
    assertRemove(bucket, who.caller, row.owner)
    try {
      await storage().remove(objectKey(appId, bucketName, id))
    } catch (error) {
      log(`files: ${appId}/${bucketName}/${id}: ${(error as Error).message}`)
      throw refuse('unavailable', 'хранилище файлов не ответило')
    }
    await run(appId, { text: 'DELETE FROM data.hive_files WHERE id = $1', values: [id] })
    send(response, 200, { ok: true }, who.origin)
  }

  /** The file route for a method and a path under /v1/files/, or null if there is none. */
  const fileRoute = (method: string, path: string) => {
    const parts = path.slice(FILES_PATH.length).split('/').map((part) => decodeURIComponent(part))
    const [appId, bucket, id] = parts
    if (!appId || !bucket || parts.length > 3) return null
    if (parts.length === 2 && method === 'POST') return (rq: IncomingMessage, rs: ServerResponse) => upload(appId, bucket, rq, rs)
    if (parts.length === 3 && id && method === 'GET') return (rq: IncomingMessage, rs: ServerResponse) => download(appId, bucket, id, rq, rs)
    if (parts.length === 3 && id && method === 'DELETE') return (rq: IncomingMessage, rs: ServerResponse) => removeFile(appId, bucket, id, rq, rs)
    return null
  }

  /** Whether this request is the API's; true means it has been (or is being) answered. */
  const handle = (request: IncomingMessage, response: ServerResponse, path: string, knownOrigin: (origin: string) => boolean) => {
    const own = path.startsWith(DATA_PATH) || path.startsWith(AUTH_PATH) || path.startsWith(CALL_PATH) || path.startsWith(FILES_PATH)
    if (!own) return false
    const isFile = path.startsWith(FILES_PATH)
    const origin = request.headers.origin
    if (request.method === 'OPTIONS') {
      if (!origin || !knownOrigin(origin)) send(response, 403, { error: 'origin_denied', message: 'источник не известен улью' })
      else {
        response.writeHead(204, {
          'access-control-allow-origin': origin,
          'access-control-allow-methods': isFile ? 'POST, GET, DELETE' : 'POST',
          'access-control-allow-headers': isFile ? 'content-type, authorization, x-file-name' : 'content-type, authorization',
          'access-control-max-age': '600',
          vary: 'Origin',
        })
        response.end()
      }
      return true
    }
    let route: ((rq: IncomingMessage, rs: ServerResponse) => Promise<void>) | null | undefined
    try {
      route = isFile
        ? fileRoute(request.method ?? '', path)
        : request.method !== 'POST'
          ? null
          : path.startsWith(CALL_PATH)
            ? (rq: IncomingMessage, rs: ServerResponse) => callRoute(decodeURIComponent(path.slice(CALL_PATH.length)), rq, rs)
            : routes[path.slice('/v1/'.length)]
    } catch {
      route = null
    }
    if (!route) {
      send(response, 404, { error: 'not_found', message: `нет такого пути: ${request.method} ${path}` })
      return true
    }
    route(request, response).catch((error: unknown) => {
      // A refused upload's body is drained, so the answer is read rather than lost in a reset.
      if (!request.complete) request.resume()
      if (response.headersSent) return void response.end()
      // The origin is echoed only if it is one the hive knows; a refusal must still be readable by the app.
      const readable = origin && knownOrigin(origin) ? origin : undefined
      if (error instanceof DataRefusal) {
        const retryAfter = (error as DataRefusal & { retryAfter?: number }).retryAfter
        return send(response, ENTRANCE_STATUS[error.code], { error: error.code, message: error.message, ...(retryAfter ? { retryAfter } : {}) }, readable, retryAfter ? { 'retry-after': String(retryAfter) } : {})
      }
      log(`api: ${path}: ${(error as Error).message}`)
      send(response, 500, { error: 'unavailable', message: 'внутренняя ошибка летка' }, readable)
    })
    return true
  }

  // Quiet sessions' buckets are forgotten once a minute.
  const sweep = setInterval(() => {
    const time = now()
    buckets.forEach((bucket, id) => time - bucket.at > 60_000 && buckets.delete(id))
  }, 60_000)
  sweep.unref()

  return { handle, close: () => clearInterval(sweep) }
}

export type Api = ReturnType<typeof createApi>
