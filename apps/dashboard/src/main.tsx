import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import '@fontsource-variable/onest/index.css'
import '@fontsource-variable/jetbrains-mono/index.css'
import './styles.css'
import './console.css'
import './motion.css'
import { scanState } from './hive/layout'
import { useConsole } from './state/console'
import { useHiveStore } from './state/hiveStore'
import { applyCssVariables } from './theme'
import { installScreenTransitions, installSpotlight } from './ui/shell/motion'

// Colours come from theme.ts, before the first paint.
applyCssVariables(document.documentElement)
installScreenTransitions()
installSpotlight()

// Dev only: lets you poke the hive from the console, e.g. hive.getState().applyMessage({...}),
// or the console around it, e.g. hiveConsole.getState().notify({ tone: 'ok', text: '…' }).
if (import.meta.env.DEV) Object.assign(window, { hive: useHiveStore, hiveConsole: useConsole, scan: scanState })

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
