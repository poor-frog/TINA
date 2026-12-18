"use client";
// Lucian UX/UI Prompt #438 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#438
import { useEffect, useRef, useState } from "react";
import "./lucian-438.css";

/**
 * Loading-to-done action button (#438) for async sync & connect actions.
 * Shows spinner while `busy` is true, flashes a self-drawing mint check + ring pulse on completion,
 * then calmly settles back to the idle label.
 */
export function LucianLoadingButton({
  label,
  busyLabel,
  busy = false,
  failed = false,
  disabled = false,
  variant = "default",
  type = "button",
  onClick,
}: {
  label: string;
  busyLabel?: string;
  busy?: boolean;
  failed?: boolean;
  disabled?: boolean;
  variant?: "default" | "primary";
  type?: "button" | "submit";
  onClick?: () => void;
}) {
  const [down, setDown] = useState(false);
  const [done, setDone] = useState(false);
  const wasBusyRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (busy) {
      wasBusyRef.current = true;
      setDone(false);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      return;
    }
    if (wasBusyRef.current) {
      wasBusyRef.current = false;
      if (!failed) {
        setDone(true);
        timerRef.current = window.setTimeout(() => {
          setDone(false);
          timerRef.current = null;
        }, 1050);
      }
    }
  }, [busy, failed]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const state = busy ? "busy" : done ? "ok" : "idle";

  return (
    <span className="ux u438" data-testid="lucian-loading-button">
      <button
        type={type}
        className={`u438-b ${variant === "primary" ? "is-primary" : ""} ${down ? "is-down" : ""}`}
        data-s={state}
        aria-busy={busy || undefined}
        aria-label={busy && busyLabel ? busyLabel : undefined}
        disabled={disabled || busy}
        onPointerDown={(e) => {
          if (e.button === 0 && state === "idle") setDown(true);
        }}
        onPointerUp={() => setDown(false)}
        onPointerLeave={() => setDown(false)}
        onPointerCancel={() => setDown(false)}
        onClick={onClick}
      >
        <span className="u438-l">{busy && busyLabel ? busyLabel : label}</span>
        <i className="u438-sp" aria-hidden="true" />
        <svg className="u438-ck" viewBox="0 0 24 24" aria-hidden="true">
          <path d="m5.5 12.5 4.5 4.5 8.5-9.5" />
        </svg>
        <i className="u438-ring" aria-hidden="true" />
      </button>
    </span>
  );
}
