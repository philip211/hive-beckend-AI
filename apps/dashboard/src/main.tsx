import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import '@fontsource-variable/jura'
import '@fontsource/ibm-plex-sans/400.css'
import '@fontsource/ibm-plex-sans/500.css'
import '@fontsource/ibm-plex-sans/600.css'
import './styles.css'
import { scanState } from './hive/layout'
import { useHiveStore } from './state/hiveStore'

// Dev only: lets you poke the hive from the console, e.g. hive.getState().applyMessage({...}).
if (import.meta.env.DEV) Object.assign(window, { hive: useHiveStore, scan: scanState })

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
