import { useEffect } from 'react'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'

/**
 * The hive's sounds: one instrument, one key.
 *
 * - The key is A major pentatonic (A, B, C#, E, F#) over the hum's base tone, so any two sounds that overlap
 *   still agree with each other and with the hum: the console never plays a wrong note.
 * - The instrument is a «glass mallet»: two-operator FM (a sine carrier, a sine modulator whose depth falls
 *   away in tens of milliseconds), so each note starts bright and settles into a soft round tone, like a
 *   struck glass or a small marimba bar. A few milliseconds of filtered noise on the attack give a press its
 *   tactile «tick». Notes sit a little left or right of centre, by pitch, so a phrase has space.
 * - Everything runs through one small room (a generated impulse, about a second) and a gentle compressor,
 *   well under the level of system sounds.
 *
 * Meaning follows direction: rising phrases confirm and open, falling ones close and warn; alarms are the
 * only sounds lower and longer than the rest. Synthesized here, so there is nothing to download.
 * The same sound plays at most once in its own short window; interface sounds keep quiet in a hidden tab,
 * alarms do not. Every sound has a visual twin elsewhere in the console.
 */

export type SoundName =
  | 'click'
  | 'tick'
  | 'nav'
  | 'toggleOn'
  | 'toggleOff'
  | 'open'
  | 'close'
  | 'paletteOpen'
  | 'paletteClose'
  | 'select'
  | 'copy'
  | 'ok'
  | 'notify'
  | 'warn'
  | 'error'
  | 'plan'
  | 'tremble'
  | 'alarm'
  | 'resolve'
  | 'wave'
  | 'boot'
  | 'birth'

type Group = 'ui' | 'events' | 'alarms'
const GROUP: Record<SoundName, Group> = {
  click: 'ui',
  tick: 'ui',
  nav: 'ui',
  toggleOn: 'ui',
  toggleOff: 'ui',
  open: 'ui',
  close: 'ui',
  paletteOpen: 'ui',
  paletteClose: 'ui',
  select: 'ui',
  copy: 'ui',
  ok: 'events',
  notify: 'events',
  warn: 'events',
  error: 'events',
  plan: 'events',
  wave: 'events',
  boot: 'events',
  birth: 'events',
  tremble: 'alarms',
  alarm: 'alarms',
  resolve: 'alarms',
}

/** How soon the same sound may play again, ms: ticks follow the keys, a chime does not repeat itself. */
const COOLDOWN: Partial<Record<SoundName, number>> = { tick: 35, click: 45, nav: 120, select: 120, toggleOn: 60, toggleOff: 60 }
const DEFAULT_COOLDOWN = 600

/** A, the hum's base: everything is a step of the pentatonic scale above or below it. */
const BASE = 220
const PENTATONIC = [0, 2, 4, 7, 9]
/** The n-th step of A major pentatonic from A3 (0 = A3, 5 = A4, -1 = F#3…). */
const step = (n: number) => {
  const octave = Math.floor(n / 5)
  const degree = ((n % 5) + 5) % 5
  return BASE * 2 ** ((octave * 12 + PENTATONIC[degree]) / 12)
}

type Note = {
  at: number
  /** A step of the scale (see `step`). */
  n: number
  length: number
  gain?: number
  /** Modulator ratio and depth: 2 and 1.2 is glass; 3.5 a brighter bell; 1 a soft wooden bar. */
  ratio?: number
  index?: number
  /** A slide from this many steps away into the note. */
  glide?: number
  /** Vibrato depth in cents, for the tremble. */
  wobble?: number
  /** A few ms of filtered noise on the attack: the tactile part of a press. */
  tap?: number
}

type Swish = { at: number; length: number; from: number; to: number; gain: number }

type Score = { notes: Note[]; swish?: Swish[]; wet?: number }

const SCORES: Record<SoundName, Score> = {
  // A press: a tiny high tap, barely pitched.
  click: { notes: [{ at: 0, n: 17, length: 0.05, gain: 0.12, ratio: 3.5, index: 0.6, tap: 0.5 }], wet: 0.05 },
  // Moving through a list: quieter and shorter still.
  tick: { notes: [{ at: 0, n: 19, length: 0.03, gain: 0.07, ratio: 2, index: 0.3, tap: 0.25 }], wet: 0 },
  // Another screen: one soft, round note.
  nav: { notes: [{ at: 0, n: 12, length: 0.16, gain: 0.16, ratio: 1, index: 0.8, tap: 0.2 }], wet: 0.12 },
  toggleOn: {
    notes: [
      { at: 0, n: 12, length: 0.07, gain: 0.18, ratio: 2, index: 0.8, tap: 0.35 },
      { at: 0.055, n: 15, length: 0.12, gain: 0.2, ratio: 2, index: 0.8 },
    ],
    wet: 0.1,
  },
  toggleOff: {
    notes: [
      { at: 0, n: 15, length: 0.07, gain: 0.15, ratio: 2, index: 0.6, tap: 0.3 },
      { at: 0.055, n: 12, length: 0.11, gain: 0.14, ratio: 2, index: 0.6 },
    ],
    wet: 0.08,
  },
  open: {
    notes: [
      { at: 0, n: 10, length: 0.22, gain: 0.13, ratio: 2, index: 1 },
      { at: 0.06, n: 14, length: 0.3, gain: 0.12, ratio: 2, index: 1 },
    ],
    swish: [{ at: 0, length: 0.18, from: 900, to: 3200, gain: 0.04 }],
    wet: 0.2,
  },
  close: {
    notes: [{ at: 0.02, n: 10, length: 0.16, gain: 0.12, ratio: 2, index: 0.6 }],
    swish: [{ at: 0, length: 0.12, from: 2600, to: 800, gain: 0.04 }],
    wet: 0.12,
  },
  paletteOpen: {
    notes: [
      { at: 0.02, n: 14, length: 0.24, gain: 0.14, ratio: 2, index: 1.1 },
      { at: 0.08, n: 17, length: 0.32, gain: 0.12, ratio: 2, index: 1.1 },
    ],
    swish: [{ at: 0, length: 0.2, from: 700, to: 4200, gain: 0.06 }],
    wet: 0.25,
  },
  paletteClose: {
    notes: [{ at: 0.01, n: 12, length: 0.14, gain: 0.1, ratio: 2, index: 0.6 }],
    swish: [{ at: 0, length: 0.14, from: 3600, to: 900, gain: 0.045 }],
    wet: 0.12,
  },
  // A cell picked on the sphere: a short glide up into the note, like a lens finding focus.
  select: { notes: [{ at: 0, n: 13, length: 0.22, gain: 0.17, ratio: 3.5, index: 0.9, glide: -1 }], wet: 0.2 },
  copy: { notes: [{ at: 0, n: 19, length: 0.12, gain: 0.14, ratio: 3.5, index: 1.2, tap: 0.3 }], wet: 0.15 },
  // A check passed: a bright rising triad.
  ok: {
    notes: [
      { at: 0, n: 10, length: 0.18, gain: 0.18, ratio: 2, index: 1.2 },
      { at: 0.075, n: 12, length: 0.2, gain: 0.18, ratio: 2, index: 1.2 },
      { at: 0.15, n: 15, length: 0.42, gain: 0.2, ratio: 2, index: 1.4 },
    ],
    wet: 0.3,
  },
  notify: { notes: [{ at: 0, n: 15, length: 0.5, gain: 0.16, ratio: 3.5, index: 1.4 }], wet: 0.32 },
  // Something to look at before it gets worse: two notes, the second lower, no edge.
  warn: {
    notes: [
      { at: 0, n: 12, length: 0.2, gain: 0.2, ratio: 1, index: 1.4 },
      { at: 0.16, n: 9, length: 0.3, gain: 0.2, ratio: 1, index: 1.4 },
    ],
    wet: 0.2,
  },
  // An action that did not go through: low and short, wooden.
  error: {
    notes: [
      { at: 0, n: 5, length: 0.16, gain: 0.26, ratio: 1, index: 2, tap: 0.4 },
      { at: 0.12, n: 3, length: 0.26, gain: 0.24, ratio: 1, index: 2 },
    ],
    wet: 0.12,
  },
  // A plan waiting for a person: a question, two notes that go up and stay open.
  plan: {
    notes: [
      { at: 0, n: 11, length: 0.26, gain: 0.2, ratio: 2, index: 1.2 },
      { at: 0.16, n: 14, length: 0.5, gain: 0.2, ratio: 2, index: 1.2 },
    ],
    wet: 0.3,
  },
  // The tremble dance: a low note that wavers.
  tremble: { notes: [{ at: 0, n: 1, length: 0.5, gain: 0.34, ratio: 1, index: 1.6, wobble: 38 }], wet: 0.2 },
  // An alarm: three falling bell notes, louder and longer than anything else, never harsh.
  alarm: {
    notes: [
      { at: 0, n: 13, length: 0.34, gain: 0.34, ratio: 3.5, index: 2.2, tap: 0.3 },
      { at: 0.22, n: 11, length: 0.34, gain: 0.34, ratio: 3.5, index: 2.2 },
      { at: 0.44, n: 8, length: 0.7, gain: 0.36, ratio: 3.5, index: 2.4 },
    ],
    wet: 0.28,
  },
  // A threat lifted: the alarm's last note resolved upward to the root.
  resolve: {
    notes: [
      { at: 0, n: 11, length: 0.3, gain: 0.22, ratio: 2, index: 1.2 },
      { at: 0.2, n: 15, length: 0.8, gain: 0.24, ratio: 2, index: 1.2 },
    ],
    wet: 0.35,
  },
  // An update wave: three soft rising steps, one per wave.
  wave: {
    notes: [
      { at: 0, n: 12, length: 0.3, gain: 0.1, ratio: 2, index: 0.8 },
      { at: 0.26, n: 13, length: 0.3, gain: 0.1, ratio: 2, index: 0.8 },
      { at: 0.52, n: 14, length: 0.5, gain: 0.12, ratio: 2, index: 0.8 },
    ],
    wet: 0.3,
  },
  // The console found the hive: an open chord that swells in.
  boot: {
    notes: [
      { at: 0, n: 0, length: 1.4, gain: 0.14, ratio: 1, index: 0.6 },
      { at: 0.09, n: 3, length: 1.3, gain: 0.12, ratio: 2, index: 0.8 },
      { at: 0.18, n: 7, length: 1.2, gain: 0.12, ratio: 2, index: 1 },
      { at: 0.3, n: 10, length: 1.2, gain: 0.1, ratio: 2, index: 1.2 },
    ],
    wet: 0.4,
  },
  // The hive is born: a low drone, a fifth over it, then the queen's bell.
  birth: {
    notes: [
      { at: 0, n: -5, length: 2.4, gain: 0.26, ratio: 1, index: 0.5 },
      { at: 0.6, n: -2, length: 1.8, gain: 0.2, ratio: 1, index: 0.6 },
      { at: 2.0, n: 10, length: 1.6, gain: 0.3, ratio: 3.5, index: 1.6 },
    ],
    wet: 0.45,
  },
}

type Engine = { audio: AudioContext; bus: GainNode; send: GainNode; noise: AudioBuffer }

let engine: Engine | null = null
const lastPlayed = new Map<SoundName, number>()

/** A small room: a second of decaying stereo noise, darker as it fades. */
const roomImpulse = (audio: AudioContext) => {
  const seconds = 1.1
  const length = Math.floor(audio.sampleRate * seconds)
  const impulse = audio.createBuffer(2, length, audio.sampleRate)
  for (let channel = 0; channel < 2; channel += 1) {
    const data = impulse.getChannelData(channel)
    let low = 0
    for (let i = 0; i < length; i += 1) {
      const t = i / length
      // A one-pole low-pass that closes over time: the tail loses its highs, as a real room does.
      const k = 0.55 - t * 0.45
      low += (Math.random() * 2 - 1 - low) * k
      data[i] = low * (1 - t) ** 2.6 * (i < audio.sampleRate * 0.008 ? i / (audio.sampleRate * 0.008) : 1)
    }
  }
  return impulse
}

const makeEngine = (): Engine | null => {
  if (typeof AudioContext === 'undefined') return null
  const audio = new AudioContext({ latencyHint: 'interactive' })
  const compressor = audio.createDynamicsCompressor()
  compressor.threshold.value = -20
  compressor.knee.value = 12
  compressor.ratio.value = 3
  compressor.attack.value = 0.003
  compressor.release.value = 0.2
  // A gentle shelf takes the edge off the top, so even the brightest bell stays easy on the ear.
  const soften = audio.createBiquadFilter()
  soften.type = 'highshelf'
  soften.frequency.value = 6000
  soften.gain.value = -6
  const master = audio.createGain()
  master.gain.value = 1
  soften.connect(compressor).connect(master).connect(audio.destination)

  const bus = audio.createGain()
  bus.connect(soften)
  const reverb = audio.createConvolver()
  reverb.buffer = roomImpulse(audio)
  const send = audio.createGain()
  send.gain.value = 1
  send.connect(reverb).connect(soften)

  const noise = audio.createBuffer(1, Math.floor(audio.sampleRate * 0.5), audio.sampleRate)
  const data = noise.getChannelData(0)
  for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1
  return { audio, bus, send, noise }
}

/** Browsers start audio only after a gesture: the engine is made on the first click or key. */
const unlock = () => {
  engine ??= makeEngine()
  void engine?.audio.resume()
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', unlock, { once: true, capture: true })
  window.addEventListener('keydown', unlock, { once: true, capture: true })
}

/** One glass-mallet note into the dry bus and the room. */
const strike = ({ audio, bus, send, noise }: Engine, note: Note, start: number, level: number, wet: number) => {
  const t = start + note.at
  const frequency = step(note.n)
  const peak = level * (note.gain ?? 0.2)
  const end = t + note.length

  const carrier = audio.createOscillator()
  carrier.type = 'sine'
  const modulator = audio.createOscillator()
  modulator.type = 'sine'
  const depth = audio.createGain()
  const ratio = note.ratio ?? 2
  modulator.frequency.value = frequency * ratio
  // The brightness: deep modulation at the strike, gone within a few tens of milliseconds.
  const index = (note.index ?? 1) * frequency
  depth.gain.setValueAtTime(index, t)
  depth.gain.exponentialRampToValueAtTime(Math.max(1, index * 0.08), t + Math.min(0.09, note.length * 0.6))
  modulator.connect(depth).connect(carrier.frequency)

  if (note.glide) {
    carrier.frequency.setValueAtTime(step(note.n + note.glide), t)
    carrier.frequency.exponentialRampToValueAtTime(frequency, t + 0.06)
  } else carrier.frequency.setValueAtTime(frequency, t)

  if (note.wobble) {
    const lfo = audio.createOscillator()
    const lfoDepth = audio.createGain()
    lfo.frequency.value = 7
    lfoDepth.gain.value = note.wobble
    lfo.connect(lfoDepth).connect(carrier.detune)
    lfo.start(t)
    lfo.stop(end + 0.1)
  }

  const amp = audio.createGain()
  amp.gain.setValueAtTime(0.0001, t)
  amp.gain.exponentialRampToValueAtTime(peak, t + 0.004)
  amp.gain.exponentialRampToValueAtTime(peak * 0.35, t + Math.min(0.12, note.length * 0.4))
  amp.gain.exponentialRampToValueAtTime(0.0001, end)

  // Higher notes a little to the right, lower to the left: a phrase gets width without moving around.
  const pan = audio.createStereoPanner()
  pan.pan.value = Math.max(-0.35, Math.min(0.35, (note.n - 10) * 0.035))

  carrier.connect(amp).connect(pan)
  pan.connect(bus)
  if (wet > 0) {
    const sendGain = audio.createGain()
    sendGain.gain.value = wet
    pan.connect(sendGain).connect(send)
  }
  carrier.start(t)
  modulator.start(t)
  carrier.stop(end + 0.05)
  modulator.stop(end + 0.05)

  if (note.tap) {
    const source = audio.createBufferSource()
    source.buffer = noise
    const band = audio.createBiquadFilter()
    band.type = 'bandpass'
    band.frequency.value = Math.min(9000, frequency * 4)
    band.Q.value = 1.2
    const tapGain = audio.createGain()
    tapGain.gain.setValueAtTime(level * note.tap * 0.5, t)
    tapGain.gain.exponentialRampToValueAtTime(0.0001, t + 0.012)
    source.connect(band).connect(tapGain).connect(bus)
    source.start(t, Math.random() * 0.4)
    source.stop(t + 0.02)
  }
}

/** Filtered noise sweeping between two frequencies: air moving as a panel opens or closes. */
const swish = ({ audio, bus, noise }: Engine, sweep: Swish, start: number, level: number) => {
  const t = start + sweep.at
  const source = audio.createBufferSource()
  source.buffer = noise
  const band = audio.createBiquadFilter()
  band.type = 'bandpass'
  band.Q.value = 0.9
  band.frequency.setValueAtTime(sweep.from, t)
  band.frequency.exponentialRampToValueAtTime(sweep.to, t + sweep.length)
  const gain = audio.createGain()
  gain.gain.setValueAtTime(0.0001, t)
  gain.gain.exponentialRampToValueAtTime(level * sweep.gain, t + sweep.length * 0.45)
  gain.gain.exponentialRampToValueAtTime(0.0001, t + sweep.length)
  source.connect(band).connect(gain).connect(bus)
  source.start(t, Math.random() * 0.2)
  source.stop(t + sweep.length + 0.02)
}

export const playSound = (name: SoundName, force = false) => {
  const { sound } = useConsole.getState().prefs
  const group = GROUP[name]
  if (!force && !sound[group]) return
  if (!engine || sound.master <= 0) return
  if (group === 'ui' && document.hidden) return
  const now = performance.now()
  if (!force && now - (lastPlayed.get(name) ?? -Infinity) < (COOLDOWN[name] ?? DEFAULT_COOLDOWN)) return
  lastPlayed.set(name, now)
  if (engine.audio.state === 'suspended') void engine.audio.resume()

  const score = SCORES[name]
  const start = engine.audio.currentTime + 0.005
  // The overall level stays well under system sounds.
  const level = 0.5 * sound.master
  for (const note of score.notes) strike(engine, note, start, level, score.wet ?? 0.15)
  for (const sweep of score.swish ?? []) swish(engine, sweep, start, level)
}

/**
 * Interface sounds without wiring every button: one listener hears presses on anything that can be pressed.
 * Switches, tabs and links that change the screen have their own sounds and are skipped here.
 */
export const useInterfaceSounds = () => {
  useEffect(() => {
    const onPress = (event: PointerEvent) => {
      if (event.button !== 0) return
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>('button, [role="button"], [role="tab"], [role="option"], summary, .chip')
      if (!target || target.matches(':disabled, [aria-disabled="true"]')) return
      if (target.matches('[role="switch"], .nav-rail__link, .palette__item, .toggle, [data-sound="own"]')) return
      playSound(target.matches('[role="tab"]') ? 'tick' : 'click')
    }
    const onChange = (event: Event) => {
      const target = event.target as HTMLElement | null
      if (target?.matches('input[type="checkbox"]')) playSound((target as HTMLInputElement).checked ? 'toggleOn' : 'toggleOff')
      else if (target?.matches('select')) playSound('tick')
    }
    window.addEventListener('pointerdown', onPress, { capture: true, passive: true })
    window.addEventListener('change', onChange, { capture: true, passive: true })
    return () => {
      window.removeEventListener('pointerdown', onPress, { capture: true })
      window.removeEventListener('change', onChange, { capture: true })
    }
  }, [])
}

/**
 * The optional hum: a few detuned voices through a low-pass filter, on the same A as every other sound.
 * A little louder and denser at a peak, calmer at night, and slightly out of tune while cells tremble,
 * so the state can be heard without looking.
 */
export const useHum = () => {
  const on = useConsole((state) => state.prefs.sound.hum && state.prefs.sound.master > 0)
  useEffect(() => {
    if (!on) return
    unlock()
    if (!engine) return
    const { audio, bus } = engine
    const filter = audio.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.value = 380
    filter.Q.value = 0.4
    const out = audio.createGain()
    out.gain.value = 0
    filter.connect(out).connect(bus)
    const voices = [1, 1.5, 2.003, 3.01].map((multiple, index) => {
      const osc = audio.createOscillator()
      osc.type = index === 0 ? 'triangle' : 'sine'
      osc.frequency.value = (BASE / 2) * multiple
      const gain = audio.createGain()
      gain.gain.value = index === 3 ? 0.25 : 1
      osc.connect(gain).connect(filter)
      osc.start()
      return { osc }
    })
    // A slow breath in the level, so the hum is alive rather than a tone left on.
    const breath = audio.createOscillator()
    const breathDepth = audio.createGain()
    breath.frequency.value = 0.09
    breathDepth.gain.value = 0.004
    breath.connect(breathDepth).connect(out.gain)
    breath.start()
    const update = () => {
      const { cells } = useHiveStore.getState()
      const list = Object.values(cells)
      const load = list.length ? list.reduce((sum, cell) => sum + cell.load, 0) / list.length : 0
      const trembling = list.filter((cell) => cell.trembling).length
      const master = useConsole.getState().prefs.sound.master
      out.gain.setTargetAtTime(0.03 * master * (0.5 + load), audio.currentTime, 1.5)
      filter.frequency.setTargetAtTime(300 + load * 500, audio.currentTime, 1.5)
      voices.forEach(({ osc }, index) => osc.detune.setTargetAtTime(index * Math.min(30, trembling * 6), audio.currentTime, 0.8))
    }
    update()
    const timer = window.setInterval(update, 1000)
    return () => {
      window.clearInterval(timer)
      out.gain.setTargetAtTime(0, audio.currentTime, 0.3)
      window.setTimeout(() => {
        voices.forEach(({ osc }) => osc.stop())
        breath.stop()
      }, 1200)
    }
  }, [on])
}

/**
 * Sounds for the hive's own moments: a plan waiting for a person, a threat lifted, the first contact with
 * the hive, another screen, a cell picked on the sphere.
 */
export const useHiveSounds = () => {
  useEffect(() => {
    let lastPlanAsk = 0
    let greeted = false
    return useHiveStore.subscribe((state, previous) => {
      const waiting = state.hive.plan?.checks.some((check) => check.key === 'human' && check.state === 'running')
      const was = previous.hive.plan?.checks.some((check) => check.key === 'human' && check.state === 'running')
      // A plan asking for a person sounds at most once in ten minutes.
      if (waiting && !was && performance.now() - lastPlanAsk > 600_000) {
        lastPlanAsk = performance.now()
        playSound('plan')
      }
      if (previous.hive.threat > 0 && state.hive.threat === 0) playSound('resolve')
      if (!greeted && state.connection === 'live' && previous.connection !== 'live') {
        greeted = true
        playSound('boot')
      }
      if (state.screen !== previous.screen) playSound('nav')
      if (state.selectedId && state.selectedId !== previous.selectedId) playSound('select')
      else if (!state.selectedId && previous.selectedId) playSound('close')
    })
  }, [])
}
