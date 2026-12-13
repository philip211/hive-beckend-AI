import { describe, expect, it } from 'vitest'
import { parseMessage, streamUrl } from './protocol'

const frame = (value: unknown) => JSON.stringify(value)

describe('parseMessage', () => {
  it('accepts every message type of the contract', () => {
    expect(parseMessage(frame({ type: 'snapshot', cells: [{ id: 'a' }] }))?.type).toBe('snapshot')
    expect(parseMessage(frame({ type: 'update', cells: [{ id: 'a', load: 0.4 }] }))?.type).toBe('update')
    expect(parseMessage(frame({ type: 'remove', ids: ['a'] }))?.type).toBe('remove')
    expect(parseMessage(frame({ type: 'hive', state: { threat: 1 } }))?.type).toBe('hive')
    expect(parseMessage(frame({ type: 'signal', signal: { kind: 'alarm', at: 1 } }))?.type).toBe('signal')
    const scenario = { cycleSeconds: 136, second: 12, chapters: [{ at: 6, mechanisms: [3], title: 'Тремор' }], controllable: true }
    expect(parseMessage(frame({ type: 'scenario', scenario }))?.type).toBe('scenario')
    const event = { id: 'e1', at: 1, kind: 'vitals', summary: 'нагрузка 20%', origin: 'bus', envelope: {} }
    expect(parseMessage(frame({ type: 'cell-feed', cellId: 'a', events: [event], skipped: 3 }))?.type).toBe('cell-feed')
    expect(parseMessage(frame({ type: 'cell-feed', cellId: 'a', events: [{ id: 'e1' }] }))).toBeNull()
  })

  it('drops frames that are not well formed', () => {
    expect(parseMessage('not json')).toBeNull()
    expect(parseMessage(new ArrayBuffer(4))).toBeNull()
    expect(parseMessage(frame(null))).toBeNull()
    expect(parseMessage(frame({ type: 'mystery' }))).toBeNull()
    expect(parseMessage(frame({ type: 'update', cells: [{ load: 1 }] }))).toBeNull()
    expect(parseMessage(frame({ type: 'remove', ids: [1] }))).toBeNull()
    expect(parseMessage(frame({ type: 'signal', signal: { kind: 'alarm' } }))).toBeNull()
    expect(parseMessage(frame({ type: 'signal', signal: { kind: 'alarm', at: 1, cause: 42 } }))).toBeNull()
    expect(parseMessage(frame({ type: 'snapshot', cells: [], protocol: 2 }))).toBeNull()
    expect(parseMessage(frame({ type: 'scenario', scenario: { cycleSeconds: 136, second: 1 } }))).toBeNull()
  })
})

describe('streamUrl', () => {
  it('prefers a ?stream= address during development', () => {
    expect(streamUrl('?stream=local', undefined, true)).toBe('ws://127.0.0.1:8787/hive.stream')
    expect(streamUrl('?stream=wss://hive.example/hive.stream', 'ws://x', true)).toBe('wss://hive.example/hive.stream')
  })

  it('ignores the parameter in production and anything that is not a WebSocket address', () => {
    expect(streamUrl('?stream=local', 'wss://prod/hive.stream', false)).toBe('wss://prod/hive.stream')
    expect(streamUrl('?stream=javascript:alert(1)', undefined, true)).toBeUndefined()
    expect(streamUrl('', '', true)).toBeUndefined()
  })
})
