import { Canvas } from '@react-three/fiber'
import { useEffect } from 'react'
import { Atmosphere } from './hive/Atmosphere'
import { CameraRig } from './hive/CameraRig'
import { DanceArcs } from './hive/DanceArcs'
import { HiveSphere } from './hive/HiveSphere'
import { HoloBase } from './hive/HoloBase'
import { HygieneScan } from './hive/HygieneScan'
import { PostEffects } from './hive/PostEffects'
import { QueenCore } from './hive/QueenCore'
import { SelectionMarker } from './hive/SelectionMarker'
import { Swarm } from './hive/Swarm'
import { SAMPLE_MS, sampleHistory } from './state/history'
import { useHiveStore } from './state/hiveStore'
import { useHiveStream } from './stream/useHiveStream'
import { LayerMixer } from './hive/sceneLayers'
import { Hud } from './ui/Hud'
import { useScreenRouting } from './ui/ScreenNav'

/** Escape steps back: from a cell to its group, from a group to the whole hive. */
const useEscapeToStepBack = () => {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') useHiveStore.getState().back()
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

export const App = () => {
  useHiveStream()
  useEscapeToStepBack()
  useHistorySampler()
  useScreenRouting()
  const select = useHiveStore((state) => state.select)

  return (
    <div className="app">
      <Canvas
        className="scene"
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
        <HiveSphere />
        <DanceArcs />
        <HygieneScan />
        <Swarm />
        <SelectionMarker />
        <CameraRig />
        <PostEffects />
      </Canvas>
      <Hud />
    </div>
  )
}
