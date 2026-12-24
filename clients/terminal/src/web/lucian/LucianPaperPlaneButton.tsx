"use client";
// Lucian UX/UI Prompt #005 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#005
import { useEffect, useId, useRef, type RefObject } from "react";
import "./lucian-005.css";

export type PaperPlaneState = "idle" | "fly" | "done" | "back";

const FLYING_PLANE_SVG =
  '<svg viewBox="0 0 28 24">' +
  '<path d="M1 3 27 12 10 13Z" fill="#ffffff"/>' +
  '<path d="M10 13 27 12 6 22Z" fill="#d7f6ea"/>' +
  '<path d="M10 13 27 12 12.5 17Z" fill="#7ee8c0"/>' +
  '<path d="M1 3 27 12 10 13Z" fill="none" stroke="#176b5b" stroke-width=".85" stroke-linejoin="round"/>' +
  '<path d="M10 13 27 12 6 22Z" fill="none" stroke="#176b5b" stroke-width=".85" stroke-linejoin="round"/>' +
  "</svg>";

export function canAnimatePaperPlane(): boolean {
  if (typeof window === "undefined") return false;
  if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return false;
  }
  return typeof Element !== "undefined" && typeof Element.prototype.animate === "function";
}

export const PAPER_PLANE_FLIGHT_MS = 1100;

/**
 * Compute a smooth cubic Bézier path from the Send button origin to the detected platform pill.
 * Sweeping slightly left of the target before banking up-right keeps the plane nose-first and
 * right-side up when it lands on Meet, Zoom, Teams, Jitsi, or Discord.
 */
export function buildPaperPlanePath(
  origin: { x: number; y: number },
  target?: { x: number; y: number } | null,
  bounds?: { width: number; height: number },
): string {
  const x = Math.round(origin.x);
  const y = Math.round(origin.y);
  if (!target) {
    return (
      `M${x} ${y}` +
      ` C${x - 30} ${y - 60} ${x - 150} ${y - 70} ${x - 150} ${y - 140}` +
      ` C${x - 150} ${y - 205} ${x - 70} ${y - 215} ${x - 60} ${y - 165}` +
      ` C${x - 50} ${y - 120} ${x - 125} ${y - 110} ${x - 120} ${y - 170}` +
      ` C${x - 115} ${y - 235} ${x - 10} ${y - 280} ${x + 90} ${y - 330}`
    );
  }
  const pad = 12;
  const maxX = bounds ? Math.max(pad, Math.round(bounds.width - pad)) : Number.POSITIVE_INFINITY;
  const maxY = bounds ? Math.max(pad, Math.round(bounds.height - pad)) : Number.POSITIVE_INFINITY;
  const clampX = (v: number) => Math.round(Math.max(pad, Math.min(maxX, v)));
  const clampY = (v: number) => Math.round(Math.max(pad, Math.min(maxY, v)));
  const tx = clampX(target.x);
  const ty = clampY(target.y);
  const dy = ty - y;
  const c1x = clampX(Math.min(x - 65, tx - 35));
  const c1y = clampY(y + dy * 0.25);
  const c2x = clampX(Math.max(18, tx - 72));
  const c2y = clampY(ty - dy * 0.32);
  return `M${x} ${y} C${c1x} ${c1y} ${c2x} ${c2y} ${tx} ${ty}`;
}

/**
 * Sky flight layer (#005) mounted inside the Capture modal card so the paper plane lifts off
 * from the Send TINA bot button and flies along a dotted arc directly into the active platform pill.
 */
export function LucianPaperPlaneSky({
  stageRef,
  originRef,
  targetRef,
  targetPlatform,
  launchCount,
  aborted = false,
  onArrive,
}: {
  stageRef: RefObject<HTMLDivElement | null>;
  originRef: RefObject<HTMLSpanElement | null>;
  targetRef?: RefObject<HTMLElement | null>;
  targetPlatform?: string | null;
  launchCount: number;
  aborted?: boolean;
  onArrive?: () => void;
}) {
  const rawId = useId();
  const maskId = `u005-m-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const svgRef = useRef<SVGSVGElement>(null);
  const trailRef = useRef<SVGPathElement>(null);
  const maskPathRef = useRef<SVGPathElement>(null);
  const activeCleanupRef = useRef<(() => void) | null>(null);
  const onArriveRef = useRef(onArrive);

  useEffect(() => {
    onArriveRef.current = onArrive;
  }, [onArrive]);

  useEffect(() => {
    if (aborted && activeCleanupRef.current) {
      activeCleanupRef.current();
      activeCleanupRef.current = null;
    }
  }, [aborted]);

  useEffect(() => {
    if (launchCount <= 0 || !canAnimatePaperPlane()) return;
    const stage = stageRef.current;
    const origin = originRef.current;
    const svg = svgRef.current;
    const tr = trailRef.current;
    const mk = maskPathRef.current;
    if (!stage || !origin || !svg || !tr || !mk) return;

    const stageRect = stage.getBoundingClientRect();
    const btnRect = origin.getBoundingClientRect();
    if (!stageRect.width || !stageRect.height) return;

    const w = Math.max(1, stage.offsetWidth || stageRect.width);
    const h = Math.max(1, stage.offsetHeight || stageRect.height);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);

    const k = w / stageRect.width;
    const x = (btnRect.left - stageRect.left + btnRect.width / 2) * k;
    const y = (btnRect.top - stageRect.top + btnRect.height / 2) * k;

    const targetEl = targetRef?.current ?? null;
    const targetRect = targetEl?.getBoundingClientRect();
    const target =
      targetRect && targetRect.width > 0 && targetRect.height > 0
        ? {
            x: (targetRect.left - stageRect.left + targetRect.width / 2) * k,
            y: (targetRect.top - stageRect.top + targetRect.height / 2) * k,
          }
        : null;

    const d = buildPaperPlanePath({ x, y }, target, { width: w, height: h });

    tr.setAttribute("d", d);
    mk.setAttribute("d", d);
    tr.style.opacity = "";

    const fp = document.createElement("div");
    fp.className = "u005-fp";
    fp.setAttribute("aria-hidden", "true");
    fp.innerHTML = FLYING_PLANE_SVG;
    stage.appendChild(fp);

    const dur = target ? 1150 : 1500;
    const ease = "cubic-bezier(.42,0,.22,1)";
    const canPath =
      typeof window.CSS !== "undefined" &&
      typeof window.CSS.supports === "function" &&
      window.CSS.supports("offset-path", 'path("M0 0L1 1")');

    let planeAnim: Animation | undefined;
    if (canPath && typeof fp.animate === "function") {
      fp.style.offsetPath = `path("${d}")`;
      fp.style.offsetRotate = "auto";
      planeAnim = fp.animate(
        target
          ? [
              { offsetDistance: "0%", transform: "scale(.75)", opacity: 1 },
              { offsetDistance: "42%", transform: "scale(1.18)", opacity: 1, offset: 0.42 },
              { offsetDistance: "88%", transform: "scale(.82)", opacity: 1, offset: 0.88 },
              { offsetDistance: "100%", transform: "scale(.45)", opacity: 0 },
            ]
          : [
              { offsetDistance: "0%", transform: "scale(.75)" },
              { offsetDistance: "35%", transform: "scale(1.25)", offset: 0.35 },
              { offsetDistance: "100%", transform: "scale(.7)" },
            ],
        { duration: dur, easing: ease, fill: "forwards" },
      );
    } else if (typeof fp.animate === "function") {
      const endX = target ? target.x : x + 90;
      const endY = target ? target.y : y - 330;
      planeAnim = fp.animate(
        [
          { transform: `translate(${x - 17}px,${y - 15}px) scale(.75)`, opacity: 1 },
          { transform: `translate(${endX - 17}px,${endY - 15}px) rotate(-36deg) scale(.5)`, opacity: 0 },
        ],
        { duration: dur, easing: ease, fill: "forwards" },
      );
    }

    let maskAnim: Animation | undefined;
    if (typeof mk.animate === "function") {
      maskAnim = mk.animate([{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], {
        duration: dur,
        easing: ease,
        fill: "forwards",
      });
    }

    const arriveTimer = target
      ? window.setTimeout(() => {
          onArriveRef.current?.();
        }, Math.round(dur * 0.82))
      : null;

    const cleanupTimer = window.setTimeout(() => {
      fp.remove();
      tr.style.opacity = "0";
    }, dur + 80);

    const stopFlight = () => {
      if (arriveTimer !== null) window.clearTimeout(arriveTimer);
      window.clearTimeout(cleanupTimer);
      planeAnim?.cancel();
      maskAnim?.cancel();
      fp.remove();
      tr.style.opacity = "0";
    };
    activeCleanupRef.current = stopFlight;

    return () => {
      activeCleanupRef.current = null;
      stopFlight();
    };
  }, [launchCount, stageRef, originRef, targetRef]);

  return (
    <svg
      ref={svgRef}
      className="u005-sky"
      viewBox="0 0 540 340"
      data-target-platform={targetPlatform ?? undefined}
      aria-hidden="true"
    >
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="-80" y="-120" width="760" height="620">
          <path
            ref={maskPathRef}
            className="u005-mk"
            fill="none"
            stroke="#fff"
            strokeWidth="8"
            strokeLinecap="round"
            pathLength={1}
            strokeDasharray="1 1"
            strokeDashoffset={1}
          />
        </mask>
      </defs>
      <path ref={trailRef} className="u005-tr" mask={`url(#${maskId})`} />
    </svg>
  );
}

/**
 * Paper plane send button (#005) adapted into TINA's primary `Send TINA bot` CTA pill.
 */
export function LucianPaperPlaneButton({
  label = "Send TINA bot",
  busyLabel = "Sending bot…",
  doneLabel = "Bot dispatched",
  state = "idle",
  disabled = false,
  originRef,
}: {
  label?: string;
  busyLabel?: string;
  doneLabel?: string;
  state?: PaperPlaneState;
  disabled?: boolean;
  originRef: RefObject<HTMLSpanElement | null>;
}) {
  const isBusy = state === "fly";
  const isDone = state === "done";
  const text = isDone ? doneLabel : isBusy ? busyLabel : label;

  return (
    <button
      type="submit"
      className={`ux u005-cta ${state !== "idle" ? state : ""}`}
      data-testid="lucian-paper-plane-button"
      data-state={state}
      disabled={disabled || isBusy || isDone}
      aria-busy={isBusy || undefined}
    >
      <span ref={originRef} className="u005-btn" aria-hidden="true">
        <svg className="u005-rg" viewBox="0 0 50 50" aria-hidden="true">
          <circle cx="25" cy="25" r="23" />
        </svg>
        <svg className="u005-pl" viewBox="0 0 28 24" aria-hidden="true">
          <path d="M1 3 27 12 10 13Z" fill="currentColor" />
          <path d="M10 13 27 12 6 22Z" fill="currentColor" opacity="0.72" />
          <path d="M10 13 27 12 12.5 17Z" fill="currentColor" opacity="0.46" />
        </svg>
        <svg className="u005-ck" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M4 10.5 8.3 14.5 16 6" />
        </svg>
      </span>
      <span>{text}</span>
    </button>
  );
}
