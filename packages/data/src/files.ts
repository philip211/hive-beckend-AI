import type { FileBucket } from '@hive/contracts'
import { DataRefusal, type Caller } from './sql.ts'

/**
 * The files capability's rules (pure, no storage here). The entrance streams the bytes into the hive's
 * object storage under `<app>/<bucket>/<id>` and keeps who uploaded what in data.hive_files.
 *
 * A file is checked twice: its declared type against the bucket's list, and its first bytes against
 * the type it claims (a "photo" that is really an HTML page is refused). On the way out, only images,
 * video, audio and PDF are shown inline; anything else downloads as an attachment, and SVG never runs
 * in the hive's origin.
 */

export const FILES_SQL = [
  `CREATE TABLE IF NOT EXISTS data.hive_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bucket text NOT NULL,
  owner uuid,
  name text NOT NULL,
  type text NOT NULL,
  size bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
)`,
  'CREATE INDEX IF NOT EXISTS hive_files__bucket_owner ON data.hive_files (bucket, owner)',
]

export const objectKey = (app: string, bucket: string, id: string) => `${app}/${bucket}/${id}`

export const typeAllowed = (bucket: FileBucket, type: string) =>
  bucket.types.some((allowed) => (allowed.endsWith('/*') ? type.startsWith(allowed.slice(0, -1)) : type === allowed))

const SIGNATURES: Record<string, (head: Uint8Array) => boolean> = {
  'image/png': (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38,
  'image/webp': (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50,
  'application/pdf': (b) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46,
}

/** Whether the first bytes are what the type claims; types without a known signature pass. */
export const contentProblem = (type: string, head: Uint8Array): string | null => {
  const check = SIGNATURES[type]
  if (!check) return null
  return head.length >= 12 && check(head) ? null : `содержимое файла не похоже на ${type}`
}

const INLINE = /^(image\/(png|jpeg|gif|webp|avif)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/pdf)$/

/** Content-Disposition for serving: inline only for what a browser shows without running it. */
export const dispositionOf = (type: string, name: string) => `${INLINE.test(type) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`

/** A file name as stored: no folders, no control characters, at most 200 characters. */
export const cleanName = (name: string) => {
  const base = name.split(/[\\/]/).at(-1) ?? ''
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200)
  return clean || 'file'
}

const refuse = (code: ConstructorParameters<typeof DataRefusal>[0], message: string) => new DataRefusal(code, message)

export const assertUpload = (bucket: FileBucket, caller: Caller, type: string, size: number) => {
  if (bucket.write === 'nobody') throw refuse('forbidden', 'в этот бакет фронтенд не загружает')
  if (!caller.user) throw refuse('unauthorized', 'загрузка: нужно войти')
  if (!typeAllowed(bucket, type)) throw refuse('bad_request', `тип ${type || 'без типа'} не принимается: ${bucket.types.join(', ')}`)
  if (!Number.isFinite(size) || size <= 0) throw refuse('bad_request', 'нужен размер файла (Content-Length)')
  if (size > bucket.maxMb * 1024 * 1024) throw refuse('bad_request', `файл больше ${bucket.maxMb} МБ`)
}

export const assertRead = (bucket: FileBucket, caller: Caller, owner: string | null) => {
  if (bucket.read === 'public') return
  if (!caller.user) throw refuse('unauthorized', 'файл: нужно войти')
  // Someone else's file in an owner bucket is answered as missing: its existence is not theirs to know.
  if (bucket.read === 'owner' && owner !== caller.user) throw refuse('not_found', 'файла нет')
}

export const assertRemove = (bucket: FileBucket, caller: Caller, owner: string | null) => {
  if (bucket.write === 'nobody') throw refuse('forbidden', 'из этого бакета фронтенд не удаляет')
  if (!caller.user) throw refuse('unauthorized', 'удаление: нужно войти')
  if (bucket.write === 'owner' && owner !== caller.user) throw refuse('forbidden', 'удалить можно только свой файл')
}
