import { useEffect, useState } from 'react'
import { create } from 'zustand'
import type { AppEntry, AppsReport } from '@hive/contracts'
import { STREAM_URL } from './useHiveStream'

/**
 * The hive's applications from hive.stream's GET /apps, which reads hive.config.yaml on every request.
 * Without a stream (the in-browser demo) there is no config to read: `report` stays null and the screens
 * fall back to their demo data, marked as such.
 */

/** ws://host:8787/hive.stream → http://host:8787/apps */
export const appsUrl = (streamUrl: string) => {
  const url = new URL(streamUrl)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  url.pathname = '/apps'
  url.search = ''
  return url.toString()
}

const isReport = (value: unknown): value is AppsReport =>
  typeof value === 'object' && value !== null && Array.isArray((value as AppsReport).apps) && Array.isArray((value as AppsReport).problems)

type AppsState = {
  report: AppsReport | null
  /** Why the last read failed, in words for the screen; null when it worked or was never tried. */
  problem: string | null
  loadedAt: number | null
  refresh: () => Promise<void>
}

export const useAppsStore = create<AppsState>((set) => ({
  report: null,
  problem: null,
  loadedAt: null,
  refresh: async () => {
    if (!STREAM_URL) return
    try {
      const response = await fetch(appsUrl(STREAM_URL), { cache: 'no-store' })
      if (!response.ok) throw new Error(response.status === 404 ? 'этот hive.stream не отдаёт /apps: обновите его' : `hive.stream ответил ${response.status}`)
      const body: unknown = await response.json()
      if (!isReport(body)) throw new Error('ответ /apps не похож на список приложений')
      set({ report: body, problem: null, loadedAt: Date.now() })
    } catch (error) {
      set({ problem: error instanceof TypeError ? 'hive.stream не отвечает' : (error as Error).message })
    }
  },
}))

/** How often the list is read again while a screen shows it: a config edit appears within this. */
const REFRESH_MS = 5_000

/** The report, kept fresh while the calling screen is open. */
export const useApps = () => {
  const report = useAppsStore((state) => state.report)
  const problem = useAppsStore((state) => state.problem)
  useEffect(() => {
    if (!STREAM_URL) return
    const { refresh } = useAppsStore.getState()
    void refresh()
    const timer = window.setInterval(() => void refresh(), REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [])
  return { report, problem, available: !!STREAM_URL }
}

/** How a person names the app: its title, or the id under `apps`. */
export const appName = (app: AppEntry) => app.title ?? app.id

/** The config entry for a name shown on the sphere ("Мафия") or an id ("mafia"). */
export const findApp = (report: AppsReport | null, name: string) =>
  report?.apps.find((app) => app.id === name || app.title === name || app.title?.toLowerCase() === name.toLowerCase()) ?? null

/** pk_test_… and pk_dev_… keys are for development; anything else is treated as live. */
export const keyKind = (key: string): 'live' | 'test' => (/^pk_(test|dev)_/.test(key) ? 'test' : 'live')

/** The file name of a path, for a line that should not carry a whole folder. */
export const fileName = (path: string | undefined) => path?.split(/[\\/]/).pop() ?? 'hive.config.yaml'

/**
 * The entrance (леток), where frontends shake hands: VITE_HIVE_ENTRANCE_URL, or ?entrance=local during
 * development. `npm run console` sets it. Without it the wizard cannot see an app come through.
 */
export const ENTRANCE_URL = ((): string | undefined => {
  const requested = import.meta.env.DEV ? new URLSearchParams(window.location.search).get('entrance') : null
  if (requested === 'local') return 'http://127.0.0.1:8080'
  return (import.meta.env.VITE_HIVE_ENTRANCE_URL as string | undefined) || undefined
})()

export type CensusClient = { app: string; platform: string; sdkVersion: string; appVersion: string; hellos: number; lastSeen: number }
export type Census = { apps: string[]; clients: CensusClient[] }

/** The app version the console's own handshake check uses, so the census can tell it from a real frontend. */
export const CONSOLE_CHECK_VERSION = '0.0.0-console-check'

/** Who came through the entrance and which apps it knows, read every few seconds while `enabled`. */
export const useCensus = (enabled: boolean) => {
  const [state, setState] = useState<{ census: Census | null; problem: string | null }>({ census: null, problem: null })
  useEffect(() => {
    if (!enabled || !ENTRANCE_URL) return
    let cancelled = false
    const read = async () => {
      try {
        const response = await fetch(new URL('/v1/census', ENTRANCE_URL), { cache: 'no-store' })
        if (!response.ok) throw new Error(`леток ответил ${response.status}`)
        const body = (await response.json()) as Partial<Census>
        if (!cancelled) setState({ census: { apps: body.apps ?? [], clients: body.clients ?? [] }, problem: null })
      } catch (error) {
        if (!cancelled) setState((previous) => ({ census: previous.census, problem: error instanceof TypeError ? 'леток не отвечает' : (error as Error).message }))
      }
    }
    void read()
    const timer = window.setInterval(() => void read(), 3_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [enabled])
  return state
}
