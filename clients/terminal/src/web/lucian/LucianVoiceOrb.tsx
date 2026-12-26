"use client";
// Lucian UX/UI Prompt #458 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#458
// v2 — High-density monochrome Mint 3D Fibonacci dot-sphere Canvas Voice Orb:
// - ~1,020 uniform micro-dots at hero scale (adaptive count for compact 34–48px strips)
// - Lambertian upper-left lighting + exponential back-hemisphere depth occlusion
// - Smooth spring morphs: idle breathing sphere, radial sound-spike listening waves (no radar stroke),
//   single razor-tight tilted spinning orbital ring with comet arc (thinking), and pole-to-pole
//   traveling speech waves (speaking). Supports dark/light themes, live `audioLevel`, reduced motion.
import { useEffect, useId, useRef, type CSSProperties } from "react";
import { useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import "./lucian-458.css";

export type VoiceOrbState = "idle" | "listen" | "think" | "speak";
export type VoiceOrbLayout = "inline" | "centered";

interface OrbDot {
  /** Unit Fibonacci sphere normal */
  sx: number;
  sy: number;
  sz: number;
  lat: number;
  lon: number;
  /** Single crisp orbital ring coordinates for the thinking morph */
  ringAngle: number;
  ringRadOffset: number;
  ringZOffset: number;
  /** Subtle deterministic variation */
  phase: number;
  microSeed: number;
  /** Pre-computed acoustic lobe cluster angle */
  lobePhase: number;
}

interface ProjectedDot {
  x: number;
  y: number;
  z: number;
  r: number;
  a: number;
  /** 0 = shadow base tone, 1 = crisp mint-white highlight crest */
  lum: number;
}

interface OrbStateTarget {
  spinY: number;
  spinX: number;
  breathAmp: number;
  listenAmp: number;
  speakAmp: number;
  ringMix: number;
  radiusScale: number;
  dotScale: number;
  brightness: number;
  auraAlpha: number;
}

const ORB_TARGETS: Record<VoiceOrbState, OrbStateTarget> = {
  idle: {
    spinY: 0.22,
    spinX: 0.06,
    breathAmp: 0.024,
    listenAmp: 0,
    speakAmp: 0,
    ringMix: 0,
    radiusScale: 0.94,
    dotScale: 1.0,
    brightness: 0.9,
    auraAlpha: 0.075,
  },
  listen: {
    spinY: 0.42,
    spinX: 0.09,
    breathAmp: 0.01,
    listenAmp: 0.23,
    speakAmp: 0,
    ringMix: 0,
    radiusScale: 0.96,
    dotScale: 1.04,
    brightness: 1.04,
    auraAlpha: 0.11,
  },
  think: {
    spinY: 2.85,
    spinX: 0.04,
    breathAmp: 0.006,
    listenAmp: 0,
    speakAmp: 0,
    ringMix: 1,
    radiusScale: 0.98,
    dotScale: 1.06,
    brightness: 1.08,
    auraAlpha: 0.09,
  },
  speak: {
    spinY: 0.56,
    spinX: 0.1,
    breathAmp: 0.006,
    listenAmp: 0,
    speakAmp: 0.16,
    ringMix: 0,
    radiusScale: 0.97,
    dotScale: 1.05,
    brightness: 1.12,
    auraAlpha: 0.125,
  },
};

type RgbTuple = readonly [number, number, number];
interface OrbPalette {
  shadow: RgbTuple;
  base: RgbTuple;
  crest: RgbTuple;
}

// Cohesive single-hue Mint palette matching TINA across all 4 states (no rainbow jumping)
const DARK_PALETTE: OrbPalette = {
  shadow: [42, 128, 106],
  base: [145, 215, 190],
  crest: [222, 249, 237],
};

const LIGHT_PALETTE: OrbPalette = {
  shadow: [108, 176, 158],
  base: [23, 107, 91],
  crest: [12, 74, 62],
};

// Tet 2027 Crimson/Gold fallback tuples (dynamically resolved from CSS theme tokens when available)
const TET_DARK_FALLBACK: OrbPalette = {
  shadow: [153, 27, 27],
  base: [245, 158, 11],
  crest: [254, 243, 199],
};

const TET_LIGHT_FALLBACK: OrbPalette = {
  shadow: [217, 119, 6],
  base: [185, 28, 28],
  crest: [127, 29, 29],
};

function parseCssColorRgb(value: string): RgbTuple | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(trimmed);
  if (hex) {
    const raw = hex[1];
    if (raw.length === 3) {
      return [
        parseInt(raw[0] + raw[0], 16),
        parseInt(raw[1] + raw[1], 16),
        parseInt(raw[2] + raw[2], 16),
      ];
    }
    return [
      parseInt(raw.slice(0, 2), 16),
      parseInt(raw.slice(2, 4), 16),
      parseInt(raw.slice(4, 6), 16),
    ];
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(trimmed);
  if (rgb) {
    return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  }
  return null;
}

function resolveOrbPalette(light: boolean, uiTheme: string | null): OrbPalette {
  if (uiTheme === "tet-2027") {
    const fallback = light ? TET_LIGHT_FALLBACK : TET_DARK_FALLBACK;
    if (typeof window !== "undefined" && typeof window.getComputedStyle === "function" && typeof document !== "undefined") {
      try {
        const cs = window.getComputedStyle(document.documentElement);
        const crimson = parseCssColorRgb(cs.getPropertyValue("--tet-crimson"));
        const crimsonDeep = parseCssColorRgb(cs.getPropertyValue("--tet-crimson-deep"));
        const gold = parseCssColorRgb(cs.getPropertyValue("--tet-gold"));
        if (crimson && gold) {
          return light
            ? { shadow: gold, base: crimson, crest: crimsonDeep ?? fallback.crest }
            : { shadow: crimsonDeep ?? crimson, base: gold, crest: fallback.crest };
        }
      } catch { /* fall through to theme fallback */ }
    }
    return fallback;
  }
  return light ? LIGHT_PALETTE : DARK_PALETTE;
}

const STATE_LABELS: Record<VoiceOrbState, string> = {
  idle: "Voice Agent ready",
  listen: "Listening for “Tina ơi”",
  think: "Preparing spoken reply…",
  speak: "Speaking in meeting…",
};

const CENTERED_DEFAULT_LABELS: Record<VoiceOrbState, string> = {
  idle: "Tap to speak",
  listen: "Listening",
  think: "Thinking",
  speak: "Speaking",
};

// Upper-left-front directional light for clean 3D halftone sphere shading
const LIGHT_X = -0.39;
const LIGHT_Y = -0.52;
const LIGHT_Z = 0.76;

const RING_TILT = 0.42; // ~24° crisp orbital angle
const COS_TILT = Math.cos(RING_TILT);
const SIN_TILT = Math.sin(RING_TILT);
const PERSP = 3.4;

function dotCountForSize(size: number): number {
  if (size <= 32) return 104;
  if (size <= 52) return 220;
  if (size <= 90) return 460;
  if (size <= 140) return 720;
  return 1020;
}

function baseDotRadiusForSize(size: number): number {
  // Crisp Retina-snapped micro-dot sizing per orb diameter (avoids sub-pixel haze)
  if (size <= 32) return 0.72;
  if (size <= 52) return 0.76;
  if (size <= 90) return 0.84;
  if (size <= 140) return 0.98;
  return 1.24;
}

function effectiveDprForSize(size: number): number {
  const hostDpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
  // Match native integer DPR on Retina displays so circles never blur from 3x->2x downsampling
  if (size <= 64) return Math.max(2, Math.min(3, Math.round(hostDpr)));
  return Math.min(2, Math.max(1, hostDpr));
}

function pseudoHash(seed: number): number {
  const raw = Math.sin(seed * 127.1 + 311.7) * 43758.5453123;
  return raw - Math.floor(raw);
}

function createLatticeDots(count: number): OrbDot[] {
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const dots: OrbDot[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    // Slightly inset poles so dots never pile up awkwardly at y = ±1
    const y = 1 - ((i + 0.5) / count) * 2;
    const radial = Math.sqrt(Math.max(0, 1 - y * y));
    const lon = goldenAngle * i;
    const sx = Math.cos(lon) * radial;
    const sz = Math.sin(lon) * radial;
    const lat = Math.asin(Math.max(-1, Math.min(1, y)));

    // Single razor-tight tilted ring profile (soft Gaussian radial spread ±0.028)
    const u1 = Math.max(1e-4, pseudoHash(i * 1.13 + 0.7));
    const u2 = pseudoHash(i * 2.71 + 1.9);
    const gauss = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    const gauss2 = Math.sqrt(-2 * Math.log(u1)) * Math.sin(2 * Math.PI * u2);

    const ringAngle = (i / count) * Math.PI * 2;
    const p = pseudoHash(i * 3.17 + 4.3);

    dots[i] = {
      sx,
      sy: y,
      sz,
      lat,
      lon,
      ringAngle,
      ringRadOffset: gauss * 0.026,
      ringZOffset: gauss2 * 0.02,
      phase: p * Math.PI * 2,
      microSeed: 0.94 + p * 0.12, // uniform micro-dot aesthetic (no confetti variance)
      lobePhase: Math.sin(lon * 3 + y * 4) * Math.PI,
    };
  }
  return dots;
}

function isLightDocument(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "light";
}

function activeUiTheme(): string | null {
  if (typeof document === "undefined") return null;
  return document.documentElement.getAttribute("data-ui-theme");
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function mixPaletteColor(
  lum: number,
  pal: OrbPalette,
): [number, number, number] {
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

function renderOrbCanvasFrame(params: {
  ctx: CanvasRenderingContext2D;
  size: number;
  dpr: number;
  dots: OrbDot[];
  projected: ProjectedDot[];
  cur: OrbStateTarget;
  rotY: number;
  rotX: number;
  ringSpin: number;
  t: number;
  light: boolean;
  uiTheme?: string | null;
  palette?: OrbPalette;
  reduced: boolean;
  audioLevel?: number;
}) {
  const { ctx, size, dpr, dots, projected, cur, rotY, rotX, ringSpin, t, light, uiTheme = null, palette, reduced, audioLevel } = params;
  const pal = palette ?? resolveOrbPalette(light, uiTheme);
  const isCompactOrb = size <= 64;
  const baseRadius = size * (isCompactOrb ? 0.37 : 0.36);
  const baseDotRadius = baseDotRadiusForSize(size);

  const hasExt = typeof audioLevel === "number" && Number.isFinite(audioLevel);
  const extLevel = hasExt ? clamp(audioLevel, 0, 1) : 0;

  // Organic energy envelopes when no live microphone stream amplitude is supplied
  const listenEnergy = reduced
    ? 0.5
    : hasExt
      ? 0.28 + extLevel * 1.05
      : 0.52 + 0.28 * Math.sin(t * 2.9) + 0.2 * Math.sin(t * 6.3 + 1.4);
  const speakEnergy = reduced
    ? 0.62
    : hasExt
      ? 0.28 + extLevel * 1.1
      : 0.62 + 0.24 * Math.sin(t * 5.8) + 0.14 * Math.sin(t * 10.7 + 0.9);
  const breath = reduced ? 0 : Math.sin(t * 1.55) * cur.breathAmp;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, size, size);

  const cx = size * 0.5;
  const cy = size * 0.5;

  // Whisper-soft inner volumetric glow (never a foggy outer halo)
  const auraR = baseRadius * (1.18 + breath * 1.4 + cur.speakAmp * 0.22 * speakEnergy);
  const aura = ctx.createRadialGradient(cx, cy, baseRadius * 0.04, cx, cy, auraR);
  const auraA = cur.auraAlpha * (light ? 0.65 : 1);
  aura.addColorStop(0, `rgba(${pal.base[0]}, ${pal.base[1]}, ${pal.base[2]}, ${auraA.toFixed(3)})`);
  aura.addColorStop(0.58, `rgba(${pal.base[0]}, ${pal.base[1]}, ${pal.base[2]}, ${(auraA * 0.22).toFixed(3)})`);
  aura.addColorStop(1, "rgba(0, 0, 0, 0)");
  ctx.fillStyle = aura;
  ctx.beginPath();
  ctx.arc(cx, cy, auraR, 0, Math.PI * 2);
  ctx.fill();

  const cosY = Math.cos(rotY);
  const sinY = Math.sin(rotY);
  const cosX = Math.cos(rotX);
  const sinX = Math.sin(rotX);
  const ringMix = cur.ringMix;
  const sphereR = baseRadius * (cur.radiusScale + breath);

  for (let i = 0; i < dots.length; i += 1) {
    const d = dots[i];

    // 1. Surface displacement strictly along the dot's normal (sphere silhouette stays razor sharp)
    let disp = 1;
    let crestLift = 0;

    // Listening: localized acoustic peaks jumping outward on the sphere (NO fake stroke circle!)
    if (cur.listenAmp > 0.002) {
      const lobeA = Math.sin(d.lon * 3 - t * 4.4) * Math.cos(d.lat * 2.2 + t * 2.1);
      const lobeB = Math.sin(d.lon * 5 + t * 3.1 + d.lobePhase) * Math.cos(d.lat * 3.8 - t * 3.3);
      const rawPeak = reduced
        ? Math.max(0, Math.sin(d.lon * 3) * Math.cos(d.lat * 2.2))
        : Math.max(0, lobeA * 0.6 + lobeB * 0.4 + 0.14);
      const spike = Math.pow(clamp(rawPeak, 0, 1.15), 1.45);
      disp += cur.listenAmp * listenEnergy * spike;
      crestLift += spike * clamp(cur.listenAmp / 0.23, 0, 1);
    }

    // Speaking: clean harmonic wave ridges traveling continuously from south pole to north pole
    if (cur.speakAmp > 0.002) {
      const travel = reduced ? d.lat * 4.2 : d.lat * 4.8 - t * 8.2;
      const primaryBand = 0.5 + 0.5 * Math.sin(travel);
      const secondaryBand = 0.5 + 0.5 * Math.sin(d.lat * 2.4 + t * 4.6 + d.lon * 0.45);
      const ridge = Math.pow(primaryBand, 2.0) * 0.72 + secondaryBand * 0.28;
      // Softly accentuate equatorial speech belt while keeping poles composed
      const latMask = 0.48 + 0.52 * Math.cos(d.lat * 0.95);
      const waveVal = ridge * latMask;
      disp += cur.speakAmp * speakEnergy * (waveVal - 0.16);
      crestLift += Math.pow(primaryBand, 2.6) * clamp(cur.speakAmp / 0.16, 0, 1) * 0.85;
    }

    const spx = d.sx * disp;
    const spy = d.sy * disp;
    const spz = d.sz * disp;

    // Rotate sphere around Y then X
    const ryX = spx * cosY - spz * sinY;
    const ryZ = spx * sinY + spz * cosY;
    const sX = ryX;
    const sY = spy * cosX - ryZ * sinX;
    const sZ = spy * sinX + ryZ * cosX;

    // 2. Single crisp tilted orbital ring with luminous sweeping comet arc (Thinking morph)
    const ra = d.ringAngle + ringSpin;
    const ringR = 1.02 + d.ringRadOffset;
    const rx0 = Math.cos(ra) * ringR;
    const rz0 = Math.sin(ra) * ringR;
    const ry0 = d.ringZOffset + (reduced ? 0 : Math.sin(ra * 2 - t * 2.8) * 0.018);
    const rX = rx0;
    const rY = ry0 * COS_TILT - rz0 * SIN_TILT;
    const rZ = ry0 * SIN_TILT + rz0 * COS_TILT;

    // 3. Smooth morph between sphere and tight spinning ring
    const x = lerp(sX, rX, ringMix);
    const y = lerp(sY, rY, ringMix);
    const z = lerp(sZ, rZ, ringMix);

    const scale = PERSP / (PERSP - z * 0.82);

    // Volumetric 3D depth occlusion: back hemisphere recedes sharply into soft pin-dots
    const depth = clamp((z + 1.05) / 2.1, 0, 1);
    const depthCurve = depth * depth * (0.76 + 0.24 * depth);

    // Lambertian directional shading from upper-left-front light
    const ndotl = clamp(sX * LIGHT_X + sY * LIGHT_Y + sZ * LIGHT_Z, 0, 1);
    const sphereShade = 0.22 + depthCurve * 0.56 + ndotl * 0.28 * (0.35 + 0.65 * depth);

    // Comet brightness head traveling around the thinking orbital ring
    const cometAngle = d.ringAngle - (reduced ? 0.6 : t * 2.6);
    const comet = Math.pow(0.5 + 0.5 * Math.cos(cometAngle), 2.8);
    const ringShade = 0.22 + depthCurve * 0.42 + comet * 0.58;

    const shade = lerp(sphereShade, ringShade, ringMix);
    const compactBoost = isCompactOrb ? 1.1 : 1.0;
    const lum = clamp(shade * cur.brightness * 0.78 * compactBoost + crestLift * 0.46, 0, 1);

    const radiusFactor = lerp(
      (isCompactOrb ? 0.42 : 0.46) + depthCurve * (isCompactOrb ? 0.78 : 0.72),
      0.56 + depthCurve * 0.46 + comet * 0.34,
      ringMix,
    );
    const dotR = baseDotRadius * d.microSeed * cur.dotScale * scale * radiusFactor * (1 + crestLift * 0.26);

    const baseAlpha = light
      ? lerp((isCompactOrb ? 0.22 : 0.1) + depthCurve * (isCompactOrb ? 0.76 : 0.84), 0.34 + depthCurve * 0.56 + comet * 0.26, ringMix)
      : lerp((isCompactOrb ? 0.16 : 0.065) + depthCurve * (isCompactOrb ? 0.82 : 0.88), 0.24 + depthCurve * 0.56 + comet * 0.34, ringMix);
    const alpha = clamp(baseAlpha * (0.85 + 0.15 * cur.brightness) + crestLift * 0.22, isCompactOrb ? 0.14 : 0.05, 0.99);

    projected[i].x = cx + x * sphereR * scale;
    projected[i].y = cy + y * sphereR * scale;
    projected[i].z = z;
    projected[i].r = Math.max(isCompactOrb ? 0.38 : 0.48, dotR);
    projected[i].a = alpha;
    projected[i].lum = lum;
  }

  // Sort back-to-front in place (zero per-frame heap allocation)
  projected.sort((p1, p2) => p1.z - p2.z);

  for (let i = 0; i < projected.length; i += 1) {
    const p = projected[i];
    const [cr, cg, cb] = mixPaletteColor(p.lum, pal);
    ctx.fillStyle = `rgba(${cr}, ${cg}, ${cb}, ${p.a.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function LucianVoiceOrb({
  state,
  label,
  sublabel,
  size = 36,
  layout = "inline",
  audioLevel,
  ariaLabel,
  onClick,
}: {
  state: VoiceOrbState;
  label?: string;
  sublabel?: string;
  size?: number;
  layout?: VoiceOrbLayout;
  /** Optional normalized live audio energy (0..1) modulating listening/speaking waves */
  audioLevel?: number;
  ariaLabel?: string;
  onClick?: () => void;
}) {
  const statusId = useId();
  const reduced = useShouldReduceMotion();
  const stateRef = useRef<VoiceOrbState>(state);
  stateRef.current = state;
  const audioRef = useRef<number | undefined>(audioLevel);
  audioRef.current = audioLevel;
  const lightRef = useRef<boolean>(isLightDocument());
  const uiThemeRef = useRef<string | null>(activeUiTheme());

  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    if (!root || !canvas) return;

    const ctx =
      typeof canvas.getContext === "function"
        ? (() => {
            try {
              return canvas.getContext("2d");
            } catch {
              return null;
            }
          })()
        : null;

    if (!ctx) {
      root.dataset.canvas = "fallback";
      return;
    }
    delete root.dataset.canvas;

    const dpr = effectiveDprForSize(size);
    const px = Math.round(size * dpr);
    canvas.width = px;
    canvas.height = px;

    const dots = createLatticeDots(dotCountForSize(size));
    const projected: ProjectedDot[] = dots.map(() => ({ x: 0, y: 0, z: 0, r: 1, a: 1, lum: 0.5 }));
    const cur: OrbStateTarget = { ...ORB_TARGETS[stateRef.current] };

    let rotY = 0;
    let rotX = 0.22;
    let ringSpin = 0;
    let last = 0;
    let raf = 0;
    let inView = true;

    let palette = resolveOrbPalette(lightRef.current, uiThemeRef.current);

    const paintStatic = () => {
      const staticCur: OrbStateTarget = { ...ORB_TARGETS[stateRef.current] };
      renderOrbCanvasFrame({
        ctx,
        size,
        dpr,
        dots,
        projected,
        cur: staticCur,
        rotY: 0.35,
        rotX: 0.22,
        ringSpin: 0.5,
        t: 0.9,
        light: lightRef.current,
        uiTheme: uiThemeRef.current,
        palette,
        reduced: true,
        audioLevel: audioRef.current,
      });
    };

    if (reduced || typeof window.requestAnimationFrame !== "function") {
      paintStatic();
      const themeObs =
        typeof MutationObserver === "function"
          ? new MutationObserver(() => {
              lightRef.current = isLightDocument();
              uiThemeRef.current = activeUiTheme();
              palette = resolveOrbPalette(lightRef.current, uiThemeRef.current);
              paintStatic();
            })
          : null;
      themeObs?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-ui-theme"] });
      return () => themeObs?.disconnect();
    }

    const stopLoop = () => {
      if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
      last = 0;
    };

    const frame = (now: number) => {
      raf = 0;
      if (!inView || document.visibilityState === "hidden") return;
      const dt = last ? Math.min(0.05, (now - last) / 1000) : 0.016;
      last = now;
      const t = now / 1000;

      const tg = ORB_TARGETS[stateRef.current];
      const f = 1 - Math.exp(-dt * 4.8);
      cur.spinY = lerp(cur.spinY, tg.spinY, f);
      cur.spinX = lerp(cur.spinX, tg.spinX, f);
      cur.breathAmp = lerp(cur.breathAmp, tg.breathAmp, f);
      cur.listenAmp = lerp(cur.listenAmp, tg.listenAmp, f);
      cur.speakAmp = lerp(cur.speakAmp, tg.speakAmp, f);
      cur.ringMix = lerp(cur.ringMix, tg.ringMix, f);
      cur.radiusScale = lerp(cur.radiusScale, tg.radiusScale, f);
      cur.dotScale = lerp(cur.dotScale, tg.dotScale, f);
      cur.brightness = lerp(cur.brightness, tg.brightness, f);
      cur.auraAlpha = lerp(cur.auraAlpha, tg.auraAlpha, f);

      rotY += cur.spinY * dt;
      rotX = 0.22 + Math.sin(t * 0.42) * cur.spinX;
      ringSpin += cur.spinY * dt * 0.92;

      renderOrbCanvasFrame({
        ctx,
        size,
        dpr,
        dots,
        projected,
        cur,
        rotY,
        rotX,
        ringSpin,
        t,
        light: lightRef.current,
        uiTheme: uiThemeRef.current,
        palette,
        reduced: false,
        audioLevel: audioRef.current,
      });

      raf = window.requestAnimationFrame(frame);
    };

    const syncLoop = () => {
      if (inView && document.visibilityState !== "hidden") {
        if (!raf) raf = window.requestAnimationFrame(frame);
      } else {
        stopLoop();
      }
    };

    const onVisibilityChange = () => syncLoop();
    document.addEventListener("visibilitychange", onVisibilityChange);

    const themeObs =
      typeof MutationObserver === "function"
        ? new MutationObserver(() => {
            lightRef.current = isLightDocument();
            uiThemeRef.current = activeUiTheme();
            palette = resolveOrbPalette(lightRef.current, uiThemeRef.current);
          })
        : null;
    themeObs?.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-ui-theme"] });

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver === "function") {
      io = new IntersectionObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        inView = entry.isIntersecting;
        syncLoop();
      });
      io.observe(root);
    }

    syncLoop();
    return () => {
      stopLoop();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      themeObs?.disconnect();
      io?.disconnect();
    };
  }, [reduced, size]);

  // Repaint crisp static frame under reduced-motion when `state` changes
  useEffect(() => {
    if (!reduced) return;
    const canvas = canvasRef.current;
    if (!canvas || typeof canvas.getContext !== "function") return;
    let ctx: CanvasRenderingContext2D | null = null;
    try {
      ctx = canvas.getContext("2d");
    } catch {
      ctx = null;
    }
    if (!ctx) return;
    const dpr = effectiveDprForSize(size);
    const dots = createLatticeDots(dotCountForSize(size));
    const projected: ProjectedDot[] = dots.map(() => ({ x: 0, y: 0, z: 0, r: 1, a: 1, lum: 0.5 }));
    renderOrbCanvasFrame({
      ctx,
      size,
      dpr,
      dots,
      projected,
      cur: { ...ORB_TARGETS[state] },
      rotY: 0.35,
      rotX: 0.22,
      ringSpin: 0.5,
      t: 0.9,
      light: isLightDocument(),
      uiTheme: activeUiTheme(),
      reduced: true,
      audioLevel: audioRef.current,
    });
  }, [reduced, size, state]);

  const statusText =
    label ?? (layout === "centered" ? CENTERED_DEFAULT_LABELS[state] : STATE_LABELS[state]);

  return (
    <div
      ref={rootRef}
      className={`ux u458 ${layout === "centered" ? "is-centered" : ""}`}
      data-s={state}
      data-state={state}
      data-layout={layout}
      data-testid="lucian-voice-orb"
      style={{ "--u458-size": `${size}px` } as CSSProperties}
    >
      <button
        type="button"
        className="u458-b"
        aria-label={ariaLabel ?? "Voice assistant status"}
        aria-describedby={statusId}
        onClick={onClick}
      >
        <canvas
          ref={canvasRef}
          className="u458-canvas"
          width={size * 2}
          height={size * 2}
          aria-hidden="true"
        />
        <span className="u458-fallback" aria-hidden="true" />
      </button>
      <div className="u458-copy">
        <p id={statusId} className="u458-st" role="status" aria-live="polite">
          {statusText}
        </p>
        {sublabel && <span className="u458-sub">{sublabel}</span>}
      </div>
    </div>
  );
}
