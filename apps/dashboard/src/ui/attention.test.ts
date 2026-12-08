import { describe, expect, it } from 'vitest'
import { makeCell, makeHive } from '../test/fixtures'
import { attentionItems } from './attention'

describe('attentionItems', () => {
  it('is empty for a calm hive', () => {
    expect(attentionItems(makeHive(), [makeCell('a'), makeCell('b', { status: 'active' })])).toEqual([])
  })

  it('opens a single failing cell, and the group when several fail', () => {
    const one = attentionItems(makeHive(), [makeCell('a', { status: 'error' })])
    expect(one[0]).toMatchObject({ key: 'error-auth', tone: 'ember', target: { cellId: 'a' } })

    const many = attentionItems(makeHive(), [makeCell('a', { status: 'error' }), makeCell('b', { status: 'error' })])
    expect(many[0]).toMatchObject({ title: 'auth: 2 соты с ошибкой', target: { group: 'auth' } })
  })

  it('lists the most urgent first', () => {
    const items = attentionItems(makeHive({ mode: 'winter', threat: 2 }), [
      makeCell('q', { status: 'quarantine' }),
      makeCell('t', { trembling: true }),
    ])
    expect(items.map((item) => item.key)).toEqual(['threat', 'tremble', 'quarantine', 'winter'])
  })

  it('leads each hive-wide issue to the mechanism that explains it', () => {
    const items = attentionItems(
      makeHive({
        breakers: [{ name: 'llm-provider', state: 'open', fallback: 'cache' }],
        queen: { state: 'silent', leader: 'queen-a', lastHeartbeatAt: 0 },
      }),
      [],
    )
    expect(items.map((item) => item.target)).toEqual([{ mechanism: 4 }, { mechanism: 10 }])
  })
})
