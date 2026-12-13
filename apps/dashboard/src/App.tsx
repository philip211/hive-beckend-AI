import { Canvas } from '@react-three/fiber'
import { useEffect, useState } from 'react'
import { Atmosphere } from './hive/Atmosphere'
import { CameraRig } from './hive/CameraRig'
import { DanceArcs } from './hive/DanceArcs'
import { HiveSphere } from './hive/HiveSphere'
import { HoloBase } from './hive/HoloBase'
import { HygieneScan } from './hive/HygieneScan'
import { PostEffects } from './hive/PostEffects'
import { QueenCore } from './hive/QueenCore'
import { QueenPulses } from './hive/QueenPulses'
import { SelectionMarker } from './hive/SelectionMarker'
import { Swarm } from './hive/Swarm'
import { SAMPLE_MS, sampleHistory } from './state/history'
import { useHiveStore } from './state/hiveStore'
import { useHiveStream } from './stream/useHiveStream'
import { LayerMixer } from './hive/sceneLayers'
import { useConsole } from './state/console'
import { isSetupScreen, isSphereScreen } from './state/screens'
import { Hud } from './ui/Hud'
import { PageFor } from './ui/pages/pages'
import { useScreenRouting } from './ui/ScreenNav'
import { CommandPalette, HotkeysSheet, IrreversibleDialog, QueenDialog, Toasts, useEventToasts } from './ui/shell/Overlays'
import { MobileTabs, NavRail, OfflineBar, StatusBar, useDocumentTitle } from './ui/shell/Shell'
import { useHiveSounds, useHum, useInterfaceSounds } from './ui/shell/sound'
import { BootLoader } from './ui/shell/BootLoader'
import { FlatHive } from './hive/FlatHive'

/** Escape closes the topmost overlay first; otherwise it steps back: from a cell to its group, from a group to the hive. */
const useEscapeToStepBack = () => {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      const console = useConsole.getState()
      if (console.paletteOpen) return console.openPalette(false)
      if (console.irreversible) return console.confirmIrreversible(null)
      if (console.hotkeysOpen) return console.setHotkeysOpen(false)
      if (console.dialog.open) return console.closeDialog()
      useHiveStore.getState().back()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

/** Once a second, every cell and group leaves a sample in the history the inspector draws from. */
const useHistorySampler = () => {
  useEffect(() => {
    const timer = window.setInterval(() => sampleHistory(Object.values(useHiveStore.getState().cells)), SAMPLE_MS)
    return () => window.clearInterval(timer)
  }, [])
}

/** The interface's own preferences, as attributes the CSS reads: density, type size, motion. */
const usePrefsOnRoot = () => {
  const prefs = useConsole((state) => state.prefs)
  useEffect(() => {
    const root = document.documentElement
    root.dataset.density = prefs.density
    root.dataset.motion = prefs.motion ? 'on' : 'off'
    // The type scale multiplies by this (styles.css); a font-size on <html> would only reach unsized text.
    root.style.setProperty('--font-scale', String(prefs.fontScale / 100))
  }, [prefs.density, prefs.motion, prefs.fontScale])
}

export const App = () => {
  useHiveStream()
  useEscapeToStepBack()
  useHistorySampler()
  useScreenRouting()
  useEventToasts()
  useHiveSounds()
  useInterfaceSounds()
  useHum()
  useDocumentTitle()
  usePrefsOnRoot()
  const select = useHiveStore((state) => state.select)
  const screen = useHiveStore((state) => state.screen)
  const lost = useHiveStore((state) => state.connection === 'reconnecting')
  const sphere = isSphereScreen(screen)
  const setup = isSetupScreen(screen)
  // The flat hive is a setting. Opened flat, the console makes no WebGL context at all; once the scene
  // exists it is only paused and hidden, never unmounted: unmounting the R3F root mid-render crashes React.
  const flat = useConsole((state) => state.prefs.flat)
  const [sceneMade, setSceneMade] = useState(!flat)
  useEffect(() => {
    if (!flat) setSceneMade(true)
  }, [flat])
  const hudScreen = screen === 'overview' || screen === 'groups' || screen === 'journal' || screen === 'mechanisms'

  return (
    <div className="app" data-shell={setup ? 'setup' : 'console'} data-sphere={sphere} data-flat={flat} data-lost={lost}>
      <a className="skip-link" href="#main">
        К содержимому
      </a>
      {flat && sphere && !setup && <FlatHive />}
      {sceneMade && <Canvas
        className="scene"
        hidden={flat}
        // Behind a page the hive stops drawing: no GPU spent on something nobody sees.
        frameloop={sphere && !flat ? 'always' : 'never'}
        camera={{ position: [0, 0, 6.2], fov: 42, near: 0.1, far: 100 }}
        dpr={[1, 2]}
        gl={{ antialias: false, powerPreference: 'high-performance' }}
        onPointerMissed={() => select(null)}
        aria-label="Улей: сферу можно вращать, по соте можно кликнуть"
      >
        <LayerMixer />
        <Atmosphere />
        <HoloBase />
        <QueenCore />
        <QueenPulses />
        <HiveSphere />
        <DanceArcs />
        <HygieneScan />
        <Swarm />
        <SelectionMarker />
        <CameraRig />
        <PostEffects />
      </Canvas>}
      {!setup && <StatusBar />}
      {!setup && <NavRail />}
      {!setup && <OfflineBar />}
      {hudScreen && <Hud />}
      {!hudScreen && <PageFor screen={screen} />}
      {!setup && <MobileTabs />}
      <QueenDialog />
      <CommandPalette />
      <HotkeysSheet />
      <IrreversibleDialog />
      {/* The hive is not running yet on the first-run screens: its event toasts would only distract. */}
      {!setup && <Toasts />}
      {!setup && <BootLoader />}
    </div>
  )
}
