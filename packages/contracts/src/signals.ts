import { Type } from 'typebox'
import { defineSignal, type HiveEvent } from './bus.ts'
import { ThreatLevel } from './stream.ts'

/**
 * Self-regulation signals. Like pheromones they fade: a signal's weight decays exponentially,
 *
 *   w(t) = intensity · e^(−t/τ),  τ = ttl / 3
 *
 * so at t = ttl the weight is about 5% and the signal is dropped. A new signal from the same cell
 * replaces its previous one instead of adding to it, so one noisy cell cannot outshout the hive.
 */

/** Weight of a signal at a moment, 0 once its lifetime is over. */
export const signalWeight = (signal: Pick<HiveEvent, 'time' | 'ttlms' | 'intensity'>, now = Date.now()) => {
  const ttl = signal.ttlms ?? 0
  const age = Math.max(0, now - Date.parse(signal.time))
  if (ttl <= 0 || age >= ttl) return 0
  return (signal.intensity ?? 0) * Math.exp(-age / (ttl / 3))
}

/**
 * What the hive currently "smells": the latest signal of each type from each cell, with its fading
 * weight. Reactions read totals from here instead of counting raw messages.
 */
export const createSignalField = () => {
  const latest = new Map<string, HiveEvent>()
  // a cell in the spec's sense is one instance, so the key is the full source: cell://app/cell/instance
  const keyOf = (signal: HiveEvent) => `${signal.type}|${signal.source}`

  const prune = (now: number) => {
    for (const [key, signal] of latest) if (signalWeight(signal, now) === 0) latest.delete(key)
  }

  return {
    /** Takes a signal in; the same type from the same instance replaces the previous one. */
    observe: (signal: HiveEvent) => {
      const key = keyOf(signal)
      const previous = latest.get(key)
      if (!previous || Date.parse(previous.time) <= Date.parse(signal.time)) latest.set(key, signal)
    },
    /** Live signals of one type with their weights, strongest first. */
    weights: (type: string, now = Date.now()) => {
      prune(now)
      return [...latest.values()]
        .filter((signal) => signal.type === type)
        .map((signal) => ({ source: signal.source, weight: signalWeight(signal, now), signal }))
        .sort((a, b) => b.weight - a.weight)
    },
    /** Sum of the weights of one type: how strongly the hive feels it right now. */
    total: (type: string, now = Date.now()) => {
      prune(now)
      let sum = 0
      for (const signal of latest.values()) if (signal.type === type) sum += signalWeight(signal, now)
      return sum
    },
    size: () => latest.size,
  }
}

/** (3) A cell waits too long to hand work over: "nobody takes my work". */
export const Tremble = defineSignal('tremble', 30_000, Type.Object({ handoffWaitMs: Type.Number({ minimum: 0 }), limitMs: Type.Number({ minimum: 0 }) }, { additionalProperties: false }))

/** (2) High value at low latency: "it pays to work here". */
export const Dance = defineSignal('dance', 60_000, Type.Object({ valuePerMs: Type.Number({ minimum: 0 }), app: Type.String() }, { additionalProperties: false }))

/** (4) "Do not route here": a dangerous dependency or a competing plan. */
export const Stop = defineSignal(
  'stop',
  60_000,
  Type.Object({ target: Type.String({ minLength: 1 }), reason: Type.String({ minLength: 1 }), planId: Type.Optional(Type.String()) }, { additionalProperties: false }),
)

/** (8) Attack: source, kind and strength. Every cell tightens its checks, the queen freezes. */
export const Alarm = defineSignal(
  'alarm',
  10 * 60_000,
  Type.Object({ origin: Type.String({ minLength: 1 }), kind: Type.String({ minLength: 1 }), level: ThreatLevel }, { additionalProperties: false }),
)

export const SIGNALS = [Tremble, Dance, Stop, Alarm]
