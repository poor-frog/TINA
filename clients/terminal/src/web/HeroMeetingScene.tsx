"use client";
/** HeroMeetingScene — Upgraded interactive hand-drawn ink illustration for the TINA landing hero.
 *  Keeps the signature stick-figure table + rolling CRT bot layers (`hero-table.png`, `hero-bot.png`,
 *  `hero-bubble-1/2/3.png`, `hero-puff.png`), adds living CRT states (gaze sparkle, listening radar,
 *  speaking equalizer, Wiki-synced checkmark), hand-drawn ink acoustics/notes overlays, comic-tail
 *  speech bubbles anchored upward so faces are never covered, and a borderless editorial beat bar. */
import { useCallback, useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { LANDING_COPY, type LandingLang, type SceneBeatId } from "./landingCopy";
import styles from "./heroMeetingScene.module.css";

const BEAT_ORDER: readonly SceneBeatId[] = ["minh", "linh", "tina-reply", "lan"];

const BEAT_SHORT_LABEL: Record<LandingLang, Record<SceneBeatId, string>> = {
  vi: {
    minh: "Minh",
    linh: "Linh",
    "tina-reply": "TINA",
    lan: "Lan",
  },
  en: {
    minh: "Minh",
    linh: "Linh",
    "tina-reply": "TINA",
    lan: "Lan",
  },
};

function CrtScreenContent({
  mode,
  cx,
  cy,
  scale = 1,
}: {
  mode: "idle" | "listening" | "speaking" | "synced";
  cx: number;
  cy: number;
  scale?: number;
}) {
  if (mode === "speaking") {
    const barW = 5 * scale;
    const gap = 9 * scale;
    const heights = [20, 32, 38, 28, 22];
    const startX = cx - gap * 2 - barW / 2;
    const baseY = cy + 18 * scale;
    return (
      <g className={styles.crtGazeSoft}>
        {heights.map((h, i) => {
          const scaledH = h * scale;
          return (
            <rect
              key={i}
              x={startX + i * gap}
              y={baseY - scaledH}
              width={barW}
              height={scaledH}
              rx={2}
              className={`${styles.eqBar} ${styles[`eqBar${i + 1}`]}`}
            />
          );
        })}
      </g>
    );
  }

  if (mode === "listening") {
    return (
      <g className={styles.crtGazeMid}>
        <circle cx={cx} cy={cy} r={8 * scale} className={styles.listenCore} />
        <circle cx={cx} cy={cy} r={16 * scale} className={styles.listenRing} />
        <circle cx={cx} cy={cy} r={24 * scale} className={`${styles.listenRing} ${styles.listenRing2}`} />
      </g>
    );
  }

  if (mode === "synced") {
    return (
      <g className={styles.crtGazeSoft}>
        <path
          d={`M ${cx - 16 * scale} ${cy + 1 * scale} L ${cx - 4 * scale} ${cy + 13 * scale} L ${cx + 18 * scale} ${cy - 12 * scale}`}
          className={styles.crtCheck}
        />
      </g>
    );
  }

  return (
    <g className={styles.crtGaze}>
      <path
        d={`M${cx} ${cy - 20 * scale} C${cx + 1 * scale} ${cy - 5 * scale} ${cx + 4 * scale} ${cy - 2 * scale} ${cx + 13 * scale} ${cy} C${cx + 4 * scale} ${cy + 2 * scale} ${cx + 1 * scale} ${cy + 5 * scale} ${cx} ${cy + 20 * scale} C${cx - 1 * scale} ${cy + 5 * scale} ${cx - 4 * scale} ${cy + 2 * scale} ${cx - 13 * scale} ${cy} C${cx - 4 * scale} ${cy - 2 * scale} ${cx - 1 * scale} ${cy - 5 * scale} ${cx} ${cy - 20 * scale} Z`}
        className={styles.sparkle}
      />
    </g>
  );
}

export function HeroMeetingScene({ lang = "en" }: { lang?: LandingLang }) {
  const copy = LANDING_COPY[lang].scene;
  const scanPatternId = useId();
  const stageRef = useRef<HTMLDivElement>(null);
  const [beat, setBeat] = useState<SceneBeatId>("minh");
  const [botSeated, setBotSeated] = useState(false);
  const [autoplay, setAutoplay] = useState(true);
  const [hoverPaused, setHoverPaused] = useState(false);
  const [inView, setInView] = useState(true);
  const [tabVisible, setTabVisible] = useState(true);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => setInView(entries.some((entry) => entry.isIntersecting)),
      { threshold: 0.05 },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setTabVisible(document.visibilityState !== "hidden");
    onVis();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  const loopActive = inView && tabVisible;

  useEffect(() => {
    if (!autoplay || hoverPaused || !loopActive || typeof window === "undefined") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;

    const timer = window.setInterval(() => {
      setBeat((cur) => {
        const next = BEAT_ORDER[(BEAT_ORDER.indexOf(cur) + 1) % BEAT_ORDER.length];
        setBotSeated(LANDING_COPY[lang].scene.beats[next].botSeated);
        return next;
      });
    }, 3600);

    return () => window.clearInterval(timer);
  }, [autoplay, hoverPaused, loopActive, lang]);

  const selectBeat = useCallback(
    (next: SceneBeatId) => {
      setAutoplay(false);
      setBeat(next);
      setBotSeated(copy.beats[next].botSeated);
    },
    [copy],
  );

  const toggleBotSeat = useCallback(() => {
    setAutoplay(false);
    setBotSeated((prev) => {
      const next = !prev;
      setBeat(next ? "tina-reply" : "minh");
      return next;
    });
  }, []);

  // Animate UI Rule A10: drive pointer gaze through CSS custom properties without React state re-renders
  const onPointerMove = useCallback((e: MouseEvent<HTMLDivElement>) => {
    const el = stageRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const nx = ((e.clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = ((e.clientY - rect.top) / rect.height - 0.5) * 2;
    const gx = Math.max(-1, Math.min(1, nx)) * 5;
    const gy = Math.max(-1, Math.min(1, ny)) * 4;
    el.style.setProperty("--gaze-x", `${gx.toFixed(2)}px`);
    el.style.setProperty("--gaze-y", `${gy.toFixed(2)}px`);
  }, []);

  const onPointerEnter = useCallback(() => {
    setHoverPaused(true);
  }, []);

  const onPointerLeave = useCallback(() => {
    setHoverPaused(false);
    const el = stageRef.current;
    if (el) {
      el.style.setProperty("--gaze-x", "0px");
      el.style.setProperty("--gaze-y", "0px");
    }
  }, []);

  const current = copy.beats[beat];
  const tinaSpeaking = beat === "tina-reply";
  const tinaListening = beat === "linh";
  const wikiSynced = beat === "lan";
  const crtMode: "idle" | "listening" | "speaking" | "synced" = tinaSpeaking
    ? "speaking"
    : tinaListening
      ? "listening"
      : wikiSynced
        ? "synced"
        : "idle";

  const bubblePosKey = current.isAgent && !botSeated ? "posBotRight" : current.posClass;
  const tailKey =
    bubblePosKey === "posMinh"
      ? "tailLeft"
      : bubblePosKey === "posLinh"
        ? "tailCenterLeft"
        : bubblePosKey === "posBotSeated"
          ? "tailLeftMid"
          : bubblePosKey === "posJky"
            ? "tailRightMid"
            : "tailRight";

  return (
    <figure className={styles.stageWrap} aria-label={copy.ariaLabel}>
      <div
        ref={stageRef}
        className={`${styles.stage} ${!loopActive ? styles.stagePaused : ""}`}
        onMouseMove={onPointerMove}
        onMouseEnter={onPointerEnter}
        onMouseLeave={onPointerLeave}
      >
        {/* Soft warm highlighter wash behind active speaker */}
        <svg viewBox="0 0 1376 768" className={styles.underlaySvg} aria-hidden="true">
          <ellipse
            cx={
              beat === "minh"
                ? 152
                : beat === "linh"
                  ? 505
                  : beat === "lan"
                    ? 885
                    : botSeated
                      ? 788
                      : 1145
            }
            cy={beat === "tina-reply" ? (botSeated ? 570 : 515) : 495}
            rx={beat === "tina-reply" ? 115 : 92}
            ry={32}
            className={styles.speakerSpotlight}
          />
        </svg>

        {/* Base conference table + 3 teammates + seated AI companion */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/landing/hero-table.png"
          alt={copy.imgAlt}
          width={1376}
          height={768}
          className={`${styles.layerImg} ${styles.layerMultiply}`}
        />

        {/* Animated hand-drawn scribble speech bubbles above the 3 teammates */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/landing/hero-bubble-1.png"
          alt=""
          aria-hidden="true"
          width={1376}
          height={768}
          className={`${styles.bubbleLayer} ${styles.bubble1} ${current.activeHumanBubble === 1 ? styles.bubbleActive : ""}`}
        />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/landing/hero-bubble-2.png"
          alt=""
          aria-hidden="true"
          width={1376}
          height={768}
          className={`${styles.bubbleLayer} ${styles.bubble2} ${current.activeHumanBubble === 2 ? styles.bubbleActive : ""}`}
        />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src="/landing/hero-bubble-3.png"
          alt=""
          aria-hidden="true"
          width={1376}
          height={768}
          className={`${styles.bubbleLayer} ${styles.bubble3} ${current.activeHumanBubble === 3 ? styles.bubbleActive : ""}`}
        />

        {/* Seated Bot CRT Screen + Hand-drawn ink motion details */}
        <svg viewBox="0 0 1376 768" className={styles.overlaySvg} aria-hidden="true">
          <defs>
            <pattern id={scanPatternId} width="4" height="6" patternUnits="userSpaceOnUse">
              <line x1="0" y1="0" x2="4" y2="0" stroke="var(--lp-ink)" strokeOpacity="0.09" strokeWidth="1" />
            </pattern>
          </defs>

          {/* Seated bot CRT screen glow + subtle scanlines */}
          <rect
            x="311"
            y="147"
            width="71"
            height="72"
            rx="10"
            className={`${styles.crtGlow} ${crtMode !== "idle" ? styles.crtGlowActive : ""}`}
          />
          <rect x="311" y="147" width="71" height="72" rx="10" fill={`url(#${scanPatternId})`} />
          <CrtScreenContent mode={crtMode} cx={346.5} cy={183} scale={0.95} />

          {/* Hand-drawn wake-word acoustic arcs traveling from Linh toward seated TINA */}
          <g className={`${styles.inkAccent} ${tinaListening ? styles.inkAccentVisible : ""}`}>
            <path d="M 442 178 Q 424 190 442 204" className={styles.soundArc} />
            <path d="M 428 170 Q 404 190 428 212" className={`${styles.soundArc} ${styles.soundArc2}`} />
            <path d="M 414 164 Q 386 190 414 218" className={`${styles.soundArc} ${styles.soundArc3}`} />
          </g>

          {/* Hand-drawn voice-reply sparks radiating from seated TINA */}
          <g className={`${styles.inkAccent} ${tinaSpeaking ? styles.inkAccentVisible : ""}`}>
            <path d="M 392 156 L 407 146" className={styles.voiceSpark} />
            <path d="M 396 176 L 414 176" className={styles.voiceSpark} />
            <path d="M 391 196 L 406 205" className={styles.voiceSpark} />
          </g>

          {/* Hand-drawn floating Wiki-note doodle when Lan confirms sync */}
          <g className={`${styles.wikiSketch} ${wikiSynced ? styles.wikiSketchVisible : ""}`}>
            <rect x="654" y="256" width="54" height="62" rx="6" className={styles.wikiPage} />
            <path d="M 665 274 H 696 M 665 286 H 692 M 665 298 H 684" className={styles.wikiLine} />
            <circle cx="702" cy="310" r="12" className={styles.wikiBadge} />
            <path d="M 696 310 L 700.5 314.5 L 708.5 305.5" className={styles.wikiCheck} />
          </g>

          {/* Animated dashed trajectory path (fades completely once seated) */}
          <g className={`${styles.arrowGroup} ${botSeated ? styles.arrowHidden : ""}`}>
            <path d="M 1106 565 C 1015 628, 845 634, 718 546" className={styles.arrowDash} />
            <path d="M 727 540 L 708 538 L 716 557" className={styles.arrowHead} />
          </g>
        </svg>

        {/* Rolling TINA Bot Unit */}
        <div className={`${styles.botRig} ${botSeated ? styles.botRigSeated : styles.botRigIdle}`}>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/landing/hero-puff.png"
            alt=""
            aria-hidden="true"
            width={1376}
            height={768}
            className={`${styles.puffLayer} ${botSeated ? styles.puffBurst : ""}`}
          />
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/landing/hero-bot.png"
            alt=""
            aria-hidden="true"
            width={1376}
            height={768}
            className={styles.botCel}
          />
          <svg viewBox="0 0 1376 768" className={styles.overlaySvg} aria-hidden="true">
            <rect
              x="1124"
              y="209"
              width="77"
              height="74"
              rx="10"
              className={`${styles.crtGlow} ${crtMode !== "idle" || botSeated ? styles.crtGlowActive : ""}`}
            />
            <rect x="1124" y="209" width="77" height="74" rx="10" fill={`url(#${scanPatternId})`} />
            <CrtScreenContent mode={crtMode} cx={1162.5} cy={246} scale={1.02} />
            <g className={`${styles.inkAccent} ${tinaSpeaking ? styles.inkAccentVisible : ""}`}>
              <path d="M 1212 222 L 1228 212" className={styles.voiceSpark} />
              <path d="M 1216 244 L 1235 244" className={styles.voiceSpark} />
              <path d="M 1211 266 L 1227 276" className={styles.voiceSpark} />
            </g>
          </svg>
        </div>

        {/* Live interactive comic speech bubble with directional ink tail (anchored upward — never overlaps faces) */}
        <div
          key={`${lang}-${beat}-${botSeated ? "in" : "out"}`}
          className={`${styles.speechBubble} ${current.isAgent ? styles.speechBubbleAgent : ""} ${styles[bubblePosKey]} ${styles[tailKey]}`}
          role="status"
          aria-live="polite"
        >
          <div className={styles.speechMeta}>
            <span className={styles.speechDot} aria-hidden="true" />
            <span>{current.speaker}</span>
            <span aria-hidden="true">·</span>
            <span className={styles.speechBadge}>{current.badge}</span>
          </div>
          <p className={styles.speechText}>{current.text}</p>
          <span className={styles.speechSub}>{current.sub}</span>
        </div>

        {/* Interactive clickable character hotspots with subtle hover name tags */}
        <button
          type="button"
          className={`${styles.hotspot} ${styles.hotspotMinh}`}
          aria-label={copy.hotspots.minh}
          title={copy.hotspots.minh}
          onClick={() => selectBeat("minh")}
        >
          <span className={styles.hotspotTag} aria-hidden="true">Minh</span>
        </button>
        <button
          type="button"
          className={`${styles.hotspot} ${styles.hotspotSeatedBot}`}
          aria-label={copy.hotspots.seatedBot}
          title={copy.hotspots.seatedBot}
          onClick={() => selectBeat("tina-reply")}
        >
          <span className={styles.hotspotTag} aria-hidden="true">TINA</span>
        </button>
        <button
          type="button"
          className={`${styles.hotspot} ${styles.hotspotLinh}`}
          aria-label={copy.hotspots.linh}
          title={copy.hotspots.linh}
          onClick={() => selectBeat("linh")}
        >
          <span className={styles.hotspotTag} aria-hidden="true">Linh</span>
        </button>
        <button
          type="button"
          className={`${styles.hotspot} ${styles.hotspotJky}`}
          aria-label={copy.hotspots.lan}
          title={copy.hotspots.lan}
          onClick={() => selectBeat("lan")}
        >
          <span className={styles.hotspotTag} aria-hidden="true">Lan</span>
        </button>
        <button
          type="button"
          className={`${styles.hotspot} ${styles.hotspotRollingBot} ${botSeated ? styles.hotspotRollingBotSeated : ""}`}
          aria-label={botSeated ? copy.hotspots.rollingBotOut : copy.hotspots.rollingBotIn}
          title={botSeated ? copy.hotspots.rollingBotOut : copy.hotspots.rollingBotIn}
          onClick={toggleBotSeat}
        >
          <span className={styles.hotspotTag} aria-hidden="true">
            {botSeated ? copy.leaveTable : copy.joinTable}
          </span>
        </button>
      </div>

      {/* Borderless editorial sample-conversation strip (no bulky boxed card) */}
      <figcaption className={styles.captionStrip}>
        <div className={styles.captionLeft}>
          <span className={styles.captionLabel}>{copy.demo}</span>
          <span className={styles.captionSep} aria-hidden="true">/</span>
          <div className={styles.beatNav} role="group" aria-label={copy.demo}>
            {BEAT_ORDER.map((id) => {
              const active = beat === id;
              return (
                <button
                  key={id}
                  type="button"
                  className={`${styles.beatTab} ${active ? styles.beatTabActive : ""}`}
                  aria-current={active ? "step" : undefined}
                  onClick={() => selectBeat(id)}
                >
                  {BEAT_SHORT_LABEL[lang][id]}
                </button>
              );
            })}
          </div>
        </div>

        <div className={styles.captionActions}>
          <button
            type="button"
            className={`${styles.textAction} ${beat === "tina-reply" ? styles.textActionActive : ""}`}
            onClick={() => selectBeat("tina-reply")}
          >
            {copy.callTina}
          </button>
          <button
            type="button"
            className={styles.textAction}
            onClick={toggleBotSeat}
          >
            {botSeated ? copy.leaveTable : copy.joinTable}
          </button>
          <button
            type="button"
            className={styles.playToggle}
            aria-pressed={autoplay}
            onClick={() => setAutoplay((v) => !v)}
          >
            <span className={`${styles.playDot} ${autoplay && !hoverPaused ? styles.playDotLive : ""}`} aria-hidden="true" />
            <span>{autoplay ? copy.autoplayOn : copy.autoplayPaused}</span>
          </button>
        </div>
      </figcaption>
    </figure>
  );
}
