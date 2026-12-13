import type { AuthSession, Capability, DataCondition, EntranceError, FileRecord, Welcome } from '@hive/contracts'
import { backoff, FINAL, HiveError, openSession, type HiveClientOptions, type HiveSession } from './handshake.ts'

/**
 * The SDK a frontend uses: one object, made at once, that does the handshake when first needed.
 *
 *   const hive = createHive({ url, appId, publishableKey })
 *   const stop = hive.data<Recipe>('recipes').where({ authorId }).orderBy('createdAt', 'desc').live(setRecipes)
 *   await hive.auth.signIn({ email, password })
 *   await hive.data('favorites').insert({ recipeId })
 *   const ideas = await hive.call('recipes.suggest', { ingredients })
 *   const photo = await hive.files.upload('recipe-photos', input.files[0])   // photo.url
 *
 * Every request carries the right token: the person's once signed in (renewed with the refresh token
 * before it runs out), the handshake's otherwise (renewed with a new handshake). A refused token is
 * renewed once and the request repeated; a rate limit waits as long as asked; a network failure or an
 * unavailable store retries with backoff. What a retry cannot fix (bad request, forbidden, not found,
 * conflict) is thrown at once as a HiveError with the hive's own words.
 *
 * Live queries hold one streaming response each; they reconnect on their own after a network failure,
 * when the token runs out, and when the person signs in or out (the rows they may see change).
 */

export type Row = { id: string } & Record<string, unknown>
type Scalar = string | number | boolean | null

/** A condition on a field: a value for equality, or one operator. */
export type Condition<Value> = Value | { eq: Value } | { ne: Value } | { gt: Value } | { gte: Value } | { lt: Value } | { lte: Value } | { in: Value[] }
export type Where<Item> = { [Field in keyof Item]?: Condition<Item[Field]> }

/** Where the signed-in session is kept between visits; localStorage in a browser, memory elsewhere. */
export type SessionStorage = { get: (key: string) => string | null; set: (key: string, value: string) => void; remove: (key: string) => void }

export type HiveOptions = HiveClientOptions & {
  storage?: SessionStorage
}

const memoryStorage = (): SessionStorage => {
  const values = new Map<string, string>()
  return { get: (key) => values.get(key) ?? null, set: (key, value) => void values.set(key, value), remove: (key) => void values.delete(key) }
}

const browserStorage = (): SessionStorage | null => {
  const local = (globalThis as { localStorage?: Storage }).localStorage
  if (!local) return null
  return { get: (key) => local.getItem(key), set: (key, value) => local.setItem(key, value), remove: (key) => local.removeItem(key) }
}

/** A token is renewed when less than this is left of it. */
const RENEW_BEFORE_MS = 30_000
/** Refusals worth a retry after a pause. */
const PAUSE: string[] = ['network', 'unavailable', 'rate_limited', 'replay']

export type HiveUser = AuthSession['user']

export const createHive = <Schema extends Record<string, object> = Record<string, Record<string, unknown>>, Buckets extends string = string>(options: HiveOptions) => {
  const request = options.fetch ?? globalThis.fetch.bind(globalThis)
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const random = options.random ?? Math.random
  const maxAttempts = options.maxAttempts ?? 6
  const storage = options.storage ?? browserStorage() ?? memoryStorage()
  const storageKey = `hive.${options.appId}.session`

  let session: Promise<HiveSession> | null = null
  let opened: HiveSession | null = null
  const handshake = () => {
    session ??= openSession({ ...options, fetch: request, sleep, random }).then(
      (value) => (opened = value),
      (error: unknown) => {
        session = null
        throw error
      },
    )
    return session
  }

  let person: AuthSession | null = (() => {
    try {
      const saved = storage.get(storageKey)
      return saved ? (JSON.parse(saved) as AuthSession) : null
    } catch {
      return null
    }
  })()
  const watchers = new Set<(user: HiveUser | null) => void>()
  const lives = new Set<{ restart: () => void }>()

  const setPerson = (next: AuthSession | null) => {
    const changed = (person?.user.id ?? null) !== (next?.user.id ?? null)
    person = next
    if (next) storage.set(storageKey, JSON.stringify(next))
    else storage.remove(storageKey)
    if (changed) {
      for (const watcher of watchers) watcher(next?.user ?? null)
      for (const live of lives) live.restart()
    }
  }

  const endpoint = (path: string) => new URL(path, options.url).toString()

  /** What one request sends; `read` turns a successful response into the result. */
  type Exchange<Result> = { method: string; headers?: Record<string, string>; body?: Blob | string; read: (response: Response) => Promise<Result> }

  const json = <Result>(body: unknown): Exchange<Result> => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    read: async (response) => (await response.json()) as Result,
  })

  /** One request, with the refusal turned into a HiveError. */
  const exchange = async <Result>(path: string, how: Exchange<Result>, token: string, signal?: AbortSignal): Promise<Result> => {
    let response: Response
    try {
      response = await request(endpoint(path), {
        method: how.method,
        headers: { ...how.headers, authorization: `Bearer ${token}` },
        ...(how.body !== undefined ? { body: how.body } : {}),
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      if ((error as Error).name === 'AbortError') throw error
      throw new HiveError('network', `улей недоступен: ${(error as Error).message}`)
    }
    if (response.ok) return how.read(response)
    const refusal = (await response.json().catch(() => null)) as EntranceError | null
    if (!refusal?.error) throw new HiveError('network', `улей ответил HTTP ${response.status}`)
    throw new HiveError(refusal.error, refusal.message, refusal)
  }

  const post = <Result>(path: string, body: unknown, token: string, signal?: AbortSignal) => exchange(path, json<Result>(body), token, signal)

  let refreshing: Promise<void> | null = null
  const refreshPerson = (current: AuthSession) => {
    refreshing ??= (async () => {
      try {
        const anon = await (await handshake()).token()
        setPerson(await post<AuthSession>('/v1/auth/refresh', { refreshToken: current.refreshToken }, anon))
      } catch (error) {
        // A refresh token the hive no longer knows: the person is signed out, the app goes on anonymously.
        if (error instanceof HiveError && error.code === 'unauthorized') setPerson(null)
        else throw error
      } finally {
        refreshing = null
      }
    })()
    return refreshing
  }

  /** The token for the next request: the person's if signed in, the handshake's otherwise. */
  const token = async (): Promise<string> => {
    const current = person
    if (current) {
      if (current.expiresAt - Date.now() > RENEW_BEFORE_MS) return current.accessToken
      await refreshPerson(current)
      if (person) return person.accessToken
    }
    return (await handshake()).token()
  }

  /** A request with the SDK's manners: renew a refused token once, wait out limits, retry failures. */
  const send = <Result>(path: string, body: unknown, signal?: AbortSignal) => sendWith(path, json<Result>(body), signal)

  const sendWith = async <Result>(path: string, how: Exchange<Result>, signal?: AbortSignal): Promise<Result> => {
    let renewed = false
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await exchange(path, how, await token(), signal)
      } catch (error) {
        if (!(error instanceof HiveError)) throw error
        if (error.code === 'unauthorized' && !renewed && !path.startsWith('/v1/auth/sign-')) {
          renewed = true
          if (person) await refreshPerson(person)
          else session = null
          continue
        }
        if (FINAL.includes(error.code as (typeof FINAL)[number]) || !PAUSE.includes(error.code) || attempt + 1 >= maxAttempts) throw error
        await sleep(error.code === 'rate_limited' ? (error.details.retryAfter ?? 1) * 1000 : backoff(attempt, random))
      }
    }
  }

  /** Reads a server-sent event stream: one callback per event, until it ends or is aborted. */
  const readEvents = async (response: Response, onEvent: (name: string, data: unknown) => void) => {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buffer += value
      let end: number
      while ((end = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, end)
        buffer = buffer.slice(end + 2)
        let name = 'message'
        const data: string[] = []
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) name = line.slice(7)
          else if (line.startsWith('data: ')) data.push(line.slice(6))
        }
        if (data.length) onEvent(name, JSON.parse(data.join('\n')))
      }
    }
  }

  type QueryState = { collection: string; where: Record<string, unknown>; orderBy: { field: string; desc?: boolean }[]; limit?: number }

  const query = <Item extends object>(state: QueryState) => {
    const body = () => ({
      collection: state.collection,
      ...(Object.keys(state.where).length ? { where: state.where } : {}),
      ...(state.orderBy.length ? { orderBy: state.orderBy } : {}),
      ...(state.limit ? { limit: state.limit } : {}),
    })
    type Full = Item & { id: string }
    return {
      /** Rows whose fields match; conditions of several calls add up. */
      where: (conditions: Where<Full>) => query<Item>({ ...state, where: { ...state.where, ...conditions } }),
      orderBy: (field: keyof Full & string, direction: 'asc' | 'desc' = 'asc') => query<Item>({ ...state, orderBy: [...state.orderBy, { field, ...(direction === 'desc' ? { desc: true } : {}) }] }),
      limit: (count: number) => query<Item>({ ...state, limit: count }),
      get: async () => (await send<{ rows: Full[] }>('/v1/data/query', body())).rows,
      first: async () => (await send<{ rows: Full[] }>('/v1/data/query', { ...body(), limit: 1 })).rows[0] ?? null,
      /** Inserts one row (returns it) or several (returns them); the hive adds the id, the owner and auto timestamps. */
      insert: (async (rows: Partial<Item> | Partial<Item>[]) => {
        const list = Array.isArray(rows) ? rows : [rows]
        const inserted = (await send<{ rows: Full[] }>('/v1/data/insert', { collection: state.collection, rows: list })).rows
        return Array.isArray(rows) ? inserted : inserted[0]
      }) as { (row: Partial<Item>): Promise<Full>; (rows: Partial<Item>[]): Promise<Full[]> },
      /** Changes the rows the where conditions name; a where is required. */
      update: async (set: Partial<Item>) => (await send<{ rows: Full[] }>('/v1/data/update', { collection: state.collection, where: state.where, set })).rows,
      delete: async () => (await send<{ count: number }>('/v1/data/delete', { collection: state.collection, where: state.where })).count,
      /**
       * The rows now and after every change, until the returned function is called. Errors a retry cannot
       * fix stop the subscription and go to onError; others are retried.
       */
      live: (onRows: (rows: Full[]) => void, onError?: (error: HiveError) => void) => {
        let controller: AbortController | null = null
        let stopped = false
        let attempt = 0
        const connect = async () => {
          while (!stopped) {
            controller = new AbortController()
            try {
              const response = await request(endpoint('/v1/data/live'), {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: `Bearer ${await token()}` },
                body: JSON.stringify(body()),
                signal: controller.signal,
              })
              if (!response.ok) {
                const refusal = (await response.json().catch(() => null)) as EntranceError | null
                throw new HiveError(refusal?.error ?? 'network', refusal?.message ?? `улей ответил HTTP ${response.status}`, refusal ?? {})
              }
              let failure: HiveError | null = null
              await readEvents(response, (name, data) => {
                if (name === 'rows') {
                  attempt = 0
                  onRows((data as { rows: Full[] }).rows)
                } else if (name === 'error') {
                  const { error, message } = data as { error: EntranceError['error']; message: string }
                  failure = new HiveError(error, message)
                }
              })
              if (failure) throw failure
              // The stream ended: the token ran out or the hive restarted. Reconnect with a fresh token.
            } catch (error) {
              if (stopped || (error as Error).name === 'AbortError') {
                if (stopped) return
                continue
              }
              const failure = error instanceof HiveError ? error : new HiveError('network', (error as Error).message)
              if (failure.code === 'unauthorized') {
                if (person) await refreshPerson(person).catch(() => {})
                else session = null
              } else if (FINAL.includes(failure.code as (typeof FINAL)[number])) {
                stopped = true
                lives.delete(handle)
                onError?.(failure)
                return
              }
              await sleep(failure.code === 'rate_limited' ? (failure.details.retryAfter ?? 1) * 1000 : backoff(attempt++, random))
            }
          }
        }
        const handle = {
          restart: () => controller?.abort(),
        }
        lives.add(handle)
        void connect()
        return () => {
          stopped = true
          lives.delete(handle)
          controller?.abort()
        }
      },
    }
  }

  type FileRef = Pick<FileRecord, 'bucket' | 'id'>
  const filePath = (file: FileRef) => `/v1/files/${encodeURIComponent(options.appId)}/${encodeURIComponent(file.bucket)}/${encodeURIComponent(file.id)}`
  const absolute = (record: FileRecord): FileRecord => ({ ...record, url: endpoint(record.url) })

  const files = {
    /**
     * Uploads a file (a File from an input, or any Blob) into one of the app's buckets. The bucket's
     * rules decide: signed in or not, its types, its largest size. Returns the stored file; its url
     * opens it directly if the bucket is public, otherwise use files.signedUrl or files.download.
     */
    upload: async (bucket: Buckets, file: Blob, details: { name?: string; type?: string } = {}) => {
      const type = details.type ?? file.type
      if (!type) throw new HiveError('bad_request', 'у файла нет типа: передайте { type }')
      const name = details.name ?? (file as Blob & { name?: string }).name ?? 'file'
      const record = await sendWith<FileRecord>(`/v1/files/${encodeURIComponent(options.appId)}/${encodeURIComponent(bucket)}`, {
        method: 'POST',
        headers: { 'content-type': type, 'x-file-name': encodeURIComponent(name) },
        body: file,
        read: async (response) => (await response.json()) as FileRecord,
      })
      return absolute(record)
    },
    /** The file's address with the current token in it, for <img src> of a file that is not public; it lasts as long as the token. */
    signedUrl: async (file: FileRef) => `${endpoint(filePath(file))}?token=${encodeURIComponent(await token())}`,
    /** The file's bytes. */
    download: (file: FileRef) => sendWith<Blob>(filePath(file), { method: 'GET', read: (response) => response.blob() }),
    remove: async (file: FileRef) => {
      await sendWith(filePath(file), { method: 'DELETE', read: async (response) => response.json() })
    },
  }

  const signWith = (path: '/v1/auth/sign-up' | '/v1/auth/sign-in') => async (credentials: { email: string; password: string }) => {
    const opened = await send<AuthSession>(path, { email: credentials.email, password: credentials.password })
    setPerson(opened)
    return opened.user
  }

  return {
    /** The handshake, if it has not happened yet; resolves to the Welcome. */
    ready: async (): Promise<Welcome> => (await handshake()).welcome,
    get welcome(): Welcome {
      if (!opened) throw new HiveError('network', 'рукопожатия ещё не было: await hive.ready()')
      return opened.welcome
    },
    version: (capability: Capability) => opened?.version(capability),
    token,
    data: <Name extends keyof Schema & string>(collection: Name) => query<Schema[Name]>({ collection, where: {}, orderBy: [] }),
    auth: {
      signUp: signWith('/v1/auth/sign-up'),
      signIn: signWith('/v1/auth/sign-in'),
      signOut: async () => {
        const current = person
        setPerson(null)
        if (current) await post('/v1/auth/sign-out', { refreshToken: current.refreshToken }, await (await handshake()).token()).catch(() => {})
      },
      get user(): HiveUser | null {
        return person?.user ?? null
      },
      /** Called with the person on every sign-in and sign-out; returns how to stop. */
      onChange: (watcher: (user: HiveUser | null) => void) => {
        watchers.add(watcher)
        return () => void watchers.delete(watcher)
      },
    },
    /** A server function (a cell's handler on the bus); the result is whatever it answers. */
    call: async <Result = unknown>(name: string, args?: unknown) => (await send<{ result: Result }>(`/v1/call/${encodeURIComponent(name)}`, { args: args ?? null })).result,
    files,
  }
}

export type Hive<Schema extends Record<string, object> = Record<string, Record<string, unknown>>, Buckets extends string = string> = ReturnType<typeof createHive<Schema, Buckets>>
export type { Scalar, DataCondition }
