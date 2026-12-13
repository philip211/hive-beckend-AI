import { create } from 'zustand'

/**
 * State of the console around the hive: overlays, notifications, the person's preferences and the
 * first-run path. The hive itself lives in hiveStore; nothing here comes from the stream.
 */

export type ToastTone = 'info' | 'ok' | 'warn' | 'alarm'
export type Toast = {
  id: number
  tone: ToastTone
  text: string
  /** Undo for a reversible action, offered for five seconds. */
  undo?: () => void
  /** Alarms stay until closed; the rest leave after five seconds unless hovered. */
  sticky: boolean
}

/** A class C action asks for this: what changes, what cannot come back, the snapshot taken, the name to type. */
export type Irreversible = {
  title: string
  changes: string
  lost: string
  snapshot: string
  /** The person types this to unlock the red button. */
  name: string
  action: string
  onConfirm: () => void
}

export type Autonomy = 'careful' | 'balanced' | 'independent'
export type Density = 'normal' | 'compact'

export type Prefs = {
  density: Density
  /** 100 to 150, percent of the interface type size. */
  fontScale: number
  /** Off: no flights, pulses or sphere rotation, whatever the system says. */
  motion: boolean
  /** 2D comb instead of the sphere by default. */
  flat: boolean
  /** Developer mode shows ids, raw JSON and the code behind each action. */
  developer: boolean
  sound: { master: number; ui: boolean; events: boolean; alarms: boolean; hum: boolean }
  notify: { telegram: boolean; email: boolean; browser: boolean; quietFrom: string; quietTo: string }
  /** Which sound set the stored choices were made for; see migratePrefs. */
  soundSet?: number
}

/** What the first-run path has settled. Demo only: nothing here reaches a server. */
export type Setup = {
  admin: { name: string; email: string; method: 'passkey' | 'password' } | null
  hive: { name: string; timezone: string; language: string } | null
  backups: { provider: string; bucket: string; verified: boolean; keySaved: boolean; skipped: boolean } | null
  queen: { hasKey: boolean; autonomy: Autonomy; window: string } | null
  born: boolean
  connected: string[]
}

const PREFS_KEY = 'hive.console.prefs'
const SETUP_KEY = 'hive.console.setup'

export const DEFAULT_PREFS: Prefs = {
  density: 'normal',
  fontScale: 100,
  motion: true,
  flat: false,
  developer: false,
  // The interface, its events and alarms sound out of the box, quietly; the hum is the person's choice.
  sound: { master: 0.45, ui: true, events: true, alarms: true, hum: false },
  notify: { telegram: false, email: true, browser: true, quietFrom: '23:00', quietTo: '08:00' },
  soundSet: 2,
}

/**
 * Sound set 2 (the glass mallet) is on by default. Choices saved before it came with the old defaults
 * (interface and events off), not with a decision, so they move to the new ones once; volume and alarms stay.
 */
export const migratePrefs = (stored: Partial<Prefs> | null): Prefs => {
  const prefs = { ...DEFAULT_PREFS, ...stored }
  if (!stored || (stored.soundSet ?? 1) >= 2) return prefs
  return { ...prefs, sound: { ...DEFAULT_PREFS.sound, ...stored.sound, ui: true, events: true }, soundSet: 2 }
}

export const EMPTY_SETUP: Setup = { admin: null, hive: null, backups: null, queen: null, born: false, connected: [] }

const load = <Value>(key: string, fallback: Value): Value => {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    return raw ? { ...fallback, ...JSON.parse(raw) } : fallback
  } catch {
    return fallback
  }
}

const save = (key: string, value: unknown) => {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value))
  } catch {
    // Private mode or a full disk: the setting lasts until the tab closes.
  }
}

type ConsoleStore = {
  paletteOpen: boolean
  /** The palette became a conversation with the queen; the text is the first question. */
  dialog: { open: boolean; question: string; context: string | null }
  hotkeysOpen: boolean
  toasts: Toast[]
  irreversible: Irreversible | null
  prefs: Prefs
  setup: Setup
  /** Panel widths and other layout the person dragged, kept between sessions. */
  layout: Record<string, number>
  /** The last time a field changed, by field id: the «Сохранено» mark next to it. */
  savedAt: Record<string, number>

  openPalette: (open: boolean) => void
  askQueen: (question: string, context?: string | null) => void
  closeDialog: () => void
  setHotkeysOpen: (open: boolean) => void
  notify: (toast: Omit<Toast, 'id' | 'sticky'> & { sticky?: boolean }) => void
  dismiss: (id: number) => void
  confirmIrreversible: (request: Irreversible | null) => void
  setPrefs: (change: Partial<Prefs>, field?: string) => void
  setSetup: (change: Partial<Setup>) => void
  resetSetup: () => void
  setLayout: (key: string, value: number) => void
}

let toastId = 0

export const useConsole = create<ConsoleStore>()((set, get) => ({
  paletteOpen: false,
  dialog: { open: false, question: '', context: null },
  hotkeysOpen: false,
  toasts: [],
  irreversible: null,
  prefs: migratePrefs(load<Partial<Prefs> | null>(PREFS_KEY, null)),
  setup: load(SETUP_KEY, EMPTY_SETUP),
  layout: load('hive.console.layout', {} as Record<string, number>),
  savedAt: {},

  openPalette: (paletteOpen) => set({ paletteOpen }),
  askQueen: (question, context = null) => set({ paletteOpen: false, dialog: { open: true, question, context } }),
  closeDialog: () => set((state) => ({ dialog: { ...state.dialog, open: false } })),
  setHotkeysOpen: (hotkeysOpen) => set({ hotkeysOpen }),
  notify: ({ sticky, ...toast }) =>
    set((state) => {
      const next: Toast = { ...toast, id: ++toastId, sticky: sticky ?? toast.tone === 'alarm' }
      // Never more than three at once: the oldest calm one makes room.
      const kept = [...state.toasts, next]
      while (kept.length > 3) {
        const calm = kept.findIndex((item) => !item.sticky)
        kept.splice(calm === -1 ? 0 : calm, 1)
      }
      return { toasts: kept }
    }),
  dismiss: (id) => set((state) => ({ toasts: state.toasts.filter((toast) => toast.id !== id) })),
  confirmIrreversible: (irreversible) => set({ irreversible }),
  setPrefs: (change, field) => {
    const prefs = { ...get().prefs, ...change }
    save(PREFS_KEY, prefs)
    set((state) => ({ prefs, savedAt: field ? { ...state.savedAt, [field]: Date.now() } : state.savedAt }))
  },
  setSetup: (change) => {
    const setup = { ...get().setup, ...change }
    save(SETUP_KEY, setup)
    set({ setup })
  },
  resetSetup: () => {
    save(SETUP_KEY, EMPTY_SETUP)
    set({ setup: EMPTY_SETUP })
  },
  setLayout: (key, value) => {
    const layout = { ...get().layout, [key]: value }
    save('hive.console.layout', layout)
    set({ layout })
  },
}))
