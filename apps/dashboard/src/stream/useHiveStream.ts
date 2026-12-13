import { useEffect } from 'react'
import { useConsole } from '../state/console'
import { useHiveStore } from '../state/hiveStore'
import { createDerivedFeed, startHiveSimulation } from '@hive/simulation'
import { isCompatible } from '@hive/contracts'
import { createRecorder } from '@hive/analytics'
import { setLocalRecorder } from './changes'
import { parseMessage, streamUrl } from './protocol'

export const STREAM_URL = streamUrl(window.location.search, import.meta.env.VITE_HIVE_STREAM_URL as string | undefined, import.meta.env.DEV)
const MOCK_CELL_COUNT = 812
const MAX_RETRY_DELAY_MS = 15_000

/**
 * Connects to `hive.stream` over WebSocket and feeds the store (see streamUrl for the address).
 * Reconnects with backoff; every connection starts from the server's snapshot.
 * Without an address it runs the same simulation in the browser.
 */
export const useHiveStream = () => {
  useEffect(() => {
    const { applyMessage, setConnection, setControl } = useHiveStore.getState()

    const url = STREAM_URL
    if (!url) {
      setConnection('mock')
      // The same demo feed the server makes for a simulated hive, so the terminal works without a server.
      const feed = createDerivedFeed('simulation')
      // «Что изменилось» without a server: the same recorder hive.stream keeps, here in the browser.
      const recorder = createRecorder()
      setLocalRecorder(recorder)
      const simulation = startHiveSimulation(MOCK_CELL_COUNT, (message) => {
        feed.observe(message)
        recorder.observe(message)
        applyMessage(message)
      })
      const sampler = window.setInterval(() => recorder.sample(), 5_000)
      let unwatch = () => {}
      setControl((command) => {
        if (command.type === 'jump') return simulation.jump(command.at)
        if (command.type === 'decide') {
          const refused = simulation.decide(command.subject, command.id, command.decision)
          if (refused) useConsole.getState().notify({ tone: 'warn', text: `Не получилось: ${refused}` })
          return
        }
        if (command.type === 'backup') {
          useConsole.getState().notify({ tone: 'warn', text: 'Демо: у демо-улья нет хранителя бэкапов. В своём улье здесь начнётся работа.' })
          return
        }
        unwatch()
        unwatch = () => {}
        const { cellId } = command
        if (cellId) unwatch = feed.watch(cellId, (events) => applyMessage({ type: 'cell-feed', cellId, events }))
      })
      return () => {
        setControl(null)
        unwatch()
        window.clearInterval(sampler)
        setLocalRecorder(null)
        simulation.stop()
      }
    }

    let socket: WebSocket | null = null
    let retryTimer = 0
    let attempt = 0
    let stopped = false

    const connect = () => {
      setConnection(attempt === 0 ? 'connecting' : 'reconnecting')
      socket = new WebSocket(url)
      socket.onopen = () => {
        attempt = 0
        setConnection('live')
        setControl((command) => {
          if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(command))
        })
      }
      socket.onmessage = (event) => {
        const message = parseMessage(event.data)
        if (!message) return
        // A stream of another major version would be misread line by line; better to say so and stop.
        if (message.type === 'snapshot' && !isCompatible(message.protocol)) {
          stopped = true
          setConnection('incompatible')
          socket?.close()
          return
        }
        applyMessage(message)
      }
      socket.onclose = () => {
        setControl(null)
        if (stopped) return
        attempt += 1
        setConnection('reconnecting')
        retryTimer = window.setTimeout(connect, Math.min(MAX_RETRY_DELAY_MS, 500 * 2 ** attempt))
      }
    }

    connect()
    return () => {
      stopped = true
      window.clearTimeout(retryTimer)
      socket?.close()
    }
  }, [])
}
