/**
 * GLSL for the holographic instruments around the hive: the projector base under it,
 * the district graticule over it and the hygiene scan ring. Linear light, drawn additively.
 */

export const MAX_DISTRICTS = 16

export const holoVertexShader = /* glsl */ `
  varying vec3 vWorld;
  varying vec2 vUv;
  varying vec3 vNormal;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    vUv = uv;
    vNormal = normalize((modelMatrix * vec4(normal, 0.0)).xyz);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

/**
 * The projector plate. Each group owns the sector right under its district on the sphere:
 * the segmented bar fills with the share of working cells, failures add ember at its end,
 * a sleeping district turns indigo. The queen's heartbeat crosses the plate as a ring.
 */
export const plateFragmentShader = /* glsl */ `
  #define MAX_DISTRICTS ${MAX_DISTRICTS}
  uniform float uTime;
  uniform float uAppear;
  uniform float uLevel; // how present the plate is on this screen, 0 to 1
  uniform float uHeartbeat;
  uniform float uThreat;
  uniform float uWinter;
  uniform vec3 uCenter;
  uniform vec3 uActive;
  uniform vec3 uError;
  uniform vec3 uSleep;
  uniform vec3 uHot;
  uniform vec3 uIce;
  uniform int uCount;
  uniform float uStart[MAX_DISTRICTS];
  uniform float uEnd[MAX_DISTRICTS];
  uniform vec4 uStats[MAX_DISTRICTS]; // active share, failing share, sleeping share, focus
  varying vec3 vWorld;

  const float TAU = 6.28318;

  float ring(float r, float at, float width) {
    float w = fwidth(r) * 1.2 + width;
    return 1.0 - smoothstep(0.0, w, abs(r - at));
  }

  void main() {
    vec2 p = vWorld.xz - uCenter.xz;
    float r = length(p);
    float a = atan(p.y, p.x);
    if (r > 2.85) discard;

    vec3 base = mix(uActive, uIce, uWinter * 0.6);
    base = mix(base, uError, uThreat * 0.55);
    vec3 color = vec3(0.0);

    // Concentric guides, the middle one dashed.
    float dash = step(0.5, fract(a / TAU * 96.0));
    color += base * (ring(r, 0.85, 0.0) * 0.05 + ring(r, 1.45, 0.0) * 0.045 * dash + ring(r, 1.95, 0.0) * 0.07);

    // Heartbeat: a ring crosses the plate a moment after each pulse.
    float beatR = uHeartbeat * 3.2;
    color += base * ring(r, beatR, 0.012) * exp(-uHeartbeat * 1.6) * 0.5 * step(uHeartbeat, 1.6);

    // Sector of this angle.
    float start = 0.0;
    float end = 0.0;
    vec4 stats = vec4(0.0);
    for (int i = 0; i < MAX_DISTRICTS; i++) {
      if (i >= uCount) break;
      if (a >= uStart[i] && a < uEnd[i]) {
        start = uStart[i];
        end = uEnd[i];
        stats = uStats[i];
      }
    }
    float span = max(end - start, 1e-3);
    float u = (a - start) / span;
    float gap = 0.018 / span;
    float inside = step(gap, u) * step(u, 1.0 - gap);
    float focus = stats.w;

    // Segmented bar: track, working share, failing share.
    float band = smoothstep(2.17, 2.18, r) * (1.0 - smoothstep(2.33, 2.34, r));
    float segment = step(0.28, fract(a / TAU * 220.0));
    vec3 hue = mix(base, uSleep, stats.z);
    float working = step(u, stats.x);
    float failing = step(stats.x, u) * step(u, stats.x + stats.y);
    vec3 bar = hue * 0.07;
    bar = mix(bar, mix(hue, uHot, focus * 0.35) * (0.75 + focus * 0.9), working);
    bar = mix(bar, uError * 1.1, failing);
    color += bar * band * inside * segment;
    // Thin rim under each sector, bright when its group is in focus.
    color += hue * ring(r, 2.12, 0.0) * inside * (0.12 + focus * 0.8);

    // Ticks: fine every two degrees, long ones at district borders.
    float tickBand = smoothstep(2.4, 2.41, r) * (1.0 - smoothstep(2.47, 2.48, r));
    float tickUnits = a / TAU * 180.0;
    float fine = 1.0 - smoothstep(0.06, 0.06 + fwidth(tickUnits), abs(fract(tickUnits + 0.5) - 0.5));
    color += base * fine * tickBand * 0.16;
    float border = min(u, 1.0 - u) * span;
    float major = (1.0 - smoothstep(0.0, 0.006 + fwidth(a), border)) * smoothstep(2.08, 2.1, r) * (1.0 - smoothstep(2.55, 2.56, r));
    color += mix(base, uHot, 0.4) * major * 0.5;
    color += base * ring(r, 2.62, 0.0) * 0.06;

    // The plate switches on from the centre outwards with the intro.
    float appear = smoothstep(r - 0.4, r, uAppear * 3.2);
    color *= appear * (1.0 - smoothstep(2.6, 2.85, r) * 0.6);
    gl_FragColor = vec4(color * uLevel, 1.0);
  }
`

/** Projection light from the plate up into the hive: faint, rising scan lines. */
export const beamFragmentShader = /* glsl */ `
  uniform float uTime;
  uniform float uAppear;
  uniform vec3 uColor;
  varying vec3 vWorld;
  varying vec2 vUv;
  varying vec3 vNormal;

  void main() {
    float height = vUv.y;
    float fade = pow(1.0 - height, 2.0);
    float lines = smoothstep(0.92, 1.0, fract(height * 7.0 - uTime * 0.45));
    float stripes = 0.6 + 0.4 * sin(vUv.x * 6.28318 * 60.0);
    float rim = 1.0 - abs(dot(normalize(vNormal), normalize(cameraPosition - vWorld)));
    float strength = fade * (0.018 + lines * 0.05 * stripes + pow(rim, 3.0) * 0.03);
    gl_FragColor = vec4(uColor * strength * uAppear, 1.0);
  }
`

/** Graticule lines: district borders run pole to pole and drop to the plate. */
export const graticuleVertexShader = /* glsl */ `
  attribute vec2 aSides; // the two districts this border separates
  attribute float aT;    // 0 at the north pole, 1 at the plate
  uniform float uFocus;
  uniform float uAppear;
  varying float vFront;
  varying float vFocus;
  varying float vVisible;

  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vFront = smoothstep(-0.25, 0.35, dot(normalize(world.xyz), normalize(cameraPosition)));
    vFocus = (abs(aSides.x - uFocus) < 0.5 || abs(aSides.y - uFocus) < 0.5) ? 1.0 : 0.0;
    vVisible = step(aT, uAppear);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

export const graticuleFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHot;
  varying float vFront;
  varying float vFocus;
  varying float vVisible;

  uniform float uLevel;
  void main() {
    if (vVisible < 0.5) discard;
    vec3 color = mix(uColor * 0.07, mix(uColor, uHot, 0.3) * 0.55, vFocus);
    gl_FragColor = vec4(color * mix(0.12, 1.0, vFront) * uLevel, 1.0);
  }
`

/** The hygiene band's ring: a thin ribbon with a probe light running around it. */
export const scanRingFragmentShader = /* glsl */ `
  uniform float uTime;
  uniform float uStrength;
  uniform vec3 uColor;
  uniform vec3 uHot;
  varying vec3 vWorld;
  varying vec2 vUv;

  void main() {
    vec2 p = vWorld.xz;
    float a = atan(p.y, p.x);
    float head = mod(uTime * 3.2, 6.28318) - 3.14159;
    float d = abs(mod(a - head + 3.14159, 6.28318) - 3.14159);
    float probe = exp(-d * 5.0) * 1.6;
    float front = smoothstep(-0.3, 0.4, dot(normalize(vec3(p.x, 0.0, p.y)), normalize(vec3(cameraPosition.x, 0.0, cameraPosition.z))));
    vec3 color = mix(uColor, uHot, 0.45 + probe * 0.3) * (1.6 + probe * 2.2) * mix(0.15, 1.0, front);
    gl_FragColor = vec4(color * uStrength, 1.0);
  }
`
