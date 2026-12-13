/**
 * GLSL for the hive. All output is linear light, drawn additively: post-processing converts
 * it to screen colour at the end, and Bloom picks up anything bright.
 */

export const MAX_RIPPLES = 10

export const cellVertexShader = /* glsl */ `
  #define MAX_RIPPLES ${MAX_RIPPLES}

  attribute float aPart;
  attribute float aEdge;
  attribute vec3 aCenter;
  attribute vec4 aState; // glow, fill, error, highlight
  attribute vec4 aMeta;  // phase, birth time, dim, lift
  attribute vec4 aFlags; // brood, rollout share, tremble, quarantine
  attribute float aSleep;

  uniform float uTime;
  uniform float uIntro;
  uniform float uWinter;
  uniform float uHeartbeat; // seconds since the queen's last heartbeat
  uniform float uShake;     // 0 to 1: whether trembling cells shiver (mechanism 3 on screen)
  uniform vec2 uScan;       // hygiene pass: height on the unit sphere, strength
  uniform vec4 uRipples[MAX_RIPPLES];     // xyz origin on the unit sphere, w start time
  uniform float uRippleKind[MAX_RIPPLES]; // 0 activity, 1 error, 2 tremble, 3 rebirth
  uniform vec3 uActive;
  uniform vec3 uError;
  uniform vec3 uHoney;
  uniform vec3 uHot;

  varying float vPart;
  varying float vEdge;
  varying vec2 vLocal;
  varying vec4 vState;
  varying vec4 vFlags;
  varying float vSleep;
  varying float vDim;
  varying float vFacing;
  varying vec3 vRipple;
  varying float vBeat;
  varying float vPhase;
  varying float vAppear;
  varying vec3 vWorld;
  varying float vScan;

  float easeOutBack(float t) {
    float c1 = 1.4;
    float c3 = c1 + 1.0;
    return 1.0 + c3 * pow(t - 1.0, 3.0) + c1 * pow(t - 1.0, 2.0);
  }

  vec3 rippleColor(float kind) {
    if (kind < 0.5) return uActive * 0.7;
    if (kind < 1.5) return uError;
    if (kind < 2.5) return uHoney;
    return uHot * 0.8;
  }

  void main() {
    float tremble = aFlags.z;
    float quarantine = aFlags.w;

    // Birth: each cell grows out of the core, at the intro or when hygiene recreates it.
    float t = clamp((uIntro - aMeta.y) / 0.8, 0.0, 1.0);
    vAppear = smoothstep(0.0, 0.35, t);

    // Quarantined cells shrink and sink, set apart from their neighbours.
    vec3 local = position * easeOutBack(t) * (1.0 - quarantine * 0.14);
    vec4 world = modelMatrix * instanceMatrix * vec4(local, 1.0);
    vec3 normal = normalize((modelMatrix * vec4(aCenter, 0.0)).xyz);

    // Winter: the cluster draws in around its warm core.
    world.xyz *= mix(1.0, 0.94, uWinter);
    world.xyz += normal * (aMeta.w * 0.16 - quarantine * 0.16 - (1.0 - t) * 0.5);

    // Tremble dance: a fast shiver across the surface, only while the tremble mechanism is on screen.
    vec3 side = normalize(cross(normal, vec3(0.0, 1.0, 0.001)));
    vec3 up = cross(normal, side);
    world.xyz += (side * sin(uTime * 47.0 + aMeta.x * 9.0) + up * sin(uTime * 53.0 + aMeta.x * 5.0)) * 0.016 * tremble * uShake;

    vec3 ripple = vec3(0.0);
    for (int i = 0; i < MAX_RIPPLES; i++) {
      vec4 r = uRipples[i];
      float age = uTime - r.w;
      if (age < 0.0 || age > 2.0) continue;
      float distance = acos(clamp(dot(aCenter, r.xyz), -1.0, 1.0));
      float wave = exp(-pow((distance - age * 0.7) * 11.0, 2.0)) * pow(1.0 - age / 2.0, 2.0);
      ripple += rippleColor(uRippleKind[i]) * wave;
    }

    // The queen's pheromone: a soft wave that reaches every cell a moment after the heartbeat.
    vBeat = exp(-pow((uHeartbeat - 0.45) * 4.5, 2.0));
    // A sharp leading edge and a short afterglow over the rows it has just inspected.
    float behind = aCenter.y - uScan.x;
    float edge = exp(-pow(behind * 13.0, 2.0));
    vScan = (behind < 0.0 ? edge : max(edge, exp(-behind * 6.0) * 0.22)) * uScan.y;

    vPart = aPart;
    vEdge = aEdge;
    vLocal = position.xy;
    vState = aState;
    vFlags = aFlags;
    vSleep = aSleep;
    vDim = aMeta.z;
    vPhase = aMeta.x;
    vRipple = ripple;
    vWorld = world.xyz;
    vFacing = dot(normal, normalize(cameraPosition - world.xyz));
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

export const cellFragmentShader = /* glsl */ `
  uniform float uTime;
  uniform float uRimWidth;
  uniform float uWinter;
  uniform float uThreat;  // 0 to 1
  uniform float uAlarm;   // seconds since the last hive.alarm
  uniform float uCoreLight; // 0 to about 1: how brightly the queen core lights the cells from inside
  uniform vec3 uCoreColor;
  uniform float uCoreFocus; // 0 to 1: the pointer is on the core, so the cells step back to 30%
  uniform vec3 uActive;
  uniform vec3 uError;
  uniform vec3 uHot;
  uniform vec3 uHoney;
  uniform vec3 uSleep;
  uniform vec3 uIce;

  varying float vPart;
  varying float vEdge;
  varying vec2 vLocal;
  varying vec4 vState;
  varying vec4 vFlags;
  varying float vSleep;
  varying float vDim;
  varying float vFacing;
  varying vec3 vRipple;
  varying float vBeat;
  varying float vPhase;
  varying float vAppear;
  varying vec3 vWorld;
  varying float vScan;

  const float TAU = 6.28318;

  void main() {
    float glow = vState.x;
    float fill = vState.y;
    float highlight = vState.w;
    float brood = vFlags.x;
    float rolloutShare = vFlags.y;
    float tremble = vFlags.z;
    float quarantine = vFlags.w;

    // Hue by state. Winter cools the whole hive; a raised threat level warms its rims.
    vec3 working = mix(uActive, uIce, uWinter * 0.55);
    vec3 hue = mix(working, uError, vState.z);
    hue = mix(hue, uHoney, tremble);
    hue = mix(hue, uSleep, vSleep);
    hue = mix(hue, uHot * 0.7, quarantine);

    float facing = clamp(vFacing, 0.0, 1.0);
    float visibility = mix(0.05, 1.0, smoothstep(-0.1, 0.35, vFacing));
    float limb = 1.0 + pow(1.0 - facing, 3.0) * 0.45;
    float alarm = uAlarm < 2.5 ? exp(-uAlarm * 1.4) * (0.6 + 0.4 * sin(uAlarm * 20.0)) : 0.0;

    vec3 color;
    if (vPart < 0.5) {
      // Rim: a neon tube, brightest along its middle, heating towards white under load.
      float across = clamp((vEdge - (1.0 - uRimWidth)) / uRimWidth, 0.0, 1.0);
      float tube = 0.5 + 0.5 * sin(across * 3.14159);
      float heat = smoothstep(1.4, 3.0, glow) * 0.55 + highlight * 0.5;
      vec3 rimHue = mix(hue, uError, uThreat * 0.3 * (1.0 - vSleep));
      color = mix(rimHue, uHot, heat) * glow * tube * limb;

      // Rollout stage: a new version's rim is dashed, sparser for canary than for partial.
      if (rolloutShare < 0.99) {
        float segment = fract(atan(vLocal.y, vLocal.x) / TAU * 12.0 + 0.25);
        color *= mix(0.1, 1.0, step(segment, rolloutShare));
      }

      color += vRipple * tube;
      color += working * vBeat * 0.16 * tube * (1.0 - vSleep * 0.7);
      color += uError * alarm * 0.7 * tube;
      // The hygiene band brightens every rim it crosses, and failing cells flare as it finds them.
      color += mix(working, uHot, 0.6) * vScan * vScan * 1.7 * tube * (1.0 - vSleep * 0.6);
      color += mix(uError, uHot * 0.8, quarantine) * vScan * max(vState.z, quarantine) * 1.6 * tube;
    } else {
      // Pane: smoked glass, dark in the middle, lit at the edges. It holds still: only data moves it.
      float edge = pow(clamp(vEdge, 0.0, 1.0), 3.5);
      float body = fill * (0.18 + 0.82 * edge) * 0.9;
      color = mix(hue, uHot, highlight * 0.3) * body * limb;
      color += vRipple * 0.22 * (0.3 + edge);
      color += uHot * highlight * 0.05;
      color += mix(working, uHot, 0.3) * vScan * 0.3 * (0.4 + vScan);

      // Brood cells carry a small inner ring: their SLO is stricter.
      float ring = smoothstep(0.34, 0.38, vEdge) * (1.0 - smoothstep(0.43, 0.47, vEdge));
      color += uHot * ring * brood * (0.05 + fill * 0.35 + glow * 0.05) * (1.0 - vSleep * 0.6);

      // Quarantine: clinical hatching across the glass.
      float hatch = step(0.55, fract((vLocal.x - vLocal.y) * 4.5));
      color += uHot * hatch * quarantine * 0.07;
    }

    // The core as a light source: a warm wash on the faces turned towards her. Those are the inner
    // faces of the far cells, seen through the hive; the near ones get only what leaks through the glass.
    float inner = smoothstep(0.15, -0.55, vFacing);
    float lit = vPart < 0.5 ? 0.45 : 0.25 + pow(clamp(vEdge, 0.0, 1.0), 2.0) * 0.6;
    vec3 warm = uCoreColor * uCoreLight * (0.012 + inner * 0.11) * lit;

    // Near cells right over the core step back a little, so she shows through the comb.
    float axis = length(cross(normalize(vWorld - cameraPosition), -cameraPosition));
    float overCore = (1.0 - smoothstep(0.3, 0.85, axis)) * smoothstep(0.1, 0.5, vFacing);
    color *= visibility * mix(1.0, 0.3, uCoreFocus) * (1.0 - overCore * 0.45);
    color = (color + warm) * mix(1.0, 0.1, vDim) * vAppear;
    gl_FragColor = vec4(color, 1.0);
  }
`

/** Shared vertex shader for the shells: world position and normal. */
export const shellVertexShader = /* glsl */ `
  varying vec3 vWorld;
  varying vec3 vNormal;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    vNormal = normalize((modelMatrix * vec4(normal, 0.0)).xyz);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

/** Halo around the hive: brightest just outside its edge, breathing with overall activity. */
export const haloFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uRadius;
  uniform float uStrength;
  uniform float uAppear;
  varying vec3 vWorld;

  void main() {
    vec3 ray = normalize(vWorld - cameraPosition);
    // Distance from the hive's centre to this view ray.
    float b = length(cross(ray, -cameraPosition));
    float outside = exp(-max(b - uRadius, 0.0) * 3.2) * smoothstep(uRadius * 0.9, uRadius * 1.02, b);
    gl_FragColor = vec4(uColor * outside * uStrength * uAppear, 1.0);
  }
`

/** Faint light inside the hive, strongest at its heart. */
export const coreFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uStrength;
  varying vec3 vWorld;
  varying vec3 vNormal;

  void main() {
    float facing = clamp(dot(normalize(vNormal), normalize(cameraPosition - vWorld)), 0.0, 1.0);
    float heart = pow(facing, 5.0);
    gl_FragColor = vec4(uColor * (0.012 + heart * uStrength), 1.0);
  }
`

/** Screen-space backdrop: a deep sea gradient with dithering against banding. */
export const backdropFragmentShader = /* glsl */ `
  uniform vec2 uResolution;
  uniform vec3 uInner;
  uniform vec3 uOuter;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

  void main() {
    vec2 uv = gl_FragCoord.xy / uResolution;
    vec2 centered = (uv - 0.5) * vec2(uResolution.x / uResolution.y, 1.0);
    float d = length(centered);
    vec3 color = mix(uInner, uOuter, smoothstep(0.0, 0.9, d));
    color += (hash(gl_FragCoord.xy) - 0.5) / 255.0;
    gl_FragColor = vec4(color, 1.0);
  }
`

/** Selection marker: a white-hot rim and a sonar ring that keeps expanding from it. */
export const markerFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uOpacity;
  void main() {
    gl_FragColor = vec4(uColor * uOpacity, 1.0);
  }
`

/** The queen and her candidates: a glowing orb, brightest at its heart. */
export const orbFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uStrength;
  varying vec3 vWorld;
  varying vec3 vNormal;

  void main() {
    float facing = clamp(dot(normalize(vNormal), normalize(cameraPosition - vWorld)), 0.0, 1.0);
    gl_FragColor = vec4(uColor * uStrength * (0.25 + 0.75 * pow(facing, 1.5)), 1.0);
  }
`

/** The queen's plasma shell: needs the local position, so the noise turns with the shell and not with the camera. */
export const plasmaVertexShader = /* glsl */ `
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec3 vLocal;
  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorld = world.xyz;
    vNormal = normalize((modelMatrix * vec4(normal, 0.0)).xyz);
    vLocal = position;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

/**
 * Plasma: fbm filaments over a fresnel edge. uPhase is advanced on the CPU, so a change of
 * speed never makes the pattern jump. Kept below the bloom threshold: only the nucleus blooms.
 */
export const plasmaFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform vec3 uHot;
  uniform float uPhase;
  uniform float uStrength;
  varying vec3 vWorld;
  varying vec3 vNormal;
  varying vec3 vLocal;

  float hash(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }

  float noise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(mix(hash(i), hash(i + vec3(1.0, 0.0, 0.0)), f.x), mix(hash(i + vec3(0.0, 1.0, 0.0)), hash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
      mix(mix(hash(i + vec3(0.0, 0.0, 1.0)), hash(i + vec3(1.0, 0.0, 1.0)), f.x), mix(hash(i + vec3(0.0, 1.0, 1.0)), hash(i + 1.0), f.x), f.y),
      f.z);
  }

  float fbm(vec3 p) {
    float value = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < 4; i++) {
      value += amplitude * noise(p);
      p = p * 2.03 + vec3(1.7, 9.2, 3.1);
      amplitude *= 0.5;
    }
    return value;
  }

  void main() {
    float facing = abs(dot(normalize(vNormal), normalize(cameraPosition - vWorld)));
    float fresnel = pow(1.0 - facing, 2.2);
    vec3 p = normalize(vLocal) * 2.6;
    float t = uPhase;
    float warp = fbm(p * 1.6 - vec3(t * 0.5, t * 0.2, -t * 0.3));
    float swirl = fbm(p + vec3(t * 0.6, -t * 0.4, t * 0.3) + warp * 1.4);
    float filaments = smoothstep(0.42, 0.8, swirl);
    vec3 color = mix(uColor, uHot, filaments * 0.45) * (fresnel * 0.8 + filaments * (0.2 + 0.5 * facing));
    gl_FragColor = vec4(color * uStrength, 1.0);
  }
`

/**
 * Pulses between the queen and the cells (10). Each instance is one mote on one path; where it is
 * on the path is worked out here from its start time, so the CPU only writes a pulse once.
 */
export const queenPulseVertexShader = /* glsl */ `
  attribute vec3 aTarget;   // the cell's centre, in world units
  attribute vec3 aTiming;   // start time, direction (1 out, -1 in), lag behind the head (0 head, >0 trail)
  uniform float uTime;
  uniform float uTravel;
  varying float vAlpha;

  void main() {
    float age = uTime - aTiming.x - aTiming.z * 0.05;
    float p = clamp(age / uTravel, 0.0, 1.0);
    float eased = p * p * (3.0 - 2.0 * p);
    float along = aTiming.y > 0.0 ? eased : 1.0 - eased;
    float alive = step(0.0, age) * step(age, uTravel + 0.35);
    // A short swell where the mote arrives, then gone.
    float arrive = smoothstep(uTravel - 0.1, uTravel + 0.05, age) * (1.0 - smoothstep(uTravel + 0.05, uTravel + 0.35, age));
    float size = (1.0 - aTiming.z * 0.28) * (1.0 + arrive * 1.6) * alive;
    vAlpha = (1.0 - aTiming.z * 0.3) * (0.35 + 0.65 * sin(p * 3.14159) + arrive) * alive;
    // Inward pulses, a cell reporting to her, are quieter than her decisions going out.
    vAlpha *= aTiming.y > 0.0 ? 1.0 : 0.7;
    vec3 world = aTarget * along + position * size;
    gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(world, 1.0);
  }
`

export const queenPulseFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uStrength;
  varying float vAlpha;
  void main() {
    gl_FragColor = vec4(uColor * vAlpha * uStrength, 1.0);
  }
`

/** The heartbeat's pheromone wave: a thin expanding shell, seen as a ring. */
export const pheromoneFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uStrength;
  varying vec3 vWorld;
  varying vec3 vNormal;

  void main() {
    float facing = abs(dot(normalize(vNormal), normalize(cameraPosition - vWorld)));
    float rim = pow(1.0 - facing, 4.0);
    gl_FragColor = vec4(uColor * rim * uStrength, 1.0);
  }
`

/**
 * Dance arcs (2): a honey comet runs from the dancer to each instance it recruited,
 * then the whole path glows briefly and fades. Arcs behind the hive are almost hidden.
 */
export const danceVertexShader = /* glsl */ `
  attribute float aT;
  attribute float aBirth;
  uniform float uTime;
  varying float vT;
  varying float vAge;
  varying float vFront;

  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vT = aT;
    vAge = uTime - aBirth;
    vFront = smoothstep(-0.15, 0.35, dot(normalize(world.xyz), normalize(cameraPosition)));
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`

export const danceFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  uniform float uTravel;
  uniform float uStrength;
  varying float vT;
  varying float vAge;
  varying float vFront;

  void main() {
    if (vAge < 0.0) discard;
    float p = clamp(vAge / uTravel, 0.0, 1.0);
    float head = 1.0 - pow(1.0 - p, 2.2);
    if (vT > head) discard;
    float trail = mix(0.18, 1.0, smoothstep(head - 0.4, head, vT));
    float fade = 1.0 - smoothstep(uTravel + 0.4, uTravel + 2.6, vAge);
    gl_FragColor = vec4(uColor * trail * fade * uStrength * mix(0.08, 1.0, vFront), 1.0);
  }
`

/** Soft round sprite for points: the comet heads and the swarm's bees. */
export const spriteFragmentShader = /* glsl */ `
  uniform vec3 uColor;
  varying float vAlpha;

  void main() {
    vec2 p = gl_PointCoord * 2.0 - 1.0;
    float d = dot(p, p);
    if (d > 1.0) discard;
    float core = exp(-d * 5.0);
    gl_FragColor = vec4(uColor * core * vAlpha, 1.0);
  }
`

export const headVertexShader = /* glsl */ `
  attribute float aAlpha;
  uniform float uSize;
  varying float vAlpha;

  void main() {
    vec4 world = modelMatrix * vec4(position, 1.0);
    vec4 view = viewMatrix * world;
    float front = smoothstep(-0.15, 0.35, dot(normalize(world.xyz), normalize(cameraPosition)));
    vAlpha = aAlpha * mix(0.1, 1.0, front);
    gl_PointSize = uSize * (1.0 + aAlpha) / -view.z;
    gl_Position = projectionMatrix * view;
  }
`

/**
 * Swarm (12): bees fly from the shared hive to the daughter hive along curved paths.
 * Everything is computed here from per-bee constants, so the CPU only sets time and strength.
 */
export const beeVertexShader = /* glsl */ `
  attribute vec3 aStart;
  attribute vec3 aBend;
  attribute vec3 aEnd;
  attribute vec2 aFlight; // phase, speed
  uniform float uTime;
  uniform float uStrength;
  uniform float uSize;
  uniform vec3 uTarget;
  varying float vAlpha;

  void main() {
    float t = fract(uTime * aFlight.y + aFlight.x);
    vec3 end = uTarget + aEnd;
    vec3 control = mix(aStart, end, 0.5) + aBend;
    vec3 position = mix(mix(aStart, control, t), mix(control, end, t), t);
    // A little erratic flight, like real bees.
    position += vec3(sin(uTime * 7.0 + aFlight.x * 40.0), cos(uTime * 6.0 + aFlight.x * 23.0), sin(uTime * 5.0 + aFlight.x * 11.0)) * 0.03;
    vec4 view = viewMatrix * modelMatrix * vec4(position, 1.0);
    vAlpha = sin(t * 3.14159) * uStrength;
    gl_PointSize = uSize / -view.z;
    gl_Position = projectionMatrix * view;
  }
`
