import type { NatsConnection, Subscription } from '@nats-io/transport-node'
import { cellName, type CallAnswer, type CallInvocation, type CellManifest } from '@hive/contracts'
import { callTopic } from './permissions.ts'

/**
 * Server functions of a cell (`hive.call('orders.stats', args)` from a frontend). The entrance asks over
 * the bus with request-reply; every instance of the cell listens in one queue group, so each call is
 * answered once, by whichever instance takes it.
 *
 * A handler gets the arguments as the frontend sent them and who called (the session, and the person if
 * signed in). Its result goes back as it is. A CallError's message reaches the frontend's developer;
 * any other failure is logged and answered with a generic message, so internals never leak.
 */

export class CallError extends Error {}

export type CallHandler = (args: unknown, caller: CallInvocation['caller']) => unknown | Promise<unknown>

export const serveCalls = (nc: NatsConnection, manifest: CellManifest, handlers: Record<string, CallHandler>, log: (line: string) => void = () => {}) => {
  const cell = cellName(manifest)
  const declared = new Set((manifest.calls ?? []).map((call) => call.name))
  const missing = [...declared].filter((name) => !handlers[name])
  const extra = Object.keys(handlers).filter((name) => !declared.has(name))
  if (missing.length || extra.length) throw new Error(`calls of ${manifest.id} do not match its manifest: ${[...missing.map((name) => `no handler for ${name}`), ...extra.map((name) => `${name} is not declared`)].join('; ')}`)

  const subscriptions: Subscription[] = []
  for (const [name, handler] of Object.entries(handlers)) {
    const subscription = nc.subscribe(callTopic(manifest.app, cell, name), { queue: `call.${manifest.app}.${cell}` })
    subscriptions.push(subscription)
    // A refused subscription (nats.conf older than the manifest) must not take the cell down with it: its
    // other work goes on, and the log says how to fix it.
    void (async () => {
      for await (const message of subscription) {
        let answer: CallAnswer
        try {
          const invocation = message.json<CallInvocation>()
          answer = { ok: true, result: (await handler(invocation.args, invocation.caller)) ?? null }
        } catch (error) {
          if (error instanceof CallError) answer = { ok: false, error: error.message }
          else {
            log(`call ${cell}.${name} failed: ${(error as Error).message}`)
            answer = { ok: false, error: `функция ${cell}.${name} не справилась` }
          }
        }
        message.respond(JSON.stringify(answer))
      }
    })().catch((error: Error) => log(`calls of ${cell}.${name} are not heard: ${error.message}; regenerate nats.conf (npm run hive -- infra-config) and reload NATS (npm run hive -- up)`))
  }
  return { stop: () => subscriptions.forEach((subscription) => subscription.unsubscribe()) }
}
