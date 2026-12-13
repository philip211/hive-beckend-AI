import { useEffect } from 'react'
import { useConsole } from '../state/console'
import { useHiveStore } from '../state/hiveStore'
import { hashOf, parseHash, SCREENS, type Screen } from '../state/screens'

const isTyping = (target: EventTarget | null) => !!(target as HTMLElement | null)?.closest?.('input, textarea, select, [contenteditable="true"]')

/** The address of what is on screen: a group and a cell live under #/groups, everything else in param. */
const currentHash = () => {
  const state = useHiveStore.getState()
  if (state.screen === 'groups') {
    const cell = state.selectedId ? state.cells[state.selectedId] : undefined
    const param = cell ? `${cell.group}/${cell.id}` : state.pinnedGroup
    return hashOf('groups', null, param)
  }
  return hashOf(state.screen, state.mechanismPin, state.param)
}

/** Opens a screen from anywhere: the navigation, the palette, a chord, a link in a panel. */
export const go = (screen: Screen, param: string | null = null) => useHiveStore.getState().setScreen(screen, undefined, param)

/**
 * Keeps the console in the address (#/groups/cache/cell-0508, #/projects/Мафия/evolution), so any
 * screen, cell or moment can be sent to a colleague and the back button steps between screens.
 * Keys: G then a letter opens a section, / or Ctrl+K the palette, ? the list of keys.
 */
export const useScreenRouting = () => {
  useEffect(() => {
    const fromHash = () => {
      const { screen, mechanism, param } = parseHash(window.location.hash)
      const state = useHiveStore.getState()
      if (screen === 'groups' && param) {
        const [group, cellId] = param.split('/')
        if (cellId && state.cells[cellId]) {
          if (state.selectedId !== cellId) state.select(cellId)
          return
        }
        if (state.screen !== 'groups' || state.pinnedGroup !== group || state.selectedId) state.openGroup(group)
        return
      }
      if (state.screen !== screen || state.param !== param || (screen === 'mechanisms' && state.mechanismPin !== mechanism)) {
        state.setScreen(screen, screen === 'mechanisms' ? mechanism : undefined, param)
      }
    }
    // Cells arrive with the first snapshot; a link to a cell waits for it.
    fromHash()
    const unsubscribeCells = useHiveStore.subscribe((state, previous) => {
      if (previous.order.length === 0 && state.order.length > 0) fromHash()
    })
    window.addEventListener('hashchange', fromHash)
    window.addEventListener('popstate', fromHash)

    const unsubscribe = useHiveStore.subscribe((state, previous) => {
      if (
        state.screen === previous.screen &&
        state.mechanismPin === previous.mechanismPin &&
        state.param === previous.param &&
        state.selectedId === previous.selectedId &&
        state.pinnedGroup === previous.pinnedGroup
      )
        return
      const hash = currentHash()
      if (window.location.hash === hash) return
      // A new screen is a step the back button returns from; another cell or tab on the same screen is not.
      if (state.screen !== previous.screen) window.history.pushState(null, '', hash)
      else window.history.replaceState(null, '', hash)
    })

    let chordUntil = 0
    const onKey = (event: KeyboardEvent) => {
      const console = useConsole.getState()
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        console.openPalette(!console.paletteOpen)
        return
      }
      if (event.altKey || event.ctrlKey || event.metaKey || isTyping(event.target)) return
      if (console.paletteOpen || console.irreversible) return
      if (event.key === '/') {
        event.preventDefault()
        console.openPalette(true)
        return
      }
      if (event.key === '?') {
        console.setHotkeysOpen(!console.hotkeysOpen)
        return
      }
      const key = event.key.toLowerCase()
      if (performance.now() < chordUntil) {
        chordUntil = 0
        const screen = SCREENS.find((item) => item.key === key)
        if (screen) {
          event.preventDefault()
          go(screen.id)
        }
        return
      }
      if (key === 'g' && !event.shiftKey) chordUntil = performance.now() + 1200
    }
    window.addEventListener('keydown', onKey)

    return () => {
      window.removeEventListener('hashchange', fromHash)
      window.removeEventListener('popstate', fromHash)
      window.removeEventListener('keydown', onKey)
      unsubscribe()
      unsubscribeCells()
    }
  }, [])
}
