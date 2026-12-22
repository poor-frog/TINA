// Lucian UX/UI Prompt #458 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#458
// Lucian UX/UI Prompt #453 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#453
// v2 — Synced monochrome Mint 3D Fibonacci dot-sphere Canvas 2D voice orb matching Web Settings
// and MeetingSidePanel (idle breathing sphere, radial sound-spike listening waves, crisp spinning
// orbital ring thinking morph, pole-to-pole speaking waves, static muted gray & error crimson states).
import { voiceActivity, voiceActivityStatus, VOICE_ACTIVITY_TTL, type VoiceActivity } from './voice-activity';

type OrbVisualState = 'idle' | 'listen' | 'think' | 'speak' | 'muted' | 'error';

interface OrbPhysics {
  spinY: number;
  spinX: number;
  breathAmp: number;
  listenAmp: number;
  speakAmp: number;
  ringMix: number;
  radiusScale: number;
  brightness: number;
  auraAlpha: number;
}

interface OrbDot {
  sx: number;
  sy: number;
  sz: number;
  lat: number;
  lon: number;
  ringAngle: number;
  ringRadOffset: number;
  ringZOffset: number;
  microSeed: number;
  lobePhase: number;
}

interface ProjectedDot {
  x: number;
  y: number;
  z: number;
  r: number;
  a: number;
  lum: number;
}

type RgbTuple = readonly [number, number, number];
interface OrbPalette {
  shadow: RgbTuple;
  base: RgbTuple;
  crest: RgbTuple;
}

const ORB_SIZE = 28;
const DOT_COUNT = 104;
const BASE_DOT_RADIUS = 0.72;
const LIGHT_X = -0.39;
const LIGHT_Y = -0.52;
const LIGHT_Z = 0.76;
const COS_TILT = Math.cos(0.42);
const SIN_TILT = Math.sin(0.42);
const PERSP = 3.4;

const ORB_PRESETS: Record<OrbVisualState, OrbPhysics> = {
  idle:   { spinY: 0.24, spinX: 0.06, breathAmp: 0.028, listenAmp: 0,    speakAmp: 0,    ringMix: 0, radiusScale: 0.94, brightness: 1.0,  auraAlpha: 0.03 },
  listen: { spinY: 0.44, spinX: 0.09, breathAmp: 0.012, listenAmp: 0.24, speakAmp: 0,    ringMix: 0, radiusScale: 0.96, brightness: 1.12, auraAlpha: 0.06 },
  think:  { spinY: 2.85, spinX: 0.04, breathAmp: 0.006, listenAmp: 0,    speakAmp: 0,    ringMix: 1, radiusScale: 0.98, brightness: 1.14, auraAlpha: 0.04 },
  speak:  { spinY: 0.58, spinX: 0.1,  breathAmp: 0.006, listenAmp: 0,    speakAmp: 0.18, ringMix: 0, radiusScale: 0.97, brightness: 1.16, auraAlpha: 0.07 },
  muted:  { spinY: 0,    spinX: 0,    breathAmp: 0,     listenAmp: 0,    speakAmp: 0,    ringMix: 0, radiusScale: 0.88, brightness: 0.78, auraAlpha: 0 },
  error:  { spinY: 0,    spinX: 0,    breathAmp: 0,     listenAmp: 0,    speakAmp: 0,    ringMix: 0, radiusScale: 0.92, brightness: 1.05, auraAlpha: 0.05 },
};

const MINT_DARK: OrbPalette = { shadow: [62, 162, 136], base: [165, 228, 204], crest: [236, 253, 245] };
const MINT_LIGHT: OrbPalette = { shadow: [38, 114, 96], base: [15, 92, 76], crest: [8, 62, 51] };
const MUTED_DARK: OrbPalette = { shadow: [86, 94, 106], base: [138, 146, 160], crest: [184, 192, 206] };
const MUTED_LIGHT: OrbPalette = { shadow: [132, 140, 152], base: [86, 94, 108], crest: [52, 58, 70] };
const ERROR_DARK: OrbPalette = { shadow: [180, 56, 62], base: [244, 148, 150], crest: [254, 212, 212] };
const ERROR_LIGHT: OrbPalette = { shadow: [212, 72, 76], base: [176, 24, 24], crest: [120, 18, 18] };

function paletteForState(state: OrbVisualState, light: boolean): OrbPalette {
  if (state === 'error') return light ? ERROR_LIGHT : ERROR_DARK;
  if (state === 'muted') return light ? MUTED_LIGHT : MUTED_DARK;
  return light ? MINT_LIGHT : MINT_DARK;
}

function pseudoHash(seed: number): number {
  const raw = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return raw - Math.floor(raw);
}

function createLatticeDots(count: number): OrbDot[] {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const dots: OrbDot[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const y = 1 - ((i + 0.5) / count) * 2;
    const radial = Math.sqrt(Math.max(0, 1 - y * y));
    const lon = goldenAngle * i;
    const sx = Math.cos(lon) * radial;
    const sz = Math.sin(lon) * radial;
    const lat = Math.asin(Math.max(-1, Math.min(1, y)));

    const u1 = Math.max(1e-4, pseudoHash(i * 1.13 + 0.7));
    const u2 = pseudoHash(i * 2.71 + 1.9);
    const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const gauss2 = Math.sqrt(-2 * Math.log(u1)) * Math.sin(2 * Math.PI * u2);
    const p = pseudoHash(i * 3.17 + 4.3);

    dots[i] = {
      sx,
      sy: y,
      sz,
      lat,
      lon,
      ringAngle: (i / count) * Math.PI * 2,
      ringRadOffset: gauss * 0.024,
      ringZOffset: gauss2 * 0.018,
      microSeed: 0.94 + p * 0.12,
      lobePhase: Math.sin(lon * 3 + y * 4) * Math.PI,
    };
  }
  return dots;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mixPaletteColor(lum: number, pal: OrbPalette): [number, number, number] {
  if (lum <= 0.58) {
    const t = clamp(lum / 0.58, 0, 1);
    return [
      Math.round(lerp(pal.shadow[0], pal.base[0], t)),
      Math.round(lerp(pal.shadow[1], pal.base[1], t)),
      Math.round(lerp(pal.shadow[2], pal.base[2], t)),
    ];
  }
  const t = clamp((lum - 0.58) / 0.42, 0, 1);
  return [
    Math.round(lerp(pal.base[0], pal.crest[0], t)),
    Math.round(lerp(pal.base[1], pal.crest[1], t)),
    Math.round(lerp(pal.base[2], pal.crest[2], t)),
  ];
}

function isLightDocument(): boolean {
  try {
    return typeof document !== 'undefined'
      && document.documentElement?.getAttribute?.('data-theme') === 'light';
  } catch {
    return false;
  }
}

export function mapPhaseToOrbState(phase: VoiceActivity): OrbVisualState {
  switch (phase) {
    case 'LISTENING':
    case 'QUIET':
      return 'idle';
    case 'CAPTURING':
      return 'listen';
    case 'THINKING':
    case 'STARTING':
    case 'CHECKING':
      return 'think';
    case 'SPEAKING':
      return 'speak';
    case 'ERROR':
      return 'error';
    case 'OFF':
    case 'NO_BOT':
    case 'ENDED':
    case 'UNAVAILABLE':
    default:
      return 'muted';
  }
}

export function phaseUsesThinkingSheen(phase: VoiceActivity): boolean {
  return phase === 'THINKING' || phase === 'STARTING' || phase === 'CHECKING';
}

function prefersReducedMotion(): boolean {
  try {
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

export function createVoiceActivity(root: HTMLElement) {
  root.className = 'voice-activity u458-mini';
  root.hidden = true;
  root.setAttribute('role', 'status');
  root.setAttribute('aria-live', 'polite');
  root.setAttribute('aria-atomic', 'true');

  // v2 28px high-density 3D Fibonacci dot-sphere Canvas orb slot with graceful CSS fallback.
  const orbSlot = document.createElement('span');
  orbSlot.className = 'u458-orb-slot';
  orbSlot.setAttribute('aria-hidden', 'true');

  const canvas = document.createElement('canvas');
  canvas.className = 'u458-canvas';
  canvas.width = ORB_SIZE * 2;
  canvas.height = ORB_SIZE * 2;
  canvas.setAttribute('aria-hidden', 'true');

  const fallback = document.createElement('span');
  fallback.className = 'u458-fallback';
  fallback.setAttribute('aria-hidden', 'true');

  orbSlot.append(canvas, fallback);

  const name = document.createElement('span');
  name.className = 'voice-name';
  name.textContent = 'TINA';

  // Lucian #453 Thinking sheen target inside the label slot.
  const label = document.createElement('span');
  label.className = 'voice-label';
  const labelText = document.createElement('span');
  labelText.className = 'voice-label-text';
  label.appendChild(labelText);

  root.replaceChildren(orbSlot, name, label);

  let ctx: CanvasRenderingContext2D | null = null;
  if (typeof canvas.getContext === 'function') {
    try {
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }
  }
  if (!ctx) {
    root.dataset.canvas = 'fallback';
  }

  // Match native integer Retina DPR (2x on MacBook Retina) to eliminate non-integer resampling blur.
  const hostDpr = typeof window !== 'undefined' && typeof window.devicePixelRatio === 'number' ? window.devicePixelRatio : 2;
  const dpr = Math.max(2, Math.min(3, Math.round(hostDpr)));
  if (ctx) {
    canvas.width = Math.round(ORB_SIZE * dpr);
    canvas.height = Math.round(ORB_SIZE * dpr);
  }

  const dots = createLatticeDots(DOT_COUNT);
  const projected: ProjectedDot[] = dots.map(() => ({ x: 0, y: 0, z: 0, r: 1, a: 1, lum: 0.5 }));

  let expiry: ReturnType<typeof setTimeout> | undefined;
  let orbState: OrbVisualState = 'muted';
  const cur: OrbPhysics = { ...ORB_PRESETS.muted };
  let rotY = 0.35;
  let rotX = 0.22;
  let ringSpin = 0.4;
  let last = 0;
  let raf = 0;
  let lightTheme = isLightDocument();

  const isAnimatedState = (s: OrbVisualState): boolean => s !== 'muted' && s !== 'error';

  const draw = (t: number, dt: number, snap = false) => {
    const tg = ORB_PRESETS[orbState];
    const rm = prefersReducedMotion();
    const f = rm || snap ? 1 : 1 - Math.exp(-dt * 4.8);
    cur.spinY = lerp(cur.spinY, tg.spinY, f);
    cur.spinX = lerp(cur.spinX, tg.spinX, f);
    cur.breathAmp = lerp(cur.breathAmp, tg.breathAmp, f);
    cur.listenAmp = lerp(cur.listenAmp, tg.listenAmp, f);
    cur.speakAmp = lerp(cur.speakAmp, tg.speakAmp, f);
    cur.ringMix = lerp(cur.ringMix, tg.ringMix, f);
    cur.radiusScale = lerp(cur.radiusScale, tg.radiusScale, f);
    cur.brightness = lerp(cur.brightness, tg.brightness, f);
    cur.auraAlpha = lerp(cur.auraAlpha, tg.auraAlpha, f);

    if (!rm && !snap) {
      rotY += cur.spinY * dt;
      rotX = 0.22 + Math.sin(t * 0.42) * cur.spinX;
      ringSpin += cur.spinY * dt * 0.92;
    }

    if (!ctx) return;

    const pal = paletteForState(orbState, lightTheme);
    const cx = ORB_SIZE * 0.5;
    const cy = ORB_SIZE * 0.5;
    const baseRadius = ORB_SIZE * 0.38;
    const breath = rm || snap ? 0 : Math.sin(t * 1.55) * cur.breathAmp;
    const listenEnergy = rm || snap ? 0.5 : 0.52 + 0.28 * Math.sin(t * 2.9) + 0.2 * Math.sin(t * 6.3 + 1.4);
    const speakEnergy = rm || snap ? 0.62 : 0.62 + 0.24 * Math.sin(t * 5.8) + 0.14 * Math.sin(t * 10.7 + 0.9);

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, ORB_SIZE, ORB_SIZE);

    if (cur.auraAlpha > 0.005) {
      const auraR = baseRadius * (1.2 + breath * 1.4 + cur.speakAmp * 0.2 * speakEnergy);
      const aura = ctx.createRadialGradient(cx, cy, baseRadius * 0.05, cx, cy, auraR);
      const auraA = cur.auraAlpha * (lightTheme ? 0.65 : 1);
      aura.addColorStop(0, `rgba(${pal.base[0]}, ${pal.base[1]}, ${pal.base[2]}, ${auraA.toFixed(3)})`);
      aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = aura;
      ctx.beginPath();
      ctx.arc(cx, cy, auraR, 0, Math.PI * 2);
      ctx.fill();
    }

    const cosY = Math.cos(rotY);
    const sinY = Math.sin(rotY);
    const cosX = Math.cos(rotX);
    const sinX = Math.sin(rotX);
    const ringMix = cur.ringMix;
    const sphereR = baseRadius * (cur.radiusScale + breath);

    for (let i = 0; i < dots.length; i += 1) {
      const d = dots[i];
      let disp = 1;
      let crestLift = 0;

      if (cur.listenAmp > 0.002) {
        const lobeA = Math.sin(d.lon * 3 - t * 4.4) * Math.cos(d.lat * 2.2 + t * 2.1);
        const lobeB = Math.sin(d.lon * 5 + t * 3.1 + d.lobePhase) * Math.cos(d.lat * 3.8 - t * 3.3);
        const rawPeak = rm || snap
          ? Math.max(0, Math.sin(d.lon * 3) * Math.cos(d.lat * 2.2))
          : Math.max(0, lobeA * 0.6 + lobeB * 0.4 + 0.14);
        const spike = Math.pow(clamp(rawPeak, 0, 1.15), 1.45);
        disp += cur.listenAmp * listenEnergy * spike;
        crestLift += spike * clamp(cur.listenAmp / 0.24, 0, 1);
      }

      if (cur.speakAmp > 0.002) {
        const travel = rm || snap ? d.lat * 4.2 : d.lat * 4.8 - t * 8.2;
        const primaryBand = 0.5 + 0.5 * Math.sin(travel);
        const waveVal = Math.pow(primaryBand, 2.0) * (0.5 + 0.5 * Math.cos(d.lat * 0.95));
        disp += cur.speakAmp * speakEnergy * (waveVal - 0.14);
        crestLift += Math.pow(primaryBand, 2.6) * clamp(cur.speakAmp / 0.18, 0, 1) * 0.85;
      }

      const spx = d.sx * disp;
      const spy = d.sy * disp;
      const spz = d.sz * disp;
      const ryX = spx * cosY - spz * sinY;
      const ryZ = spx * sinY + spz * cosY;
      const sX = ryX;
      const sY = spy * cosX - ryZ * sinX;
      const sZ = spy * sinX + ryZ * cosX;

      const ra = d.ringAngle + ringSpin;
      const ringR = 1.02 + d.ringRadOffset;
      const rx0 = Math.cos(ra) * ringR;
      const rz0 = Math.sin(ra) * ringR;
      const ry0 = d.ringZOffset;
      const rX = rx0;
      const rY = ry0 * COS_TILT - rz0 * SIN_TILT;
      const rZ = ry0 * SIN_TILT + rz0 * COS_TILT;

      const x = lerp(sX, rX, ringMix);
      const y = lerp(sY, rY, ringMix);
      const z = lerp(sZ, rZ, ringMix);

      const scale = PERSP / (PERSP - z * 0.82);
      const depth = clamp((z + 1.05) / 2.1, 0, 1);
      const depthCurve = depth * depth * (0.76 + 0.24 * depth);

      const ndotl = clamp(sX * LIGHT_X + sY * LIGHT_Y + sZ * LIGHT_Z, 0, 1);
      const sphereShade = 0.26 + depthCurve * 0.54 + ndotl * 0.26 * (0.35 + 0.65 * depth);

      const cometAngle = d.ringAngle - (rm || snap ? 0.6 : t * 2.6);
      const comet = Math.pow(0.5 + 0.5 * Math.cos(cometAngle), 2.8);
      const ringShade = 0.24 + depthCurve * 0.42 + comet * 0.58;

      const lum = clamp(lerp(sphereShade, ringShade, ringMix) * cur.brightness * 0.92 + crestLift * 0.45, 0, 1);
      const radiusFactor = lerp(0.54 + depthCurve * 0.64, 0.62 + depthCurve * 0.44 + comet * 0.3, ringMix);
      const dotR = BASE_DOT_RADIUS * d.microSeed * scale * radiusFactor * (1 + crestLift * 0.24);
      const baseAlpha = lightTheme
        ? lerp(0.24 + depthCurve * 0.76, 0.38 + depthCurve * 0.56 + comet * 0.24, ringMix)
        : lerp(0.18 + depthCurve * 0.82, 0.28 + depthCurve * 0.56 + comet * 0.3, ringMix);

      projected[i].x = cx + x * sphereR * scale;
      projected[i].y = cy + y * sphereR * scale;
      projected[i].z = z;
      projected[i].r = Math.max(0.38, dotR);
      projected[i].a = clamp(baseAlpha + crestLift * 0.2, 0.16, 1);
      projected[i].lum = lum;
    }

    projected.sort((p1, p2) => p1.z - p2.z);
    for (let i = 0; i < projected.length; i += 1) {
      const p = projected[i];
      const [cr, cg, cb] = mixPaletteColor(p.lum, pal);
      ctx.fillStyle = `rgba(${cr}, ${cg}, ${cb}, ${p.a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
  };

  const stopLoop = () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    last = 0;
  };

  const isSurfaceVisible = (): boolean => {
    if (!root.isConnected || root.hidden) return false;
    if (typeof document !== 'undefined' && document.hidden) return false;
    if (typeof window !== 'undefined'
        && typeof window.innerWidth === 'number'
        && typeof window.innerHeight === 'number'
        && (window.innerWidth < 10 || window.innerHeight < 10)) {
      return false;
    }
    if (typeof root.getClientRects === 'function' && root.getClientRects().length === 0) {
      return false;
    }
    return true;
  };

  const frame = (now: number) => {
    if (!isSurfaceVisible() || !isAnimatedState(orbState) || prefersReducedMotion()) {
      stopLoop();
      return;
    }
    const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
    last = now;
    draw(now / 1000, dt);
    raf = requestAnimationFrame(frame);
  };

  const syncLoop = () => {
    lightTheme = isLightDocument();
    if (!isSurfaceVisible() || !isAnimatedState(orbState) || prefersReducedMotion()) {
      stopLoop();
      draw(0, 0, true);
      return;
    }
    if (!raf && typeof requestAnimationFrame === 'function') {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  };

  const onVisibilityChange = () => syncLoop();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('resize', onVisibilityChange);
  }
  let observer: IntersectionObserver | undefined;
  if (typeof IntersectionObserver === 'function') {
    observer = new IntersectionObserver(() => syncLoop());
    observer.observe(root);
  }
  let themeObserver: MutationObserver | undefined;
  if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && document.documentElement) {
    themeObserver = new MutationObserver(() => {
      lightTheme = isLightDocument();
      if (!raf) draw(0, 0, true);
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  function update(value: unknown, ended = false) {
    clearTimeout(expiry);
    const now = Date.now();
    const phase = voiceActivity(value, now, ended);
    const status = voiceActivityStatus(value, now, ended);
    const nextOrbState = mapPhaseToOrbState(phase);
    const sheen = phaseUsesThinkingSheen(phase);
    const prevState = orbState;
    const prevLabel = labelText.textContent;

    root.hidden = false;
    orbState = nextOrbState;

    if (root.dataset.phase !== phase || prevLabel !== status.label || root.dataset.s !== nextOrbState) {
      root.dataset.phase = phase;
      root.dataset.s = nextOrbState;
      root.dataset.sheen = sheen ? 'true' : 'false';
      root.title = status.title;
      labelText.textContent = status.label;
      root.setAttribute('aria-label', `TINA · ${status.label}`);

      if (!prefersReducedMotion() && prevLabel && prevLabel !== status.label && typeof labelText.animate === 'function') {
        labelText.animate(
          [{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }],
          { duration: 240, easing: 'cubic-bezier(.3,1.3,.5,1)' },
        );
      }
      if (prevState !== nextOrbState && !isAnimatedState(nextOrbState)) {
        draw(0, 0, true);
      }
    }

    syncLoop();

    if (!ended && value != null) {
      const observed = (value as any)?.runtime?.kws?.observed_at_ms ?? Date.now();
      const wait = Math.max(0, Math.min(VOICE_ACTIVITY_TTL, (typeof observed === 'number' ? observed : 0) + VOICE_ACTIVITY_TTL - Date.now()));
      if (wait > 0) expiry = setTimeout(() => update(null), wait);
    }
  }

  return {
    update,
    reset() {
      clearTimeout(expiry);
      stopLoop();
      orbState = 'muted';
      root.hidden = true;
      delete root.dataset.phase;
      delete root.dataset.s;
      delete root.dataset.sheen;
    },
    destroy() {
      clearTimeout(expiry);
      stopLoop();
      observer?.disconnect();
      observer = undefined;
      themeObserver?.disconnect();
      themeObserver = undefined;
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onVisibilityChange);
      }
    },
  };
}
