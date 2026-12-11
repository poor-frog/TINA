"use client";
// Lucian UX/UI Prompt #003 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#003
import { useEffect, useRef, useState } from "react";
import "./lucian-003.css";

export function LucianHoldToDelete({
  label = "Clear all",
  holdLabel = "Hold to clear",
  busyLabel = "Clearing…",
  ariaLabel = "Hold to clear all conversations",
  title = "Hold to clear all conversations",
  shortTapAnnouncement,
  holdMs = 1200,
  disabled = false,
  busy = false,
  onConfirm,
}: {
  label?: string;
  holdLabel?: string;
  busyLabel?: string;
  ariaLabel?: string;
  title?: string;
  shortTapAnnouncement?: string;
  holdMs?: number;
  disabled?: boolean;
  busy?: boolean;
  onConfirm: () => void | Promise<void>;
}) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const progressRef = useRef(0);
  const holdingRef = useRef(false);
  const pointerHoldingRef = useRef(false);
  const completedRef = useRef(false);
  const rafRef = useRef(0);
  const lastRef = useRef(0);
  const hintTimerRef = useRef<number | null>(null);
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;

  const [holding, setHolding] = useState(false);
  const [hinting, setHinting] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const setProgress = (value: number) => {
    progressRef.current = value;
    const btn = btnRef.current;
    if (btn) {
      btn.style.setProperty("--p", value.toFixed(4));
    }
  };

  useEffect(() => {
    if (!busy) {
      completedRef.current = false;
      setProgress(0);
    }
  }, [busy]);

  useEffect(() => {
    return () => {
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
      if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
    };
  }, []);

  const tick = (now: number) => {
    const btn = btnRef.current;
    if (!btn) {
      rafRef.current = 0;
      return;
    }
    const dt = Math.min(50, Math.max(0, now - (lastRef.current || now)));
    lastRef.current = now;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (holdingRef.current) {
      setProgress(Math.min(1, progressRef.current + dt / holdMs));
    } else {
      setProgress(Math.max(0, progressRef.current - dt / (holdMs / 2.4)));
    }

    btn.style.setProperty(
      "--shake",
      holdingRef.current && progressRef.current > 0.55 && !reduced ? "running" : "paused",
    );

    if (progressRef.current >= 1 && holdingRef.current) {
      holdingRef.current = false;
      pointerHoldingRef.current = false;
      completedRef.current = true;
      rafRef.current = 0;
      lastRef.current = 0;
      setHolding(false);
      setHinting(false);
      btn.style.setProperty("--shake", "paused");
      void Promise.resolve(onConfirmRef.current()).finally(() => {
        completedRef.current = false;
        setProgress(0);
      });
      return;
    }

    if (holdingRef.current || progressRef.current > 0) {
      rafRef.current = window.requestAnimationFrame(tick);
    } else {
      rafRef.current = 0;
      lastRef.current = 0;
    }
  };

  const startHold = (fromPointer: boolean) => {
    if (disabled || busy || completedRef.current) return;
    holdingRef.current = true;
    pointerHoldingRef.current = fromPointer;
    setHolding(true);
    setHinting(false);
    if (hintTimerRef.current !== null) {
      window.clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }
    if (!rafRef.current) {
      lastRef.current = 0;
      rafRef.current = window.requestAnimationFrame(tick);
    }
  };

  const stopHold = (showShortTapHint: boolean) => {
    const wasHolding = holdingRef.current;
    const progressBeforeStop = progressRef.current;
    holdingRef.current = false;
    pointerHoldingRef.current = false;
    setHolding(false);
    if (btnRef.current) btnRef.current.style.setProperty("--shake", "paused");
    if (wasHolding && showShortTapHint && !completedRef.current && progressBeforeStop < 0.35) {
      setHinting(true);
      setAnnouncement(
        shortTapAnnouncement ??
          `Press and hold for ${(holdMs / 1000).toFixed(1)} seconds to confirm.`,
      );
      if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
      hintTimerRef.current = window.setTimeout(() => {
        setHinting(false);
        setAnnouncement("");
        hintTimerRef.current = null;
      }, 1500);
    }
    if (!rafRef.current && progressRef.current > 0) {
      lastRef.current = 0;
      rafRef.current = window.requestAnimationFrame(tick);
    }
  };

  const displayText = busy ? busyLabel : holding || hinting ? holdLabel : label;

  return (
    <span className="ux u003-compact">
      <button
        ref={btnRef}
        type="button"
        className={`u003-btn ${holding ? "is-holding" : ""} ${hinting ? "is-hinting" : ""}`}
        aria-label={ariaLabel}
        title={title}
        disabled={disabled || busy}
        data-testid="lucian-hold-to-delete"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          try {
            e.currentTarget.setPointerCapture?.(e.pointerId);
          } catch {
            // Pointer capture may not be supported in synthetic test environments.
          }
          startHold(true);
        }}
        onPointerMove={(e) => {
          if (!pointerHoldingRef.current) return;
          const rect = e.currentTarget.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0) return;
          const margin = 6;
          if (
            e.clientX < rect.left - margin ||
            e.clientX > rect.right + margin ||
            e.clientY < rect.top - margin ||
            e.clientY > rect.bottom + margin
          ) {
            stopHold(false);
          }
        }}
        onPointerUp={() => stopHold(true)}
        onPointerCancel={() => stopHold(false)}
        onLostPointerCapture={() => stopHold(false)}
        onContextMenu={(e) => e.preventDefault()}
        onKeyDown={(e) => {
          if (e.key === " " || e.key === "Enter") {
            e.preventDefault();
            if (!e.repeat) startHold(false);
          }
        }}
        onKeyUp={(e) => {
          if (e.key === " " || e.key === "Enter") {
            stopHold(true);
          }
        }}
        onBlur={() => stopHold(false)}
        onClick={(e) => {
          e.preventDefault();
        }}
      >
        <span className="u003-lab">{displayText}</span>
        <span className="u003-lab u003-fill" aria-hidden="true">
          {displayText}
        </span>
      </button>
      <span className="u003-sr" role="status" aria-live="polite">
        {announcement}
      </span>
    </span>
  );
}
