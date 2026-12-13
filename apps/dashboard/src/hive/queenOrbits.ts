import { BufferAttribute, BufferGeometry, Color, IcosahedronGeometry, ShaderMaterial, AdditiveBlending, Vector3, WireframeGeometry } from 'three'

/**
 * The queen's orbits: a geodesic wire core and tilted rings of dust around it, each ring with a comet
 * that draws a bright thin trail through the dust. All of the dust is one Points draw: every particle
 * knows its ring, its angle and how far it strays from the ring's line, and the vertex shader turns it
 * round the ring and pulls it into the trail behind the comet. Nothing per particle runs on the CPU.
 */

export const RING_COUNT = 6
const DUST_PER_RING = 1800
const HALO_DUST = 900
const TAU = Math.PI * 2

/** Fixed, so the queen looks the same on every load: a small seeded generator (mulberry32). */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const gauss = (random: () => number) => {
  const u = Math.max(1e-6, random())
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * random())
}

export type Ring = { u: Vector3; v: Vector3; radius: number; drift: number }

/** Six great circles of slightly different size, their planes spread round the sphere like the image of an atom. */
export const RINGS: Ring[] = (() => {
  const random = seeded(17)
  return Array.from({ length: RING_COUNT }, (_, i) => {
    // Normals on a golden spiral over a hemisphere: no two planes close to each other.
    const y = 1 - (i + 0.5) / RING_COUNT
    const r = Math.sqrt(1 - y * y)
    const phi = i * 2.399963
    const normal = new Vector3(Math.cos(phi) * r, y, Math.sin(phi) * r).normalize()
    const helper = Math.abs(normal.y) > 0.9 ? new Vector3(1, 0, 0) : new Vector3(0, 1, 0)
    const u = new Vector3().crossVectors(helper, normal).normalize()
    const v = new Vector3().crossVectors(normal, u).normalize()
    return { u, v, radius: 0.74 + (i % 3) * 0.1 + random() * 0.04, drift: (i % 2 ? -1 : 1) * (0.5 + random() * 0.6) }
  })
})()

/** Where a point at this angle sits on a ring, in the queen's own space. Shared with the comet heads. */
export const onRing = (ring: Ring, angle: number, out: Vector3) =>
  out.copy(ring.u).multiplyScalar(Math.cos(angle) * ring.radius).addScaledVector(ring.v, Math.sin(angle) * ring.radius)

export const dustGeometry = () => {
  const random = seeded(91)
  const count = RING_COUNT * DUST_PER_RING + HALO_DUST
  const ring = new Float32Array(count)
  const angle = new Float32Array(count)
  const offset = new Float32Array(count * 3)
  const size = new Float32Array(count)
  let index = 0
  for (let r = 0; r < RING_COUNT; r += 1) {
    for (let k = 0; k < DUST_PER_RING; k += 1, index += 1) {
      ring[index] = r
      angle[index] = random() * TAU
      // Most dust hugs the line of the ring; a tenth strays wide, so the ring has a soft fringe.
      const spread = random() < 0.1 ? 0.07 : 0.014
      offset.set([gauss(random) * spread, gauss(random) * spread * 0.8, 0], index * 3)
      size[index] = 0.55 + Math.pow(random(), 3) * 1.6
    }
  }
  // A thin halo of loose dust between the core and the rings: no ring, a fixed place.
  for (let k = 0; k < HALO_DUST; k += 1, index += 1) {
    ring[index] = RING_COUNT
    const direction = new Vector3(gauss(random), gauss(random), gauss(random)).normalize()
    direction.multiplyScalar(0.42 + Math.pow(random(), 0.7) * 0.62)
    offset.set([direction.x, direction.y, direction.z], index * 3)
    angle[index] = random() * TAU
    size[index] = 0.45 + random() * 0.7
  }
  const geometry = new BufferGeometry()
  // Positions are computed in the shader; this attribute only gives three.js a vertex count and bounds.
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(count * 3), 3))
  geometry.setAttribute('aRing', new BufferAttribute(ring, 1))
  geometry.setAttribute('aAngle', new BufferAttribute(angle, 1))
  geometry.setAttribute('aOffset', new BufferAttribute(offset, 3))
  geometry.setAttribute('aSize', new BufferAttribute(size, 1))
  geometry.boundingSphere = null
  geometry.computeBoundingSphere()
  geometry.boundingSphere!.radius = 1.3
  return geometry
}

const dustVertexShader = /* glsl */ `
  #define RINGS ${RING_COUNT}
  attribute float aRing;
  attribute float aAngle;
  attribute vec3 aOffset;
  attribute float aSize;
  uniform vec3 uRingU[RINGS];
  uniform vec3 uRingV[RINGS];
  uniform float uRingRadius[RINGS];
  uniform float uRingDrift[RINGS];
  uniform float uComet[RINGS];
  uniform float uCometLevel[RINGS];
  uniform float uFlow;
  uniform float uScale;
  varying float vTrail;
  varying float vFade;

  const float TAU = 6.28318530718;

  void main() {
    int r = int(aRing + 0.5);
    vec3 local;
    float trail = 0.0;
    if (r >= RINGS) {
      local = aOffset;
    } else {
      vec3 u = uRingU[r];
      vec3 v = uRingV[r];
      vec3 n = cross(u, v);
      float a = aAngle + uFlow * uRingDrift[r];
      // 0 at the comet's head, growing behind it; dust just ahead of the head stays dark.
      float behind = mod(uComet[r] - a, TAU);
      trail = uCometLevel[r] * (exp(-behind * 1.1) + 1.6 * exp(-behind * 22.0));
      // The trail gathers the dust into a tight bright line; elsewhere it stays loose.
      float gather = 1.0 - 0.8 * clamp(trail, 0.0, 1.0);
      float radius = uRingRadius[r] + aOffset.x * gather;
      local = (u * cos(a) + v * sin(a)) * radius + n * aOffset.y * gather;
    }
    vec4 view = modelViewMatrix * vec4(local, 1.0);
    float centre = (modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0)).z;
    // Dust behind the core is dimmer, so the rings read in depth.
    vFade = clamp(0.62 + (view.z - centre) * 0.55, 0.28, 1.0);
    vTrail = trail;
    float pixels = aSize * uScale * (1.0 + clamp(trail, 0.0, 1.5) * 1.6) / -view.z;
    // Under a pixel and a half a point shimmers: keep the size, give up brightness instead.
    vFade *= clamp(pixels / 1.5, 0.25, 1.0);
    gl_PointSize = max(pixels, 1.5);
    gl_Position = projectionMatrix * view;
  }
`

const dustFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHot;
  uniform float uStrength;
  varying float vTrail;
  varying float vFade;

  void main() {
    float d = length(gl_PointCoord - 0.5);
    float soft = smoothstep(0.5, 0.0, d);
    float trail = clamp(vTrail, 0.0, 2.0);
    vec3 colour = mix(uColor, uHot, clamp(trail * 0.6, 0.0, 1.0));
    gl_FragColor = vec4(colour * soft * vFade * uStrength * (0.8 + trail * 3.0), 1.0);
  }
`

const additive = { transparent: true, blending: AdditiveBlending, depthWrite: false, toneMapped: false } as const

export const dustMaterial = () =>
  new ShaderMaterial({
    vertexShader: dustVertexShader,
    fragmentShader: dustFragmentShader,
    uniforms: {
      uRingU: { value: RINGS.map((ring) => ring.u) },
      uRingV: { value: RINGS.map((ring) => ring.v) },
      uRingRadius: { value: RINGS.map((ring) => ring.radius) },
      uRingDrift: { value: RINGS.map((ring) => ring.drift) },
      uComet: { value: new Array(RING_COUNT).fill(0) },
      uCometLevel: { value: new Array(RING_COUNT).fill(0) },
      uFlow: { value: 0 },
      uScale: { value: 1 },
      uColor: { value: new Color() },
      uHot: { value: new Color() },
      uStrength: { value: 0 },
    },
    ...additive,
  })

/**
 * The wire core: a geodesic sphere, its edges and its vertices. Edges facing away are fainter, so it
 * reads as a globe and not a flat net.
 */
export const wireGeometry = (detail: number) => new WireframeGeometry(new IcosahedronGeometry(1, detail))
export const nodeGeometry = (detail: number) => {
  const source = new IcosahedronGeometry(1, detail)
  const positions = source.getAttribute('position')
  // Each vertex appears once per face it belongs to: keep one.
  const seen = new Map<string, [number, number, number]>()
  for (let i = 0; i < positions.count; i += 1) {
    const key = `${positions.getX(i).toFixed(4)},${positions.getY(i).toFixed(4)},${positions.getZ(i).toFixed(4)}`
    if (!seen.has(key)) seen.set(key, [positions.getX(i), positions.getY(i), positions.getZ(i)])
  }
  const geometry = new BufferGeometry()
  geometry.setAttribute('position', new BufferAttribute(new Float32Array([...seen.values()].flat()), 3))
  return geometry
}

const wireVertexShader = /* glsl */ `
  uniform float uScale;
  uniform float uPoint;
  varying float vFacing;
  void main() {
    vec4 view = modelViewMatrix * vec4(position, 1.0);
    vec3 normal = normalize(normalMatrix * position);
    vFacing = normal.z;
    gl_PointSize = max(uPoint * uScale / -view.z, 1.5);
    gl_Position = projectionMatrix * view;
  }
`

const wireFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uStrength;
  uniform float uRound;
  varying float vFacing;
  void main() {
    float soft = 1.0;
    if (uRound > 0.5) soft = smoothstep(0.5, 0.1, length(gl_PointCoord - 0.5));
    float facing = mix(0.22, 1.0, smoothstep(-0.35, 0.55, vFacing));
    gl_FragColor = vec4(uColor * uStrength * facing * soft, 1.0);
  }
`

export const wireMaterial = (round: boolean) =>
  new ShaderMaterial({
    vertexShader: wireVertexShader,
    fragmentShader: wireFragmentShader,
    uniforms: { uColor: { value: new Color() }, uStrength: { value: 0 }, uScale: { value: 1 }, uPoint: { value: 0.02 }, uRound: { value: round ? 1 : 0 } },
    ...additive,
  })
