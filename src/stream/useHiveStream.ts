import { useEffect } from 'react'
import { useHiveStore } from '../state/hiveStore'
import { startHiveSimulation } from '../sim/hiveSimulation'
import { isCompatible } from './contract'
import { parseMessage, streamUrl } from './protocol'

const STREAM_URL = streamUrl(window.location.search, import.meta.env.VITE_HIVE_STREAM_URL as string | undefined, import.meta.env.DEV)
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
      const simulation = startHiveSimulation(MOCK_CELL_COUNT, applyMessage)
      setControl((command) => simulation.jump(command.at))
      return () => {
        setControl(null)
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
