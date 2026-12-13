import { describe, expect, it } from 'vitest'
import { forecastLines, waitingStorage } from './storage'

describe('storage evolution text', () => {
  it('reads a forecast as before → after, a write cost as one number, and adds what was measured', () => {
    const lines = forecastLines({
      forecast: [
        { metric: 'statement_mean_ms', from: 380, to: 12, source: 'replay' },
        { metric: 'write_overhead_percent', from: 0, to: 1.8, source: 'replay' },
      ],
      measured: [{ metric: 'statement_mean_ms', value: 13.1 }],
    })
    expect(lines.map(({ label, forecast, measured }) => [label, forecast, measured])).toEqual([
      ['запрос', '380 → 12 мс', '13,1 мс'],
      ['запись медленнее на', '1,8%', null],
    ])
  })

  it('keeps an unknown metric readable', () => {
    expect(forecastLines({ forecast: [{ metric: 'vacuum_s', from: 40, to: 4, source: 'rule' }] })[0]).toMatchObject({ label: 'vacuum_s', forecast: '40 → 4' })
  })

  it('lists only the changes waiting for a person', () => {
    expect(waitingStorage(undefined)).toEqual([])
  })
})
