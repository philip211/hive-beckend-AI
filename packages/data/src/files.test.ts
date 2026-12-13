import { describe, expect, it } from 'vitest'
import type { AppConfig, FileBucket } from '@hive/contracts'
import { renderClient } from './codegen.ts'
import { assertRead, assertRemove, assertUpload, cleanName, contentProblem, dispositionOf, typeAllowed } from './files.ts'
import { DataRefusal } from './sql.ts'

const photos: FileBucket = { maxMb: 2, types: ['image/*', 'application/pdf'], read: 'public', write: 'owner' }
const alice = { session: 's1', user: 'alice' }
const anon = { session: 's0', user: null }

const codeOf = (run: () => void) => {
  try {
    run()
    return null
  } catch (error) {
    return error instanceof DataRefusal ? error.code : 'other'
  }
}

describe('file rules', () => {
  it('matches types exactly or by family', () => {
    expect(typeAllowed(photos, 'image/webp')).toBe(true)
    expect(typeAllowed(photos, 'application/pdf')).toBe(true)
    expect(typeAllowed(photos, 'application/pdfx')).toBe(false)
    expect(typeAllowed(photos, 'text/html')).toBe(false)
    expect(typeAllowed(photos, 'imagex/png')).toBe(false)
  })

  it('checks the first bytes of the types it knows, and lets the others pass', () => {
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d])
    const webp = Uint8Array.from([...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP')])
    expect(contentProblem('image/png', png)).toBeNull()
    expect(contentProblem('image/webp', webp)).toBeNull()
    expect(contentProblem('image/jpeg', png)).toMatch(/image\/jpeg/)
    expect(contentProblem('image/png', png.slice(0, 4))).toMatch(/image\/png/)
    expect(contentProblem('image/avif', Uint8Array.from([1, 2, 3]))).toBeNull()
  })

  it('shows inline only what a browser displays without running it', () => {
    expect(dispositionOf('image/png', 'a.png')).toBe("inline; filename*=UTF-8''a.png")
    expect(dispositionOf('application/pdf', 'b.pdf')).toMatch(/^inline/)
    expect(dispositionOf('image/svg+xml', 'c.svg')).toMatch(/^attachment/)
    expect(dispositionOf('text/html', 'd.html')).toMatch(/^attachment/)
    expect(dispositionOf('image/png', 'кот "1".png')).toBe(`inline; filename*=UTF-8''${encodeURIComponent('кот "1".png')}`)
  })

  it('keeps a name without folders or control characters', () => {
    expect(cleanName('../../etc/passwd')).toBe('passwd')
    expect(cleanName('C:\\Users\\me\\фото.png')).toBe('фото.png')
    expect(cleanName('a\u0000b\nc.txt')).toBe('abc.txt')
    expect(cleanName('   ')).toBe('file')
    expect(cleanName('x'.repeat(300))).toHaveLength(200)
  })

  it('lets a signed-in person upload what fits, and nobody else', () => {
    expect(codeOf(() => assertUpload(photos, alice, 'image/png', 1000))).toBeNull()
    expect(codeOf(() => assertUpload(photos, anon, 'image/png', 1000))).toBe('unauthorized')
    expect(codeOf(() => assertUpload(photos, alice, 'text/html', 1000))).toBe('bad_request')
    expect(codeOf(() => assertUpload(photos, alice, 'image/png', 3 * 1024 * 1024))).toBe('bad_request')
    expect(codeOf(() => assertUpload(photos, alice, 'image/png', Number.NaN))).toBe('bad_request')
    expect(codeOf(() => assertUpload({ ...photos, write: 'nobody' }, alice, 'image/png', 1000))).toBe('forbidden')
  })

  it('hides an owner file from others and lets only the owner remove it', () => {
    const owned = { ...photos, read: 'owner' as const }
    expect(codeOf(() => assertRead(photos, anon, 'bob'))).toBeNull()
    expect(codeOf(() => assertRead(owned, anon, 'alice'))).toBe('unauthorized')
    expect(codeOf(() => assertRead(owned, { session: 's2', user: 'bob' }, 'alice'))).toBe('not_found')
    expect(codeOf(() => assertRead(owned, alice, 'alice'))).toBeNull()
    expect(codeOf(() => assertRead({ ...photos, read: 'signed-in' }, { session: 's2', user: 'bob' }, 'alice'))).toBeNull()
    expect(codeOf(() => assertRemove(photos, { session: 's2', user: 'bob' }, 'alice'))).toBe('forbidden')
    expect(codeOf(() => assertRemove({ ...photos, write: 'signed-in' }, { session: 's2', user: 'bob' }, 'alice'))).toBeNull()
    expect(codeOf(() => assertRemove(photos, alice, 'alice'))).toBeNull()
  })

  it('names the buckets in the generated client', () => {
    const app = {
      title: 'Shop',
      platforms: ['web'],
      origins: [],
      publishableKeys: ['pk_dev_shop_0123456789'],
      capabilities: { files: '^1' },
      files: { buckets: { 'review-photos': photos } },
    } as unknown as AppConfig
    const source = renderClient('shop', app, 'f'.repeat(64))
    expect(source).toContain("export type ShopBucket = 'review-photos'")
    expect(source).toContain('createHive<ShopSchema, ShopBucket>')
    expect(renderClient('shop', { ...app, files: undefined } as AppConfig, 'f'.repeat(64))).toContain('export type ShopBucket = never')
  })
})
