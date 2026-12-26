"use client";
/** Modern Oriental Tết Nguyên Đán Đinh Mùi 2027 decorative & interactive UI pieces.
 *  All decorative layers are pointer-events: none, aria-hidden, pure CSS/SVG, and honor
 *  both the user's "Hiệu ứng Tết" toggle and prefers-reduced-motion. */
import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { useTetEffects, useUiTheme } from "../../app/theme";
import { TetApricotIcon, TetLanternIcon, TetSealIcon } from "./TetIcons";

/** Pause CSS decorative animations whenever the browser tab is hidden (Animate UI rule A4). */
function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(false);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setHidden(document.visibilityState === "hidden");
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);
  return hidden;
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const sync = () => setReduced(mq.matches);
    sync();
    mq.addEventListener?.("change", sync);
    return () => mq.removeEventListener?.("change", sync);
  }, []);
  return reduced;
}

interface PetalSpec {
  id: number;
  kind: "mai" | "dao";
  leftPct: number;
  size: number;
  durationSec: number;
  delaySec: number;
  driftPx: number;
  opacity: number;
}

/** Deterministic, sparse 18-petal set (10 hoa mai vàng + 8 hoa đào hồng phai)
 *  so SSR/CSR stay consistent, frame cost stays negligible, and text is never obscured. */
const TET_PETALS: readonly PetalSpec[] = [
  { id: 1, kind: "mai", leftPct: 4, size: 11, durationSec: 17, delaySec: -2, driftPx: 26, opacity: 0.62 },
  { id: 2, kind: "dao", leftPct: 11, size: 9, durationSec: 21, delaySec: -9, driftPx: -22, opacity: 0.55 },
  { id: 3, kind: "mai", leftPct: 18, size: 12, durationSec: 19, delaySec: -14, driftPx: 30, opacity: 0.52 },
  { id: 4, kind: "dao", leftPct: 24, size: 10, durationSec: 23, delaySec: -4, driftPx: -18, opacity: 0.48 },
  { id: 5, kind: "mai", leftPct: 31, size: 9, durationSec: 16, delaySec: -11, driftPx: 20, opacity: 0.54 },
  { id: 6, kind: "dao", leftPct: 38, size: 11, durationSec: 22, delaySec: -7, driftPx: -28, opacity: 0.46 },
  { id: 7, kind: "mai", leftPct: 45, size: 10, durationSec: 18, delaySec: -16, driftPx: 24, opacity: 0.5 },
  { id: 8, kind: "dao", leftPct: 52, size: 9, durationSec: 24, delaySec: -3, driftPx: -20, opacity: 0.44 },
  { id: 9, kind: "mai", leftPct: 58, size: 12, durationSec: 20, delaySec: -12, driftPx: 28, opacity: 0.52 },
  { id: 10, kind: "dao", leftPct: 64, size: 10, durationSec: 17, delaySec: -6, driftPx: -24, opacity: 0.5 },
  { id: 11, kind: "mai", leftPct: 71, size: 11, durationSec: 22, delaySec: -18, driftPx: 22, opacity: 0.56 },
  { id: 12, kind: "dao", leftPct: 77, size: 9, durationSec: 19, delaySec: -8, driftPx: -26, opacity: 0.48 },
  { id: 13, kind: "mai", leftPct: 83, size: 12, durationSec: 16, delaySec: -1, driftPx: 18, opacity: 0.58 },
  { id: 14, kind: "dao", leftPct: 89, size: 10, durationSec: 23, delaySec: -15, driftPx: -22, opacity: 0.52 },
  { id: 15, kind: "mai", leftPct: 95, size: 11, durationSec: 18, delaySec: -5, driftPx: -16, opacity: 0.6 },
  { id: 16, kind: "mai", leftPct: 28, size: 8, durationSec: 25, delaySec: -19, driftPx: 16, opacity: 0.42 },
  { id: 17, kind: "dao", leftPct: 68, size: 8, durationSec: 20, delaySec: -13, driftPx: -14, opacity: 0.44 },
  { id: 18, kind: "mai", leftPct: 86, size: 9, durationSec: 24, delaySec: -10, driftPx: 14, opacity: 0.46 },
];

/** Six soft warm golden ambient motes rising lazily in the background. */
const TET_MOTES = [
  { id: 1, leftPct: 14, bottomPct: 12, durationSec: 14, delaySec: -3 },
  { id: 2, leftPct: 33, bottomPct: 8, durationSec: 18, delaySec: -11 },
  { id: 3, leftPct: 54, bottomPct: 16, durationSec: 16, delaySec: -6 },
  { id: 4, leftPct: 72, bottomPct: 10, durationSec: 19, delaySec: -14 },
  { id: 5, leftPct: 88, bottomPct: 18, durationSec: 15, delaySec: -8 },
  { id: 6, leftPct: 22, bottomPct: 26, durationSec: 20, delaySec: -1 },
] as const;

const DONG_SON_RAYS = Array.from({ length: 14 }, (_, i) => (i * 360) / 14);
const DONG_SON_BIRDS = Array.from({ length: 8 }, (_, i) => i * 45);

/** 2 delicate hanging Vietnamese silk lanterns.
 *  - variant="app": sits inline inside `.tina-web-topbar-right` before Capture so it NEVER overlaps text/buttons.
 *  - variant="landing": suspended cleanly below the landing navbar edge.
 *  Strictly pointer-events: none. */
export function TetHeaderLanterns({ variant = "app" }: { variant?: "app" | "landing" }) {
  const [uiTheme] = useUiTheme();
  const [effectsEnabled] = useTetEffects();
  const pageHidden = usePageHidden();
  const baseId = useId();
  if (uiTheme !== "tet-2027") return null;

  const gradA = `${baseId}-a`;
  const gradB = `${baseId}-b`;
  const lgW = variant === "app" ? 22 : 26;
  const lgH = variant === "app" ? 42 : 50;
  const smW = variant === "app" ? 17 : 20;
  const smH = variant === "app" ? 31 : 36;

  return (
    <div
      className={`tet-header-lanterns tet-header-lanterns--${variant}${effectsEnabled ? "" : " is-static"}${pageHidden ? " is-paused" : ""}`}
      aria-hidden="true"
    >
      {/* Tall primary crimson silk lantern */}
      <svg className="tet-lantern tet-lantern--lg" width={lgW} height={lgH} viewBox="0 0 28 54" fill="none">
        <line x1="14" y1="0" x2="14" y2="10" stroke="#B45309" strokeWidth="1.3" />
        <rect x="9.5" y="9.5" width="9" height="2.6" rx="1.2" fill="#D97706" />
        <ellipse cx="14" cy="22.5" rx="10" ry="11.2" fill={`url(#${gradA})`} />
        <ellipse cx="14" cy="22.5" rx="5.2" ry="11" stroke="#FDE68A" strokeOpacity="0.62" strokeWidth="0.95" />
        <line x1="14" y1="11.6" x2="14" y2="33.4" stroke="#FDE68A" strokeOpacity="0.48" strokeWidth="0.8" />
        <circle cx="14" cy="22.5" r="2.2" fill="#FDE68A" fillOpacity="0.3" />
        <rect x="10" y="33.2" width="8" height="2.4" rx="1.1" fill="#D97706" />
        <path d="M14 35.6v12.5M12 35.6l-1 8.8M16 35.6l1 8.8" stroke="#D97706" strokeWidth="1.1" strokeLinecap="round" />
        <circle cx="14" cy="39.2" r="1.35" fill="#B91C1C" stroke="#FDE68A" strokeWidth="0.7" />
        <defs>
          <radialGradient id={gradA} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(11 19) rotate(56) scale(17 15)">
            <stop stopColor="#DC2626" />
            <stop offset="0.6" stopColor="#B91C1C" />
            <stop offset="1" stopColor="#7F1D1D" />
          </radialGradient>
        </defs>
      </svg>

      {/* Smaller companion lantern at staggered height */}
      <svg className="tet-lantern tet-lantern--sm" width={smW} height={smH} viewBox="0 0 22 40" fill="none">
        <line x1="11" y1="0" x2="11" y2="6" stroke="#B45309" strokeWidth="1.15" />
        <rect x="7.5" y="5.6" width="7" height="2.1" rx="1" fill="#D97706" />
        <ellipse cx="11" cy="15.8" rx="7.8" ry="8.4" fill={`url(#${gradB})`} />
        <ellipse cx="11" cy="15.8" rx="4" ry="8.2" stroke="#FDE68A" strokeOpacity="0.58" strokeWidth="0.85" />
        <rect x="8" y="23.8" width="6" height="2" rx="0.9" fill="#D97706" />
        <path d="M11 25.8v9.5M9.5 25.8l-.7 6.5M12.5 25.8l.7 6.5" stroke="#D97706" strokeWidth="1" strokeLinecap="round" />
        <defs>
          <radialGradient id={gradB} cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(9 13) rotate(56) scale(13 11)">
            <stop stopColor="#E11D48" />
            <stop offset="0.65" stopColor="#B91C1C" />
            <stop offset="1" stopColor="#7F1D1D" />
          </radialGradient>
        </defs>
      </svg>
    </div>
  );
}

/** Vietnamese Heritage Hero Backdrop:
 *  - Trống Đồng Đông Sơn 14-ray sunburst medallion (slowly rotating watermark)
 *  - Stylized apricot & peach blossom branch at top-right
 *  - Auspicious Vietnamese cloud motif at bottom-left
 *  Ultra-delicate opacity (0.065–0.14) so typography stays effortlessly crisp. */
export function TetHeroDecor({ variant = "home" }: { variant?: "home" | "landing" }) {
  const [uiTheme] = useUiTheme();
  const [effectsEnabled] = useTetEffects();
  const pageHidden = usePageHidden();
  if (uiTheme !== "tet-2027") return null;

  return (
    <div
      className={`tet-hero-decor tet-hero-decor--${variant}${effectsEnabled ? "" : " is-static"}${pageHidden ? " is-paused" : ""}`}
      aria-hidden="true"
    >
      {/* Trống Đồng Đông Sơn bronze drum sunburst watermark */}
      <svg className="tet-dong-son-drum" viewBox="0 0 320 320" fill="none">
        <g stroke="#B45309">
          {/* Outer concentric heritage rings */}
          <circle cx="160" cy="160" r="150" strokeWidth="1.2" />
          <circle cx="160" cy="160" r="142" strokeWidth="0.9" strokeDasharray="3 4" />
          <circle cx="160" cy="160" r="124" strokeWidth="1.1" />
          <circle cx="160" cy="160" r="102" strokeWidth="0.9" strokeDasharray="5 4" />
          <circle cx="160" cy="160" r="78" strokeWidth="1.15" />
          <circle cx="160" cy="160" r="32" strokeWidth="1.2" />
          <circle cx="160" cy="160" r="22" strokeWidth="0.85" />
        </g>

        {/* 14-ray Đông Sơn Central Sunburst */}
        <g fill="#B45309">
          <circle cx="160" cy="160" r="14" fillOpacity="0.85" />
          {DONG_SON_RAYS.map((deg) => (
            <g key={deg} transform={`rotate(${deg} 160 160)`}>
              <path d="M160 83L166.5 130H153.5L160 83Z" fillOpacity="0.72" />
              <path d="M160 95L162.8 124H157.2L160 95Z" fill="#FAF7F2" fillOpacity="0.45" />
              {/* Inter-ray geometric peacock-eye chevron */}
              <circle cx="160" cy="108" r="2.2" transform="rotate(12.85 160 160)" fillOpacity="0.55" />
            </g>
          ))}
        </g>

        {/* Stylized Chim Lạc (Lạc bird) ceremonial flight ring */}
        <g stroke="#991B1B" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
          {DONG_SON_BIRDS.map((deg) => (
            <g key={deg} transform={`rotate(${deg} 160 160)`}>
              <path d="M148 47C154 44 162 44 170 48L178 46M158 46C155 40 151 38 146 39M163 47C166 52 170 54 175 53" />
              <circle cx="171.5" cy="46.5" r="1.2" fill="#B45309" stroke="none" />
            </g>
          ))}
        </g>
      </svg>

      {/* Top-right stylized apricot & peach blossom branch (cành hoa mai & đào cách điệu) */}
      <svg className="tet-hero-branch" viewBox="0 0 360 220" fill="none">
        <path
          d="M362 18C312 34 268 58 228 96C198 124 168 136 126 142M264 68C238 56 212 52 184 56M228 96C216 122 214 148 224 176M180 124C162 110 144 104 118 106"
          stroke="#991B1B"
          strokeWidth="2.4"
          strokeLinecap="round"
        />
        {[
          { cx: 294, cy: 48, r: 10 },
          { cx: 248, cy: 62, r: 8.5 },
          { cx: 196, cy: 56, r: 7 },
          { cx: 222, cy: 112, r: 11 },
          { cx: 164, cy: 118, r: 9.5 },
          { cx: 126, cy: 142, r: 8 },
          { cx: 222, cy: 166, r: 7.5 },
        ].map((flower, idx) => (
          <g key={idx} transform={`translate(${flower.cx}, ${flower.cy})`}>
            {[0, 72, 144, 216, 288].map((deg) => (
              <circle
                key={deg}
                cx={Math.cos((deg * Math.PI) / 180) * (flower.r * 0.62)}
                cy={Math.sin((deg * Math.PI) / 180) * (flower.r * 0.62)}
                r={flower.r * 0.56}
                fill={idx % 3 === 1 ? "#FB7185" : "#D97706"}
              />
            ))}
            <circle cx="0" cy="0" r={flower.r * 0.28} fill="#B91C1C" />
          </g>
        ))}
        <circle cx="318" cy="32" r="3.5" fill="#D97706" />
        <circle cx="146" cy="105" r="3.2" fill="#FB7185" />
        <circle cx="250" cy="144" r="3.2" fill="#D97706" />
      </svg>

      {/* Bottom-left auspicious Vietnamese cloud motif (vân mây ngũ sắc cách điệu) */}
      <svg className="tet-hero-cloud" viewBox="0 0 320 120" fill="none">
        <path
          d="M-12 96H186C205 96 218 85 218 71C218 58 206 47 191 47C186 47 181 48 177 51C172 28 150 12 124 12C102 12 83 24 75 42C68 38 60 36 52 36C33 36 18 49 16 66C11 64 5 63 -2 63"
          stroke="#B45309"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <path
          d="M28 96C28 84 38 75 50 75C60 75 68 82 68 91"
          stroke="#B91C1C"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <path
          d="M112 96C112 79 126 66 144 66C159 66 171 76 171 89"
          stroke="#D97706"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <path
          d="M196 96H278C290 96 298 89 298 80C298 71 290 65 280 65C276 65 273 66 270 68C266 55 254 46 239 46C227 46 217 52 212 61"
          stroke="#991B1B"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    </div>
  );
}

/** Refined seasonal Hero greeting badge with bilingual Lunar New Year lockup,
 *  subtle gold shimmer sheen, and click-to-sparkle delight. */
export function TetGreetingBadge({ lang = "vi" }: { lang?: "vi" | "en" }) {
  const [uiTheme] = useUiTheme();
  const [effectsEnabled] = useTetEffects();
  const reducedMotion = usePrefersReducedMotion();
  const [burstKey, setBurstKey] = useState(0);
  const timerRef = useRef<number>(0);

  useEffect(() => {
    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
    };
  }, []);

  if (uiTheme !== "tet-2027") return null;

  const primary =
    lang === "en"
      ? "Happy Lunar New Year 2027 · Đinh Mùi"
      : "Chúc Mừng Năm Mới 2027 · Đinh Mùi";
  const secondary = lang === "en" ? "Xuân An Khang" : "Happy Lunar New Year";
  const interactive = effectsEnabled && !reducedMotion;

  const triggerSparkle = () => {
    if (!interactive) return;
    if (timerRef.current) window.clearTimeout(timerRef.current);
    setBurstKey((n) => n + 1);
    timerRef.current = window.setTimeout(() => {
      setBurstKey(0);
      timerRef.current = 0;
    }, 820);
  };

  const inner = (
    <>
      <span className="tet-greeting-sheen" aria-hidden="true" />
      <span className="tet-greeting-seal" aria-hidden="true">
        <TetSealIcon size={17} />
      </span>
      <span className="tet-greeting-text">{primary}</span>
      <span className="tet-greeting-sep" aria-hidden="true">✦</span>
      <span className="tet-greeting-sub">{secondary}</span>
      <span className="tet-greeting-blossom" aria-hidden="true">
        <TetApricotIcon size={14} />
      </span>

      {interactive && burstKey > 0 && (
        <span key={burstKey} className="tet-sparkle-burst" aria-hidden="true">
          <i style={{ "--sx": "-28px", "--sy": "-18px", "--sc": "#F59E0B" } as CSSProperties} />
          <i style={{ "--sx": "-10px", "--sy": "-26px", "--sc": "#DC2626" } as CSSProperties} />
          <i style={{ "--sx": "14px", "--sy": "-24px", "--sc": "#FDE047" } as CSSProperties} />
          <i style={{ "--sx": "32px", "--sy": "-14px", "--sc": "#FB7185" } as CSSProperties} />
          <i style={{ "--sx": "22px", "--sy": "16px", "--sc": "#D97706" } as CSSProperties} />
          <i style={{ "--sx": "-20px", "--sy": "14px", "--sc": "#F59E0B" } as CSSProperties} />
        </span>
      )}
    </>
  );

  if (!interactive) {
    return (
      <div
        className="tet-greeting-badge is-static"
        aria-label={`${primary} — ${secondary}`}
        title={primary}
      >
        {inner}
      </div>
    );
  }

  return (
    <button
      type="button"
      className="tet-greeting-badge"
      aria-label={`${primary} — ${secondary}`}
      title="Chúc Mừng Năm Mới 2027 · Bấm để thả tia pháo hoa xuân"
      onClick={triggerSparkle}
    >
      {inner}
    </button>
  );
}

/** Sparse, gentle falling apricot & peach petals + warm golden spring motes across background.
 *  Pure CSS animations, zero canvas RAF loops, shared SVG defs, pauses when tab is hidden. */
export function TetPetalsLayer() {
  const [uiTheme] = useUiTheme();
  const [effectsEnabled] = useTetEffects();
  const pageHidden = usePageHidden();
  const baseId = useId();
  if (uiTheme !== "tet-2027" || !effectsEnabled) return null;

  const maiGradId = `${baseId}-mai`;
  const daoGradId = `${baseId}-dao`;

  return (
    <div className={`tet-petals-layer${pageHidden ? " is-paused" : ""}`} aria-hidden="true">
      <svg width="0" height="0" style={{ position: "absolute" }} aria-hidden="true">
        <defs>
          <linearGradient id={maiGradId} x1="2" y1="2" x2="14" y2="14" gradientUnits="userSpaceOnUse">
            <stop stopColor="#FDE047" />
            <stop offset="1" stopColor="#D97706" />
          </linearGradient>
          <linearGradient id={daoGradId} x1="2" y1="2" x2="14" y2="14" gradientUnits="userSpaceOnUse">
            <stop stopColor="#FECDD3" />
            <stop offset="1" stopColor="#FB7185" />
          </linearGradient>
        </defs>
      </svg>
      {TET_PETALS.map((p) => (
        <span
          key={p.id}
          className={`tet-petal tet-petal--${p.kind}`}
          style={
            {
              left: `${p.leftPct}%`,
              width: `${p.size}px`,
              height: `${p.size}px`,
              "--tet-dur": `${p.durationSec}s`,
              "--tet-delay": `${p.delaySec}s`,
              "--tet-drift": `${p.driftPx}px`,
              "--tet-op": p.opacity,
            } as CSSProperties
          }
        >
          <svg viewBox="0 0 16 16" fill="none" width="100%" height="100%">
            {p.kind === "mai" ? (
              <path
                d="M8 1.5C11.4 2.4 13.8 5.5 13 9.1C12.2 12.6 9.1 14.7 6 13.9C3.2 13.1 2.1 9.8 3.2 6.5C4.1 3.7 6 2 8 1.5Z"
                fill={`url(#${maiGradId})`}
              />
            ) : (
              <path
                d="M8 1.8C11.6 3 13.6 6.5 12.2 10.2C11.1 13 8.1 14.5 5.4 13.5C3.1 12.6 2.5 9.2 3.8 6.2C4.8 3.8 6.4 2.3 8 1.8Z"
                fill={`url(#${daoGradId})`}
              />
            )}
          </svg>
        </span>
      ))}
      {TET_MOTES.map((m) => (
        <span
          key={`mote-${m.id}`}
          className="tet-golden-mote"
          style={
            {
              left: `${m.leftPct}%`,
              bottom: `${m.bottomPct}%`,
              "--mote-dur": `${m.durationSec}s`,
              "--mote-delay": `${m.delaySec}s`,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}

/** Compact toggle pill kept for the public Landing page header. */
export function TetQuickToggle({ compact = false }: { compact?: boolean }) {
  const [uiTheme, , toggleTet] = useUiTheme();
  const active = uiTheme === "tet-2027";

  return (
    <button
      type="button"
      className={`tet-quick-toggle${active ? " is-active" : ""}${compact ? " is-compact" : ""}`}
      aria-pressed={active}
      aria-label={active ? "Tắt giao diện Tết (quay về Default)" : "Bật giao diện Tết Đinh Mùi 2027"}
      title={active ? "Theme Tết đang bật · Bấm để về Default" : "Chuyển sang theme Tết Đinh Mùi 2027"}
      onClick={toggleTet}
    >
      <span className="tet-quick-toggle-icon" aria-hidden="true">
        {active ? <TetLanternIcon size={15} /> : <TetApricotIcon size={14} />}
      </span>
      <span className="tet-quick-toggle-label">{active ? "Tết" : "Tết 2027"}</span>
    </button>
  );
}
