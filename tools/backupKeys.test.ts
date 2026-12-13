import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { BACKUP_KEYS, ensureBackupEnv, ensureFilesEnv, filesPolicy, generateBackupKeys, parseBackupEnv, renderBackupEnv } from './backupKeys.ts'

test('generated keys are fresh, complete, and the WAL-G key is 32 bytes of hex', () => {
  const first = generateBackupKeys()
  const second = generateBackupKeys()
  for (const key of BACKUP_KEYS) assert.ok(first[key], key)
  assert.match(first.WALG_LIBSODIUM_KEY, /^[0-9a-f]{64}$/)
  assert.notEqual(first.WALG_LIBSODIUM_KEY, second.WALG_LIBSODIUM_KEY)
  assert.notEqual(first.RESTIC_PASSWORD, second.RESTIC_PASSWORD)
  // MinIO's root is the storage account on a local hive: the same pair on both sides.
  assert.equal(first.AWS_SECRET_ACCESS_KEY, first.MINIO_ROOT_PASSWORD)
})

test('the file reads back to the same keys, comments and blank lines aside', () => {
  const keys = generateBackupKeys()
  assert.deepEqual(parseBackupEnv(renderBackupEnv(keys)), keys)
  assert.deepEqual(parseBackupEnv('# note\r\n\r\nA=b=c\r\n'), { A: 'b=c' })
})

test('an existing file is never replaced, only checked for missing keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hive-keys-'))
  try {
    const path = join(dir, '.env.backup')
    assert.deepEqual(ensureBackupEnv(path), { created: true, missing: [] })
    const written = readFileSync(path, 'utf8')
    assert.deepEqual(ensureBackupEnv(path), { created: false, missing: [] })
    assert.equal(readFileSync(path, 'utf8'), written)

    writeFileSync(path, 'AWS_ACCESS_KEY_ID=x\nRESTIC_PASSWORD=\n')
    const { created, missing } = ensureBackupEnv(path)
    assert.equal(created, false)
    assert.deepEqual(missing, BACKUP_KEYS.filter((key) => key !== 'AWS_ACCESS_KEY_ID'))
    assert.equal(readFileSync(path, 'utf8'), 'AWS_ACCESS_KEY_ID=x\nRESTIC_PASSWORD=\n')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the files account is generated once and its policy reaches only its bucket', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hive-keys-'))
  try {
    const path = join(dir, '.env.files')
    assert.deepEqual(ensureFilesEnv(path), { created: true, missing: [] })
    const keys = parseBackupEnv(readFileSync(path, 'utf8')) as Record<string, string>
    assert.equal(keys.HIVE_FILES_ACCESS_KEY, 'hive-files')
    assert.match(keys.HIVE_FILES_SECRET_KEY, /^[0-9a-f]{48}$/)
    assert.deepEqual(ensureFilesEnv(path), { created: false, missing: [] })
    writeFileSync(path, 'HIVE_FILES_ACCESS_KEY=x\n')
    assert.deepEqual(ensureFilesEnv(path).missing, ['HIVE_FILES_SECRET_KEY'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  const resources = (JSON.parse(filesPolicy()) as { Statement: { Resource: string[] }[] }).Statement.flatMap((line) => line.Resource)
  assert.deepEqual(resources, ['arn:aws:s3:::hive-files/*', 'arn:aws:s3:::hive-files'])
})
