import { useFrame, type ThreeEvent } from '@react-three/fiber'
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react'
import { InstancedBufferAttribute, InstancedMesh, Vector3 } from 'three'
import { selectFocusedGroup, useHiveStore, type Ping } from '../state/hiveStore'
import type { HiveCell, RolloutStage } from '@hive/contracts'
import { useReducedMotion } from '../ui/useReducedMotion'
import { createCellGeometry } from './cellGeometry'
import { createCellMaterial, setUpCellInstances } from './cellInstances'
import { birthClock } from './birthClock'
import { coreLight } from './coreLight'
import { buildGoldbergCells, cellCountForFrequency, frequencyForCellCount, type SphereCell } from './goldberg'
import { nearestSlot, scanState, SPHERE_RADIUS, sphereLayout } from './layout'
import { layerMix } from './sceneLayers'
import { MAX_RIPPLES } from './shaders'

const MIN_FREQUENCY = 6
const INTRO_SPREAD = 1.7
/** A journal line keeps its cell glowing on the traces layer for this many seconds (11). */
const TRACE_SECONDS = 30

type Group = { sides: 5 | 6; cells: SphereCell[] }

/** Eased channels per slot, and how fast each one follows its target (per second). */
const CHANNELS = ['glow', 'fill', 'error', 'highlight', 'dim', 'lift', 'tremble', 'quarantine', 'sleep', 'rollout'] as const
const RATES = [7, 7, 5, 12, 6, 11, 8, 4, 2, 5]
const C = Object.fromEntries(CHANNELS.map((name, i) => [name, i])) as Record<(typeof CHANNELS)[number], number>

const ROLLOUT_SHARE: Record<RolloutStage, number> = { canary: 0.3, partial: 0.65, full: 1 }

/** Ripples mark events only: a failure, a recovery or rebirth, a tremble starting, a dance. */
const RippleKind = { Error: 1, Tremble: 2, Rebirth: 3 } as const
type RippleKind = (typeof RippleKind)[keyof typeof RippleKind]

const PING_RIPPLE: Record<Ping['tone'], RippleKind> = { ember: RippleKind.Error, glacier: RippleKind.Rebirth, honey: RippleKind.Tremble }

type CellContext = {
  hovered: boolean
  selected: boolean
  dimmed: boolean
  inFocusedGroup: boolean
  /** 0 to 1: how fresh this cell's latest journal line is, on the traces layer. */
  traced: number
  /** 0 to 1: rollout dashes and brood rings, on the structure layer. */
  structure: number
  /** 0 to 1: whether trembling cells flicker as well as turn honey. */
  shake: number
}

/**
 * Writes the target value of every channel for one cell into `out`.
 * A cell's look encodes its state and holds still; only a change of state, or a layer the screen
 * turned on, moves it. Errors keep a slow pulse: they are the one state that should call for eyes.
 */
const writeTarget = (out: Float32Array, cell: HiveCell | undefined, time: number, phase: number, context: CellContext) => {
  out.fill(0)
  out[C.rollout] = 1

  if (!cell) {
    out[C.glow] = 0.035
  } else {
    out[C.rollout] = 1 - (1 - ROLLOUT_SHARE[cell.stage ?? 'full']) * context.structure
    switch (cell.status) {
      case 'offline':
        out[C.glow] = 0.05
        break
      case 'asleep':
        // Sleeping mantle: barely lit.
        out[C.glow] = 0.07
        out[C.sleep] = 1
        break
      case 'quarantine':
        out[C.glow] = 0.4
        out[C.quarantine] = 1
        break
      case 'error': {
        const pulse = 0.5 + 0.5 * Math.sin(time * 2.4 + phase)
        out[C.glow] = 1.4 + pulse * 0.6
        out[C.fill] = 0.18 + pulse * 0.12
        out[C.error] = 1
        break
      }
      case 'active':
        // Kept below the error and tremble levels, so the queen core and the states that need eyes stand out.
        out[C.glow] = 0.45 + cell.load * 1.25
        out[C.fill] = 0.05 + cell.load * 0.26
        break
      default:
        out[C.glow] = 0.07 + cell.load * 0.15
        out[C.fill] = cell.load * 0.02
    }
    if (cell.trembling) {
      out[C.tremble] = 1
      out[C.glow] = 1.6 + 0.5 * Math.sin(time * 16 + phase) * context.shake
      out[C.fill] = 0.3
    }
  }

  const highlight = Math.max(context.selected ? 1 : context.hovered ? 0.55 : context.inFocusedGroup ? 0.2 : 0, context.traced * 0.5)
  out[C.highlight] = highlight
  out[C.glow] = Math.max(out[C.glow], highlight * 0.9, context.traced * 1.2)
  out[C.lift] = Math.max(context.selected ? 1 : context.hovered ? 0.45 : context.inFocusedGroup ? 0.15 : 0, context.traced * 0.25)
  out[C.dim] = context.dimmed ? 1 : 0
}

const secondsSince = (moment: number) => Math.min(99, (performance.now() - moment) / 1000)

/** A pointer ray passing this close to the centre is on the queen core, not on a cell. */
const CORE_HIT_RADIUS = 0.34
const ORIGIN = new Vector3()
const onCore = (event: ThreeEvent<PointerEvent | MouseEvent>) => event.ray.distanceToPoint(ORIGIN) < CORE_HIT_RADIUS

/**
 * The hive: a Goldberg sphere where slot i shows the i-th backend cell.
 * One instanced draw call per cell shape; colour, glow, lift, shivers and ripples happen in the shader.
 */
export const HiveSphere = () => {
  const cellCount = useHiveStore((state) => state.order.length)
  const select = useHiveStore((state) => state.select)
  const hover = useHiveStore((state) => state.hover)
  const hoverCore = useHiveStore((state) => state.hoverCore)
  const setScreen = useHiveStore((state) => state.setScreen)
  const reducedMotion = useRef(false)
  reducedMotion.current = useReducedMotion()

  const frequency = Math.max(MIN_FREQUENCY, frequencyForCellCount(cellCount))
  const slotCount = cellCountForFrequency(frequency)

  const { groups, centers } = useMemo(() => {
    const cells = buildGoldbergCells(frequency)
    return {
      centers: cells.map((cell) => cell.center),
      groups: [
        { sides: 6, cells: cells.filter((cell) => cell.sides === 6) },
        { sides: 5, cells: cells.filter((cell) => cell.sides === 5) },
      ] satisfies Group[],
    }
  }, [frequency])

  const geometries = useMemo(() => ({ 6: createCellGeometry(6), 5: createCellGeometry(5) }), [frequency])
  const material = useMemo(createCellMaterial, [])
  const meshRefs = useRef<(InstancedMesh | null)[]>([])

  useEffect(() => {
    sphereLayout.centers = centers
  }, [centers])

  useLayoutEffect(() => {
    groups.forEach((group, g) => {
      const mesh = meshRefs.current[g]
      // The hive assembles from the top down, with a little scatter so it doesn't look mechanical.
      if (mesh) setUpCellInstances(mesh, group.cells, SPHERE_RADIUS, (cell) => ((1 - cell.center.y) / 2) * INTRO_SPREAD)
    })
  }, [groups])

  const eased = useMemo(() => new Float32Array(slotCount * CHANNELS.length), [slotCount])
  const target = useMemo(() => new Float32Array(CHANNELS.length), [])
  const phases = useMemo(() => Float32Array.from({ length: slotCount }, () => Math.random() * Math.PI * 2), [slotCount])
  const memory = useRef({
    status: [] as (string | undefined)[],
    trembling: [] as boolean[],
    respawnedAt: [] as (number | undefined)[],
    alarm: -Infinity,
    ping: -1,
    dance: -1,
  })
  const ripples = useRef({ next: 0 })
  const introStart = useRef<number | null>(null)
  // The birth screen replays the intro slower, at the pace of the real launch.
  const birth = useRef({ nonce: 0, speed: 1 })

  const spawnRipple = (slot: number, kind: RippleKind, time: number) => {
    const center = slot >= 0 ? sphereLayout.centers[slot] : undefined
    if (!center) return
    const index = ripples.current.next
    material.uniforms.uRipples.value[index].set(center.x, center.y, center.z, time)
    material.uniforms.uRippleKind.value[index] = kind
    ripples.current.next = (index + 1) % MAX_RIPPLES
  }

  useFrame(({ clock }, delta) => {
    const time = clock.elapsedTime
    introStart.current ??= time
    if (birthClock.nonce !== birth.current.nonce) {
      birth.current = { nonce: birthClock.nonce, speed: (INTRO_SPREAD + 0.8) / birthClock.seconds }
      introStart.current = time
    }
    const calm = reducedMotion.current
    const intro = calm ? 100 : (time - introStart.current) * birth.current.speed
    const introDone = intro > INTRO_SPREAD + 1
    const ease = (rate: number) => 1 - Math.exp(-delta * rate)

    const state = useHiveStore.getState()
    const { order, cells, hoveredId, selectedId, hive, pulses } = state
    const focusedGroup = selectFocusedGroup(state)
    const uniforms = material.uniforms
    uniforms.uTime.value = time
    uniforms.uIntro.value = intro
    uniforms.uWinter.value += ((hive.mode === 'winter' ? 1 : 0) - uniforms.uWinter.value) * ease(1.2)
    uniforms.uThreat.value += (hive.threat / 3 - uniforms.uThreat.value) * ease(1.5)
    // The queen's wave reaches the cells only while her mechanism is on screen (10).
    uniforms.uHeartbeat.value = calm || layerMix.queen < 0.5 ? 99 : secondsSince(pulses.heartbeat)
    uniforms.uShake.value = calm ? 0 : layerMix.shake
    uniforms.uAlarm.value = calm ? 99 : secondsSince(pulses.alarm)
    uniforms.uScan.value.set(scanState.y, scanState.strength)
    uniforms.uCoreLight.value = coreLight.strength
    uniforms.uCoreColor.value.copy(coreLight.color)
    uniforms.uCoreFocus.value += ((state.coreHovered ? 1 : 0) - uniforms.uCoreFocus.value) * ease(6)

    // hive.alarm: the danger is announced to every cell at once, from several points.
    const remember = memory.current
    if (pulses.alarm !== remember.alarm) {
      remember.alarm = pulses.alarm
      if (introDone && !calm) for (let k = 0; k < 4; k++) spawnRipple(Math.floor(Math.random() * slotCount), RippleKind.Error, time)
    }

    // One-off pings (a breaker tripping or closing) and dances start a ripple at their cell.
    const fresh = <T extends { key: number }>(items: T[], seen: number) => items.filter((item) => item.key > seen).reverse()
    if (introDone && !calm) {
      fresh(state.pings, remember.ping).forEach((ping) => spawnRipple(order.indexOf(ping.cellId), PING_RIPPLE[ping.tone], time))
      if (layerMix.dance > 0.5) {
        fresh(state.dances, remember.dance).forEach((dance) => spawnRipple(order.indexOf(dance.from), RippleKind.Tremble, time))
      }
    }
    remember.ping = state.pings[0]?.key ?? remember.ping
    remember.dance = state.dances[0]?.key ?? remember.dance

    // Traces (11): the cells named in the newest journal lines, fading over half a minute.
    const traces = new Map<string, number>()
    if (layerMix.traces > 0.01) {
      const now = Date.now()
      for (const event of state.events) {
        const age = (now - event.at) / 1000
        if (age > TRACE_SECONDS) break
        if (event.cellId && !traces.has(event.cellId)) traces.set(event.cellId, (1 - age / TRACE_SECONDS) * layerMix.traces)
      }
    }

    groups.forEach((group, g) => {
      const geometry = meshRefs.current[g]?.geometry
      const stateAttribute = geometry?.getAttribute('aState') as InstancedBufferAttribute | undefined
      const metaAttribute = geometry?.getAttribute('aMeta') as InstancedBufferAttribute | undefined
      const flagsAttribute = geometry?.getAttribute('aFlags') as InstancedBufferAttribute | undefined
      const sleepAttribute = geometry?.getAttribute('aSleep') as InstancedBufferAttribute | undefined
      if (!stateAttribute || !metaAttribute || !flagsAttribute || !sleepAttribute) return
      const stateArray = stateAttribute.array as Float32Array
      const metaArray = metaAttribute.array as Float32Array
      const flagsArray = flagsAttribute.array as Float32Array
      const sleepArray = sleepAttribute.array as Float32Array

      group.cells.forEach((sphereCell, i) => {
        const slot = sphereCell.index
        const id = order[slot]
        const cell = id ? cells[id] : undefined

        if (cell && introDone && !calm) {
          const before = remember.status[slot]
          if (before && before !== cell.status) {
            if (cell.status === 'error') spawnRipple(slot, RippleKind.Error, time)
          }
          if (cell.trembling && !remember.trembling[slot] && layerMix.shake > 0.5) spawnRipple(slot, RippleKind.Tremble, time)
        }
        // Hygiene recreated the cell: it grows out of the core again, like at the intro.
        if (cell?.respawnedAt && cell.respawnedAt !== remember.respawnedAt[slot]) {
          if (remember.respawnedAt[slot] !== undefined || introDone) {
            metaArray[i * 4 + 1] = intro
            if (!calm) spawnRipple(slot, RippleKind.Rebirth, time)
          }
        }
        remember.status[slot] = cell?.status
        remember.trembling[slot] = !!cell?.trembling
        remember.respawnedAt[slot] = cell?.respawnedAt

        const inFocusedGroup = !!focusedGroup && cell?.group === focusedGroup
        writeTarget(target, cell, time, phases[slot], {
          hovered: !!id && id === hoveredId,
          selected: !!id && id === selectedId,
          dimmed: !!focusedGroup && !inFocusedGroup,
          inFocusedGroup,
          traced: (id && traces.get(id)) || 0,
          structure: layerMix.structure,
          shake: layerMix.shake,
        })
        const base = slot * CHANNELS.length
        for (let k = 0; k < CHANNELS.length; k++) eased[base + k] += (target[k] - eased[base + k]) * ease(RATES[k])

        stateArray[i * 4] = eased[base + C.glow]
        stateArray[i * 4 + 1] = eased[base + C.fill]
        stateArray[i * 4 + 2] = eased[base + C.error]
        stateArray[i * 4 + 3] = eased[base + C.highlight]
        metaArray[i * 4 + 2] = eased[base + C.dim]
        metaArray[i * 4 + 3] = eased[base + C.lift]
        flagsArray[i * 4] = cell?.brood ? layerMix.structure : 0
        flagsArray[i * 4 + 1] = eased[base + C.rollout]
        flagsArray[i * 4 + 2] = eased[base + C.tremble]
        flagsArray[i * 4 + 3] = eased[base + C.quarantine]
        sleepArray[i] = eased[base + C.sleep]
      })

      stateAttribute.needsUpdate = true
      metaAttribute.needsUpdate = true
      flagsAttribute.needsUpdate = true
      sleepAttribute.needsUpdate = true
    })
  })

  const cellIdAt = (event: ThreeEvent<PointerEvent | MouseEvent>) => {
    const slot = nearestSlot(event.point.clone().normalize())
    return slot >= 0 ? (useHiveStore.getState().order[slot] ?? null) : null
  }

  const setCursor = (pointer: boolean) => {
    document.body.style.cursor = pointer ? 'pointer' : ''
  }

  return (
    <group>
      {/* Hit target: the cell under the pointer is the one nearest to where the ray meets the sphere. */}
      <mesh
        onPointerMove={(event) => {
          event.stopPropagation()
          // The queen core sits at the centre: there the pointer reaches her through the cells.
          const core = onCore(event)
          const id = core ? null : cellIdAt(event)
          hoverCore(core)
          hover(id)
          setCursor(core || !!id)
        }}
        onPointerLeave={() => {
          hoverCore(false)
          hover(null)
          setCursor(false)
        }}
        onClick={(event) => {
          event.stopPropagation()
          if (event.delta > 4) return
          // A click on the queen opens her mechanism: heartbeat, plans, quorum and the decision journal.
          if (onCore(event)) setScreen('mechanisms', 10)
          else select(cellIdAt(event))
        }}
      >
        <sphereGeometry args={[SPHERE_RADIUS * 1.01, 48, 48]} />
        <meshBasicMaterial colorWrite={false} depthWrite={false} />
      </mesh>

      {groups.map((group, g) => (
        <instancedMesh
          key={`${frequency}-${group.sides}`}
          ref={(mesh) => {
            meshRefs.current[g] = mesh
          }}
          args={[geometries[group.sides], material, group.cells.length]}
          raycast={() => null}
          frustumCulled={false}
          renderOrder={2}
        />
      ))}
    </group>
  )
}
