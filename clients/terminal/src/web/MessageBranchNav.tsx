"use client";
/** MessageBranchNav — Inline `< 1 / 2 >` version navigator for regenerated Ask Tina replies. */
import { useCallback, useRef } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import styles from "./MessageBranchNav.module.css";

export interface MessageBranchNavProps {
  index: number;
  total: number;
  disabled?: boolean;
  onChange: (nextIndex: number) => void;
}

export function MessageBranchNav({
  index,
  total,
  disabled = false,
  onChange,
}: MessageBranchNavProps) {
  const prevRef = useRef<HTMLButtonElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);

  const safeIndex = Math.max(0, Math.min(Math.max(0, total - 1), index));

  const goTo = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(total - 1, nextIndex));
      const active = typeof document !== "undefined" ? document.activeElement : null;
      onChange(clamped);
      if (typeof window === "undefined") return;
      if (clamped <= 0 && active === prevRef.current) {
        window.requestAnimationFrame(() => nextRef.current?.focus());
      } else if (clamped >= total - 1 && active === nextRef.current) {
        window.requestAnimationFrame(() => prevRef.current?.focus());
      }
    },
    [onChange, total],
  );

  if (total <= 1) return null;

  return (
    <span
      className={styles.nav}
      role="group"
      aria-label="Response versions"
      data-testid="message-branch-nav"
      onKeyDown={(e) => {
        if (disabled) return;
        if (e.key === "ArrowLeft" && safeIndex > 0) {
          e.preventDefault();
          goTo(safeIndex - 1);
        } else if (e.key === "ArrowRight" && safeIndex < total - 1) {
          e.preventDefault();
          goTo(safeIndex + 1);
        }
      }}
    >
      <button
        ref={prevRef}
        type="button"
        className={styles.btn}
        aria-label="Previous response version"
        title="Previous version"
        disabled={disabled || safeIndex <= 0}
        onClick={() => goTo(safeIndex - 1)}
      >
        <ChevronLeft size={12} strokeWidth={1.85} aria-hidden="true" />
      </button>
      <span className={styles.counter} aria-live="polite">
        {safeIndex + 1} / {total}
      </span>
      <button
        ref={nextRef}
        type="button"
        className={styles.btn}
        aria-label="Next response version"
        title="Next version"
        disabled={disabled || safeIndex >= total - 1}
        onClick={() => goTo(safeIndex + 1)}
      >
        <ChevronRight size={12} strokeWidth={1.85} aria-hidden="true" />
      </button>
    </span>
  );
}
