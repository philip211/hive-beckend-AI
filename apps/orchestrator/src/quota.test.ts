import { describe, expect, it } from 'vitest'
import { heapCeilingMb, memoryMb } from './quota.ts'

describe('memory ceiling', () => {
  it('reads the manifest quantity and keeps a quarter for the runtime', () => {
    expect(memoryMb('256Mi')).toBe(256)
    expect(memoryMb('1Gi')).toBe(1024)
    expect(memoryMb(String(512 * 1024 * 1024))).toBe(512)
    expect(heapCeilingMb('256Mi')).toBe(192)
    expect(heapCeilingMb('32Mi')).toBe(64)
    expect(() => memoryMb('lots')).toThrow()
  })
})
