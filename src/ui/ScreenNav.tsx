import { useEffect } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useHiveStore } from '../state/hiveStore'
import { hashOf, parseHash, SCREENS } from '../state/screens'

/**
 * Keeps the screen in the address (#/mechanisms/9), so a screen can be shared and the back button
 * steps between screens, and lets the keys 1 to 4 switch screens.
 */
export const useScreenRouting = () => {
  useEffect(() => {
    const fromHash = () => {
      const { screen, mechanism } = parseHash(window.location.hash)
      const state = useHiveStore.getState()
      if (state.screen !== screen || (screen === 'mechanisms' && state.mechanismPin !== mechanism)) state.setScreen(screen, mechanism)
    }
    fromHash()
    window.addEventListener('hashchange', fromHash)
    window.addEventListener('popstate', fromHash)

    const unsubscribe = useHiveStore.subscribe((state, previous) => {
      if (state.screen === previous.screen && state.mechanismPin === previous.mechanismPin) return
      const hash = hashOf(state.screen, state.mechanismPin)
      if (window.location.hash === hash) return
      // A new screen is a step the back button returns from; another mechanism on the same screen is not.
      if (state.screen !== previous.screen) window.history.pushState(null, '', hash)
      else window.history.replaceState(null, '', hash)
    })

    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
      if ((event.target as HTMLElement | null)?.closest?.('input, textarea, select')) return
      const screen = SCREENS[Number(event.key) - 1]
      if (screen) useHiveStore.getState().setScreen(screen.id)
    }
    window.addEventListener('keydown', onKey)

    return () => {
      window.removeEventListener('hashchange', fromHash)
      window.removeEventListener('popstate', fromHash)
      window.removeEventListener('keydown', onKey)
      unsubscribe()
    }
  }, [])
}

/** The four screens, at the top centre, with the question the current one answers. */
export const ScreenNav = () => {
  const { screen, setScreen } = useHiveStore(useShallow((state) => ({ screen: state.screen, setScreen: state.setScreen })))
  const current = SCREENS.find((item) => item.id === screen)

  return (
    <nav className="screens" aria-label="Экраны">
      <ul className="screens__tabs">
        {SCREENS.map((item, index) => (
          <li key={item.id}>
            <button
              type="button"
              aria-current={item.id === screen ? 'page' : undefined}
              title={`${item.question} (клавиша ${index + 1})`}
              onClick={() => setScreen(item.id)}
            >
              {item.label}
            </button>
          </li>
        ))}
      </ul>
      <p className="screens__question">{current?.question}</p>
    </nav>
  )
}
