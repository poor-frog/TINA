"use client";
// Lucian UX/UI Prompt #470 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#470
import { useEffect, useRef } from "react";
import "./lucian-470.css";

export interface PendingUndoDelete {
  id: string;
  title: string;
  token: number;
  keyboard?: boolean;
}

const RING_CIRCUMFERENCE = 2 * Math.PI * 10;

export function LucianUndoDeletePill({
  pending,
  durationMs = 5000,
  announcement,
  announcementKey = 0,
  onUndo,
  onCommit,
}: {
  pending: PendingUndoDelete | null;
  durationMs?: number;
  announcement: string;
  announcementKey?: number;
  onUndo: (id: string, viaKeyboard: boolean) => void;
  onCommit: (id: string) => void;
}) {
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const ringFgRef = useRef<SVGCircleElement | null>(null);
  const numRef = useRef<HTMLElement | null>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const autoFocusingRef = useRef(false);
  const resumeFallbackRef = useRef<(() => void) | null>(null);
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;

  useEffect(() => {
    hoveredRef.current = false;
    focusedRef.current = false;
    resumeFallbackRef.current = null;
    if (!pending) return;

    const fg = ringFgRef.current;
    const num = numRef.current;

    let left = durationMs;
    let last = performance.now();
    let rafId = 0;
    let fallbackTimer: number | null = null;
    let active = true;

    const isPaused = () => hoveredRef.current || focusedRef.current;

    const commitOnce = () => {
      if (!active) return;
      active = false;
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (fallbackTimer !== null) {
        window.clearTimeout(fallbackTimer);
        fallbackTimer = null;
      }
      onCommitRef.current(pending.id);
    };

    const scheduleFallback = () => {
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
      if (!active || isPaused()) return;
      fallbackTimer = window.setTimeout(() => {
        if (!active) return;
        if (isPaused()) {
          scheduleFallback();
          return;
        }
        const now = performance.now();
        left -= Math.max(0, now - last);
        last = now;
        if (left <= 0) {
          commitOnce();
        } else {
          scheduleFallback();
        }
      }, Math.max(50, left + 40));
    };

    const totalSecs = String(Math.max(1, Math.ceil(durationMs / 1000)));
    if (fg) fg.style.strokeDasharray = `${RING_CIRCUMFERENCE.toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`;
    if (num) num.textContent = totalSecs;

    if (pending.keyboard) {
      autoFocusingRef.current = true;
      pillRef.current?.focus({ preventScroll: true });
      autoFocusingRef.current = false;
    }

    const tick = (now: number) => {
      rafId = 0;
      if (!active) return;
      const elapsed = Math.max(0, now - last);
      last = now;
      if (!isPaused()) {
        left -= elapsed;
      }
      const f = Math.max(0, left / durationMs);
      if (fg) {
        fg.style.strokeDasharray = `${(RING_CIRCUMFERENCE * f).toFixed(2)} ${RING_CIRCUMFERENCE.toFixed(2)}`;
      }
      if (num) {
        num.textContent = String(Math.max(1, Math.ceil(left / 1000)));
      }
      if (left <= 0) {
        commitOnce();
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    const onVisibility = () => {
      if (!active) return;
      const now = performance.now();
      const elapsed = Math.max(0, now - last);
      last = now;
      if (!isPaused()) {
        left -= elapsed;
        if (left <= 0) commitOnce();
      }
    };

    resumeFallbackRef.current = () => {
      if (!active || isPaused()) return;
      last = performance.now();
      scheduleFallback();
    };

    document.addEventListener("visibilitychange", onVisibility);
    scheduleFallback();
    rafId = window.requestAnimationFrame(tick);

    return () => {
      active = false;
      resumeFallbackRef.current = null;
      document.removeEventListener("visibilitychange", onVisibility);
      if (rafId) window.cancelAnimationFrame(rafId);
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    };
  }, [pending, durationMs]);

  const isOn = pending !== null;

  return (
    <>
      <button
        ref={pillRef}
        type="button"
        className={`ux u470-undo ${isOn ? "is-on" : ""}`}
        tabIndex={isOn ? 0 : -1}
        aria-hidden={isOn ? undefined : true}
        aria-label={pending ? `Undo deleting ${pending.title}` : "Undo delete"}
        data-testid="lucian-undo-delete-pill"
        onClick={(e) => {
          if (!pending) return;
          onUndo(pending.id, e.detail === 0);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && pending) {
            e.preventDefault();
            e.stopPropagation();
            onCommitRef.current(pending.id);
          }
        }}
        onPointerEnter={() => {
          hoveredRef.current = true;
        }}
        onPointerLeave={() => {
          hoveredRef.current = false;
          if (!focusedRef.current) resumeFallbackRef.current?.();
        }}
        onFocus={() => {
          if (!autoFocusingRef.current) {
            focusedRef.current = true;
          }
        }}
        onBlur={() => {
          focusedRef.current = false;
          if (!hoveredRef.current) resumeFallbackRef.current?.();
        }}
      >
        <span className="u470-rg" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <circle className="bg" cx="12" cy="12" r="10" />
            <circle ref={ringFgRef} className="fg" cx="12" cy="12" r="10" />
          </svg>
          <b ref={numRef}>{Math.max(1, Math.ceil(durationMs / 1000))}</b>
        </span>
        <span>Undo</span>
        <svg className="u470-ar" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4.5 3.5 2 6l2.5 2.5" />
          <path d="M2.5 6h7a4 4 0 0 1 0 8H7" />
        </svg>
      </button>
      <p key={announcementKey} className="u470-live" role="status" aria-live="polite">
        {announcement}
      </p>
    </>
  );
}
