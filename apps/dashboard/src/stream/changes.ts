import { useEffect, useState } from 'react'
import { buildReport, HOUR, type Recorder } from '@hive/analytics'
import type { ChangesReport } from '@hive/contracts'
import { useHiveStore } from '../state/hiveStore'

/**
 * Where «Что изменилось» comes from: hive.stream's /changes when the dashboard reads a stream, the
 * recorder of the in-browser demo otherwise. Both build the report with the same code.
 */

let localRecorder: Recorder | null = null

/** The in-browser demo registers its recorder here while it runs. */
export const setLocalRecorder = (recorder: Recorder | null) => {
  localRecorder = recorder
}

/** ws://host:8787/hive.stream → http://host:8787/changes?hours=6 */
export const changesUrl = (streamUrl: string, hours: number) => {
  const url = new URL(streamUrl)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  url.pathname = '/changes'
  url.search = `?hours=${hours}`
  return url.toString()
}

const isReport = (value: unknown): value is ChangesReport =>
  typeof value === 'object' && value !== null && Array.isArray((value as ChangesReport).items) && typeof (value as ChangesReport).generatedAt === 'number'

/** How often the panel asks again: anomalies are measured by the minute, so faster gains nothing. */
const REFRESH_MS = 30_000

export type ChangesState = { report: ChangesReport | null; problem: string | null }

export const useChanges = (streamUrl: string | undefined, hours: number): ChangesState => {
  const connection = useHiveStore((state) => state.connection)
  const [state, setState] = useState<ChangesState>({ report: null, problem: null })

  useEffect(() => {
    let cancelled = false
    const controller = new AbortController()
    const load = async () => {
      if (connection === 'mock') {
        if (localRecorder) setState({ report: buildReport(localRecorder, hours * HOUR), problem: null })
        return
      }
      if (!streamUrl || connection !== 'live') return
      try {
        const response = await fetch(changesUrl(streamUrl, hours), { signal: controller.signal })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const report: unknown = await response.json()
        if (!isReport(report)) throw new Error('ответ не похож на отчёт')
        if (!cancelled) setState({ report, problem: null })
      } catch (error) {
        if (!cancelled && !controller.signal.aborted) setState((previous) => ({ report: previous.report, problem: (error as Error).message }))
      }
    }
    void load()
    const timer = window.setInterval(() => void load(), REFRESH_MS)
    return () => {
      cancelled = true
      controller.abort()
      window.clearInterval(timer)
    }
  }, [streamUrl, hours, connection])

  return state
}
