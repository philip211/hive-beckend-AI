import { OrbitControls } from '@react-three/drei'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import { Vector3 } from 'three'
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib'
import { useHiveStore } from '../state/hiveStore'
import { useReducedMotion } from '../ui/useReducedMotion'
import { SPHERE_RADIUS, sphereLayout, swarmLayout } from './layout'

/** Share of the screen's tighter side the hive should fill when at rest. */
const FILL_LANDSCAPE = 0.6
const FILL_PORTRAIT = 0.74
const FOCUS_ZOOM = 0.82
const INTRO_ZOOM = 1.8
/** While a swarm is out, the view widens and shifts so both hives fit. */
const SWARM_ZOOM = 0.38
const SWARM_SHIFT = 0.38
/**
 * Where the camera aims. On wide screens a little below the hive's centre, so the projector plate
 * fits too; on phones above it, so the hive sits under the figures at the top of the screen.
 */
const AIM_LANDSCAPE = new Vector3(0, -0.8, 0)
const AIM_PORTRAIT = new Vector3(0, 0.55, 0)

/** Camera distance at which the sphere fills the given share of the view. */
const fitDistance = (fovDegrees: number, aspect: number) => {
  const fill = aspect < 1 ? FILL_PORTRAIT : FILL_LANDSCAPE
  const visibleHeightPerUnit = 2 * Math.tan((fovDegrees * Math.PI) / 360)
  return (SPHERE_RADIUS * 2.08) / (fill * visibleHeightPerUnit * Math.min(1, aspect))
}

type Flight = { from: Vector3; to: Vector3; fromDistance: number; toDistance: number; t: number; duration: number }

const easeInOutCubic = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2)
const easeOutQuint = (t: number) => 1 - Math.pow(1 - t, 5)
const smoothstep = (t: number) => t * t * (3 - 2 * t)

/** Spherical interpolation between two unit vectors. */
const slerpDirection = (from: Vector3, to: Vector3, t: number) => {
  const dot = Math.min(1, Math.max(-1, from.dot(to)))
  const angle = Math.acos(dot)
  if (angle < 1e-4) return to.clone()
  const sin = Math.sin(angle)
  return from
    .clone()
    .multiplyScalar(Math.sin((1 - t) * angle) / sin)
    .add(to.clone().multiplyScalar(Math.sin(t * angle) / sin))
}

/**
 * Orbit camera with choreographed moves: a dolly-in when the hive first assembles,
 * a flight to whichever cell gets selected, and a wider view while a swarm is out.
 * Dragging interrupts a flight; the swarm framing eases in and out underneath it.
 */
export const CameraRig = () => {
  const camera = useThree((state) => state.camera)
  const aspect = useThree((state) => state.size.width / state.size.height)
  const fov = 'fov' in camera ? (camera.fov as number) : 42
  const rest = useRef(fitDistance(fov, aspect))
  rest.current = fitDistance(fov, aspect)
  const portrait = useRef(aspect < 1)
  portrait.current = aspect < 1
  const aim = aspect < 1 ? AIM_PORTRAIT : AIM_LANDSCAPE
  const controls = useRef<OrbitControlsImpl>(null)
  const flight = useRef<Flight | null>(null)
  const reducedMotion = useReducedMotion()
  const hasSelection = useHiveStore((state) => state.selectedId !== null)
  const hasSwarm = useHiveStore((state) => state.hive.swarm !== null)
  const swarmView = useRef({ blend: 0, factor: 1, anchor: new Vector3() })

  const target = () => controls.current?.target ?? aim.clone()

  const flyTo = (direction: Vector3, distance: number, duration: number) => {
    flight.current = {
      from: camera.position.clone().sub(target()).normalize(),
      to: direction.clone().normalize(),
      fromDistance: camera.position.distanceTo(target()),
      toDistance: distance,
      t: 0,
      duration: reducedMotion ? 0.001 : duration,
    }
  }

  // Intro: start far away, slightly above, and glide in while the cells assemble.
  useEffect(() => {
    if (reducedMotion) return
    camera.position.set(0, 0.5, 1).normalize().multiplyScalar(rest.current * INTRO_ZOOM)
    flyTo(new Vector3(0.35, 0.42, 1), rest.current, 3.2)
    // Only on mount.
  }, [])

  useEffect(
    () =>
      useHiveStore.subscribe((state, previous) => {
        // Opening a group, or stepping back to it from one of its cells, turns the hive to face its district.
        const groupOpened = state.pinnedGroup !== previous.pinnedGroup || previous.selectedId !== null
        if (state.pinnedGroup && groupOpened && !state.selectedId) {
          const district = new Vector3()
          state.order.forEach((id, slot) => {
            if (state.cells[id]?.group === state.pinnedGroup) district.add(sphereLayout.centers[slot] ?? new Vector3())
          })
          if (district.lengthSq() > 1e-6) flyTo(district, rest.current, 1.3)
          return
        }
        if (state.selectedId === previous.selectedId) return
        if (!state.selectedId) {
          flyTo(camera.position.clone().sub(target()), rest.current * swarmView.current.factor, 1.1)
          return
        }
        const center = sphereLayout.centers[state.order.indexOf(state.selectedId)]
        // On portrait screens the details sheet covers the lower half, so look from below
        // and the cell settles in the upper part of the screen.
        const lift = portrait.current ? -0.45 : 0
        if (center) flyTo(center.clone().add(new Vector3(0, lift, 0)), rest.current * FOCUS_ZOOM, 1.2)
      }),
    [reducedMotion],
  )

  useFrame((_, delta) => {
    frameSwarm(delta)
    const current = flight.current
    if (!current) return
    current.t = Math.min(1, current.t + delta / current.duration)
    const isIntro = current.fromDistance > rest.current * (INTRO_ZOOM - 0.1)
    const k = isIntro ? easeOutQuint(current.t) : easeInOutCubic(current.t)
    const direction = slerpDirection(current.from, current.to, k)
    const center = target()
    camera.position.copy(direction.multiplyScalar(current.fromDistance + (current.toDistance - current.fromDistance) * k).add(center))
    camera.lookAt(center)
    controls.current?.update()
    if (current.t >= 1) flight.current = null
  })

  /** Eases the orbit target towards the daughter hive and pulls back, keeping the user's own zoom. */
  const frameSwarm = (delta: number) => {
    const view = swarmView.current
    const orbit = controls.current
    if (!orbit) return
    if (swarmLayout.anchor) view.anchor.copy(swarmLayout.anchor)
    const want = useHiveStore.getState().hive.swarm ? 1 : 0
    if (Math.abs(want - view.blend) < 1e-4) return
    view.blend = reducedMotion ? want : view.blend + (want - view.blend) * (1 - Math.exp(-delta * 1.1))
    const k = smoothstep(view.blend)
    const factor = 1 + SWARM_ZOOM * k
    const offset = camera.position.clone().sub(orbit.target).multiplyScalar(factor / view.factor)
    orbit.target.copy(view.anchor).multiplyScalar(SWARM_SHIFT * k).add(portrait.current ? AIM_PORTRAIT : AIM_LANDSCAPE)
    camera.position.copy(orbit.target).add(offset)
    view.factor = factor
    orbit.update()
  }

  return (
    <OrbitControls
      ref={controls}
      makeDefault
      target={[aim.x, aim.y, aim.z]}
      enablePan={false}
      enableDamping
      dampingFactor={0.06}
      rotateSpeed={0.55}
      zoomSpeed={0.6}
      minDistance={SPHERE_RADIUS * 1.7}
      maxDistance={rest.current * INTRO_ZOOM}
      autoRotate={!hasSelection && !hasSwarm && !reducedMotion}
      autoRotateSpeed={0.25}
      onStart={() => {
        flight.current = null
      }}
    />
  )
}
