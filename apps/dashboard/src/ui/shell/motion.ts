import type { CSSProperties } from 'react'
import { flushSync } from 'react-dom'
import { useConsole } from '../../state/console'
import { useHiveStore } from '../../state/hiveStore'
import { isSphereScreen, SCREENS, type Screen } from '../../state/screens'
import { prefersReducedMotion } from '../useReducedMotion'

/**
 * The console's motion that is not one component's own:
 * - screens change through a View Transition: the old screen lifts away and blurs out while the new one
 *   settles in from the direction of travel (down the menu: from below; up: from above). The navigation and
 *   the status bar are named apart, so they stay put while the work area changes under them;
 * - surfaces light up softly under the pointer (the spotlight in console.css reads --mx and --my);
 * - range sliders fill up to their thumb.
 * Off with the console's own motion setting and with the system's «reduce motion».
 *
 * Between two screens drawn over the sphere there is no page transition: the sphere stays, the scene
 * re-lights its own layers and the HUD panes arrive by themselves (screen-in), so blurring the whole view
 * would only fight the scene. Into or out of the sphere the transition snapshots the WebGL canvas, which
 * is cheap on a GPU but takes seconds where the scene already renders slowly (software rendering, a weak
 * laptop); there the screen changes at once.
 */

type ViewTransition = { finished: Promise<void>; ready: Promise<void>; updateCallbackDone: Promise<void> }
type WithTransitions = Document & { startViewTransition?: (update: () => void) => ViewTransition }

const motionOn = () => useConsole.getState().prefs.motion && !prefersReducedMotion()

/** Position in the menu, for the direction a screen arrives from. */
const order = (screen: Screen) => SCREENS.findIndex((item) => item.id === screen)

let armed = false
let running = false

/** Average time between frames while the scene renders, ms. A frame of 1/30 s or slower counts as a slow scene. */
let framePace = 16
const SLOW_FRAME_MS = 34

/** Watches the frame rate only while the sphere is on screen: elsewhere the scene is paused and costs nothing. */
const watchFramePace = () => {
  let frame = 0
  let last = 0
  const tick = (now: number) => {
    if (last) framePace = framePace * 0.9 + Math.min(now - last, 250) * 0.1
    last = now
    frame = requestAnimationFrame(tick)
  }
  const follow = (screen: Screen) => {
    const sphere = isSphereScreen(screen)
    if (sphere && !frame) {
      last = 0
      frame = requestAnimationFrame(tick)
    } else if (!sphere && frame) {
      cancelAnimationFrame(frame)
      frame = 0
    }
  }
  follow(useHiveStore.getState().screen)
  useHiveStore.subscribe((state, previous) => {
    if (state.screen !== previous.screen) follow(state.screen)
  })
}

/** Whether a change between these screens gets a page transition. */
const worthTransition = (from: Screen, target: Screen) => {
  const fromSphere = isSphereScreen(from)
  const toSphere = isSphereScreen(target)
  if (fromSphere && toSphere) return false
  const sceneShown = (fromSphere || toSphere) && !useConsole.getState().prefs.flat
  return !sceneShown || framePace < SLOW_FRAME_MS
}

/** Runs a screen change inside a view transition, when there is one to make and the browser can. */
const transition = (target: Screen, change: () => void) => {
  const doc = document as WithTransitions
  const from = useHiveStore.getState().screen
  if (!armed || running || from === target || !doc.startViewTransition || !motionOn() || document.hidden || !worthTransition(from, target)) {
    change()
    return
  }
  const root = document.documentElement
  root.dataset.travel = order(target) >= order(from) ? 'down' : 'up'
  running = true
  // The update must reach the DOM inside the callback, so React renders it at once.
  const view = doc.startViewTransition(() => flushSync(change))
  // A skipped or timed-out transition is not an error: the screen has changed either way, just without motion.
  const ignore = () => undefined
  view.ready.catch(ignore)
  view.updateCallbackDone.catch(ignore)
  view.finished.catch(ignore).finally(() => {
    running = false
    delete root.dataset.travel
  })
}

/** Wraps the store's screen-changing actions once, at start-up. */
export const installScreenTransitions = () => {
  const { setScreen, openGroup } = useHiveStore.getState()
  useHiveStore.setState({
    setScreen: (screen, mechanism, param) => transition(screen, () => setScreen(screen, mechanism, param)),
    openGroup: (group) => transition('groups', () => openGroup(group)),
  })
  watchFramePace()
  // The first screen comes from the address while the console is still assembling: no transition for it.
  window.setTimeout(() => {
    armed = true
  }, 900)
}

const SURFACES = '.panel, .tile, .readout, .apiary__hive, .tile-choice'

/** One passive listener, once a frame at most: the spotlight follows the pointer over every surface under it. */
export const installSpotlight = () => {
  let frame = 0
  let last: PointerEvent | null = null
  const paint = () => {
    frame = 0
    if (!last || !motionOn()) return
    let surface = (last.target as Element | null)?.closest?.(SURFACES) as HTMLElement | null
    // Nested surfaces (a tile in a panel) both follow, so the light never stops at an inner edge.
    for (let depth = 0; surface && depth < 3; depth += 1) {
      const box = surface.getBoundingClientRect()
      surface.style.setProperty('--mx', `${last.clientX - box.left}px`)
      surface.style.setProperty('--my', `${last.clientY - box.top}px`)
      surface = surface.parentElement?.closest(SURFACES) as HTMLElement | null
    }
  }
  window.addEventListener(
    'pointermove',
    (event) => {
      if (event.pointerType !== 'mouse') return
      last = event
      if (!frame) frame = requestAnimationFrame(paint)
    },
    { passive: true },
  )
}

/** The share of a slider's range up to its value, for the lit part of the track. */
export const rangeFill = (value: number, min: number, max: number) => ({ '--value': max > min ? (value - min) / (max - min) : 0 }) as CSSProperties
