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

  it('asks for a person when a plan waits for human confirmation, and only reports one that machines still vote on', () => {
    const plan = (human: 'pending' | 'running') =>
      makeHive({
        plan: {
          id: 'p',
          title: 'Отделить рой',
          status: 'voting',
          proposedAt: 0,
          checks: [
            { key: 'canary', state: human === 'running' ? 'passed' : 'running' },
            { key: 'human', state: human },
          ],
        },
      })
    expect(attentionItems(plan('running'), [])[0]).toMatchObject({ key: 'plan', tone: 'honey', title: 'Матка ждёт подтверждения' })
    expect(attentionItems(plan('pending'), [])[0]).toMatchObject({ key: 'plan', tone: 'frost', title: 'План матки: Отделить рой' })
  })

  it('asks for a decision on a storage change only a person may apply, and leads to the storage evolution', () => {
    const change = (title: string, status: 'waiting' | 'applied') => ({
      id: title,
      app: 'letok',
      cell: 'orders',
      rule: 'partition' as const,
      title,
      risk: 'C' as const,
      status,
      explanation: '',
      proposedAt: 0,
      forecast: [],
      checks: [],
    })
    const one = attentionItems(makeHive({ storage: [change('Партиции events по месяцам', 'waiting'), change('Кэш', 'applied')] }), [])
    expect(one).toEqual([
      expect.objectContaining({ key: 'storage', tone: 'honey', title: 'Хранилище ждёт решения', target: { storage: true } }),
    ])
    const two = attentionItems(makeHive({ storage: [change('А', 'waiting'), change('Б', 'waiting')] }), [])
    expect(two[0]).toMatchObject({ title: 'Хранилище: 2 изменения ждут решения', detail: 'А; Б' })
  })
})
