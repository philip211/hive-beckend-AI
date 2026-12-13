import { createHash, createHmac } from 'node:crypto'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { Readable } from 'node:stream'

/**
 * The few S3 calls the files capability needs (PUT, GET, DELETE of one object), signed with AWS
 * Signature V4 by hand: no SDK, no dependency. Works against MinIO and any S3. Bodies stream through
 * unsigned (UNSIGNED-PAYLOAD), so an upload is never held in memory whole.
 */

export type S3Options = { endpoint: string; region: string; bucket: string; accessKey: string; secretKey: string }

const sha256 = (data: string) => createHash('sha256').update(data).digest('hex')
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data).digest()
const encodeKey = (key: string) => key.split('/').map(encodeURIComponent).join('/')

/** The Authorization header and the headers it signs, for one request at one moment. */
export const signRequest = (options: S3Options, method: string, path: string, headers: Record<string, string>, now = new Date()) => {
  const url = new URL(options.endpoint)
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const day = amzDate.slice(0, 8)
  const signed: Record<string, string> = { ...Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value.trim()])), host: url.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }
  const names = Object.keys(signed).sort()
  const canonical = [method, path, '', ...names.map((name) => `${name}:${signed[name]}`), '', names.join(';'), 'UNSIGNED-PAYLOAD'].join('\n')
  const scope = `${day}/${options.region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256(canonical)].join('\n')
  const key = hmac(hmac(hmac(hmac(`AWS4${options.secretKey}`, day), options.region), 's3'), 'aws4_request')
  const signature = createHmac('sha256', key).update(toSign).digest('hex')
  return { ...signed, authorization: `AWS4-HMAC-SHA256 Credential=${options.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}` }
}

const send = (options: S3Options, method: string, key: string, headers: Record<string, string>, body?: Readable) =>
  new Promise<IncomingMessage>((resolve, reject) => {
    const url = new URL(options.endpoint)
    const path = `/${options.bucket}/${encodeKey(key)}`
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      { method, host: url.hostname, port: url.port, path, headers: signRequest(options, method, path, headers), timeout: 60_000 },
      resolve,
    )
    request.on('error', reject)
    request.on('timeout', () => request.destroy(new Error('хранилище файлов не ответило за 60 с')))
    if (body) {
      body.on('error', (error) => request.destroy(error))
      body.pipe(request)
    } else request.end()
  })

const failure = async (response: IncomingMessage, what: string) => {
  let text = ''
  for await (const chunk of response) text += chunk
  const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? `HTTP ${response.statusCode}`
  return new Error(`${what}: ${code}`)
}

export const createS3 = (options: S3Options) => ({
  /** Streams `body` of exactly `size` bytes into the object. */
  put: async (key: string, body: Readable, size: number, type: string) => {
    const response = await send(options, 'PUT', key, { 'content-length': String(size), 'content-type': type }, body)
    if (response.statusCode !== 200) throw await failure(response, 'запись файла')
    response.resume()
  },
  /** The object's bytes as a stream, or null if there is none. */
  get: async (key: string) => {
    const response = await send(options, 'GET', key, {})
    if (response.statusCode === 404) {
      response.resume()
      return null
    }
    if (response.statusCode !== 200) throw await failure(response, 'чтение файла')
    return response
  },
  remove: async (key: string) => {
    const response = await send(options, 'DELETE', key, {})
    if (response.statusCode !== 204 && response.statusCode !== 200 && response.statusCode !== 404) throw await failure(response, 'удаление файла')
    response.resume()
  },
})

export type S3 = ReturnType<typeof createS3>
