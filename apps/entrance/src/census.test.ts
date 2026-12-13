import { describe, expect, it } from 'vitest'
import { createMemoryCensus, openCensus, type CensusClient, type Queryable } from './census.ts'

const T0 = Date.parse('2026-12-09T10:00:00.000Z')
const web: CensusClient = { app: 'letok', platform: 'web', sdkVersion: '0.2.0', appVersion: '1.3.0' }
const ios: CensusClient = { app: 'letok', platform: 'react-native', sdkVersion: '0.2.0', appVersion: '1.2.0' }

/** A census table that adds counts up the way the real upsert does, and can be switched off. */
const fakePostgres = () => {
  const table = new Map<string, { app: string; platform: string; sdk_version: string; app_version: string; hellos: number; first_seen: number; last_seen: number }>()
  let down = false
  let writes = 0
  const db: Queryable = {
    query: async (text, values = []) => {
      if (down) throw new Error('connection refused')
      if (text.includes('INSERT INTO census')) {
        writes++
        const [apps, platforms, sdks, versions, hellos, firsts, lasts] = values as [string[], string[], string[], string[], number[], number[], number[]]
        apps.forEach((app, index) => {
          const key = [app, platforms[index], sdks[index], versions[index]].join('|')
          const known = table.get(key)
          table.set(key, {
            app,
            platform: platforms[index]!,
            sdk_version: sdks[index]!,
            app_version: versions[index]!,
            hellos: (known?.hellos ?? 0) + hellos[index]!,
            first_seen: Math.min(known?.first_seen ?? Infinity, firsts[index]!),
            last_seen: Math.max(known?.last_seen ?? 0, lasts[index]!),
          })
        })
        return { rows: [] }
      }
      if (text.includes('FROM census')) return { rows: [...table.values()].sort((a, b) => b.last_seen - a.last_seen).slice(0, values[0] as number) }
      return { rows: [] }
    },
  }
  return { db, table, setDown: (value: boolean) => (down = value), writes: () => writes }
}

const total = (lines: { hellos: number }[]) => lines.reduce((sum, line) => sum + line.hellos, 0)

describe('the census', () => {
  it('counts hellos per app, platform and version in memory', () => {
    const census = createMemoryCensus()
    census.record(web, T0)
    census.record(web, T0 + 1_000)
    census.record(ios, T0 + 2_000)
    expect(census.entries()).toEqual([
      { ...web, hellos: 2, firstSeen: T0, lastSeen: T0 + 1_000 },
      { ...ios, hellos: 1, firstSeen: T0 + 2_000, lastSeen: T0 + 2_000 },
    ])
  })

  it('outlives a restart: a new entrance starts from what Postgres has', async () => {
    const postgres = fakePostgres()
    const first = await openCensus({ db: postgres.db })
    first.record(web, T0)
    first.record(web, T0 + 1_000)
    await first.close()
    const second = await openCensus({ db: postgres.db })
    expect(second.entries()).toEqual([{ ...web, hellos: 2, firstSeen: T0, lastSeen: T0 + 1_000 }])
    await second.close()
  })

  it('adds up two entrances writing at once, and shows each the other’s counts after a write', async () => {
    const postgres = fakePostgres()
    const a = await openCensus({ db: postgres.db })
    const b = await openCensus({ db: postgres.db })
    a.record(web, T0)
    b.record(web, T0 + 500)
    b.record(ios, T0 + 600)
    await Promise.all([a.flush(), b.flush()])
    await a.flush()
    expect(postgres.table.get('letok|web|0.2.0|1.3.0')).toMatchObject({ hellos: 2, first_seen: T0, last_seen: T0 + 500 })
    expect(total(a.entries())).toBe(3)
    await Promise.all([a.close(), b.close()])
  })

  it('keeps counting while Postgres is away, shows the counts, and writes them once it is back', async () => {
    const lines: string[] = []
    const postgres = fakePostgres()
    const census = await openCensus({ db: postgres.db, log: (line) => lines.push(line) })
    postgres.setDown(true)
    census.record(web, T0)
    await census.flush()
    census.record(web, T0 + 1_000)
    await census.flush()
    expect(census.health()).toEqual({ store: 'postgres', queued: 1 })
    expect(total(census.entries())).toBe(2)
    expect(lines.filter((line) => line.includes('not reachable'))).toHaveLength(1)
    postgres.setDown(false)
    await census.flush()
    expect(postgres.table.get('letok|web|0.2.0|1.3.0')?.hellos).toBe(2)
    expect(census.health().queued).toBe(0)
    expect(total(census.entries())).toBe(2)
    expect(lines.at(-1)).toContain('back')
    await census.close()
  })

  it('does not show a count twice while it is being written', async () => {
    const postgres = fakePostgres()
    let release = () => {}
    const slow: Queryable = {
      query: async (text, values) => {
        if (text.includes('INSERT')) await new Promise<void>((resolve) => (release = resolve))
        return postgres.db.query(text, values)
      },
    }
    const census = await openCensus({ db: slow })
    census.record(web, T0)
    const writing = census.flush()
    await Promise.resolve()
    expect(total(census.entries())).toBe(1)
    release()
    await writing
    expect(total(census.entries())).toBe(1)
    await census.close()
  })

  it('stops taking new client versions past its limit while Postgres is away, and says so when it is back', async () => {
    const lines: string[] = []
    const postgres = fakePostgres()
    const census = await openCensus({ db: postgres.db, log: (line) => lines.push(line), maxLines: 2 })
    postgres.setDown(true)
    census.record(web, T0)
    census.record(ios, T0)
    census.record({ ...web, appVersion: '9.9.9' }, T0)
    census.record(web, T0 + 1)
    await census.flush()
    expect(census.health().queued).toBe(2)
    postgres.setDown(false)
    await census.flush()
    expect(lines.at(-1)).toContain('1 new client versions were not counted')
    expect(postgres.table.get('letok|web|0.2.0|1.3.0')?.hellos).toBe(2)
    expect(postgres.writes()).toBe(1)
    await census.close()
  })
})
