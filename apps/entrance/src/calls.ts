import { connect, type NatsConnection } from '@nats-io/transport-node'
import type { CallAnswer, CallInvocation } from '@hive/contracts'
import { DataRefusal } from '@hive/data'

/**
 * Server functions over the bus: `hive.call('orders.stats', args)` becomes a request on
 * hive.call.<app>.orders.stats, answered by an instance of the cell that declared it (cell-kit
 * serveCalls). The entrance's NATS user may publish only hive.call.> and hive.sys.entrance.>; the cell hears only its own.
 *
 * No responder means the function does not exist or its cell is not running: not_found. No answer in
 * time means the cell is overloaded or stuck: unavailable, and the SDK retries.
 */

export type BusCallsOptions = { servers: string; user: string; pass: string; timeoutMs?: number; log: (line: string) => void }

export const openBusCalls = ({ servers, user, pass, timeoutMs = 10_000, log }: BusCallsOptions) => {
  let nc: NatsConnection | null = null
  const ready = connect({ servers, user, pass, name: 'hive-entrance', waitOnFirstConnect: true, maxReconnectAttempts: -1 })
    .then((connection) => {
      nc = connection
      log(`calls: connected to NATS ${servers} as ${user}`)
      return connection
    })
    .catch((error: Error) => {
      log(`calls: NATS is not reachable (${error.message}); server functions answer unavailable`)
      return null
    })

  const call = async (invocation: CallInvocation): Promise<CallAnswer> => {
    const connection = nc ?? (await Promise.race([ready, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000))]))
    if (!connection || connection.isClosed()) throw new DataRefusal('unavailable', 'шина улья недоступна: серверные функции не отвечают')
    const [cell, ...rest] = invocation.name.split('.')
    try {
      const reply = await connection.request(`hive.call.${invocation.app}.${cell}.${rest.join('.')}`, JSON.stringify(invocation), { timeout: timeoutMs })
      return reply.json<CallAnswer>()
    } catch (error) {
      const failure = error as Error & { isNoResponders?: () => boolean; cause?: Error }
      if (failure.isNoResponders?.() || failure.cause?.name === 'NoRespondersError') throw new DataRefusal('not_found', `функции ${invocation.name} нет, или её сота сейчас не запущена`)
      if (failure.name === 'TimeoutError' || failure.cause?.name === 'TimeoutError') throw new DataRefusal('unavailable', `функция ${invocation.name} не ответила за ${timeoutMs / 1000} с`)
      log(`calls: ${invocation.name}: ${failure.message}`)
      throw new DataRefusal('unavailable', 'шина улья не передала вызов')
    }
  }

  /** The connection once it is up, for the entrance's report in hive.sys.entrance; null while NATS is away. */
  const connection = () => (nc && !(nc as NatsConnection).isClosed() ? nc : null)

  return { call, connection, close: async () => void (await (nc as NatsConnection | null)?.drain().catch(() => {})) }
}
