"use client";
/** ScrollFade & useScrollFade — Progressive top-edge blur + surface fade for internal vertical
 *  scroll containers. Invisible at scrollTop 0, ramping smoothly from 0 -> 1 over the first 24px. */
import { useCallback, useEffect, useState, type RefObject } from "react";
import styles from "./scrollFade.module.css";

const RAMP_PX = 24;

export function computeScrollFadeProgress(scrollTop: number): number {
  if (!Number.isFinite(scrollTop) || scrollTop <= 0) return 0;
  if (scrollTop >= RAMP_PX) return 1;
  return Math.round((scrollTop / RAMP_PX) * 1000) / 1000;
}

export function useScrollFade(
  scrollRef: RefObject<HTMLElement | null>,
  resetKey?: string | number | boolean,
): {
  progress: number;
  syncScrollFade: () => void;
} {
  const [progress, setProgress] = useState(0);

  const syncScrollFade = useCallback(() => {
    const el = scrollRef.current;
    const next = el ? computeScrollFadeProgress(el.scrollTop) : 0;
    setProgress((prev) => (prev === next ? prev : next));
  }, [scrollRef]);

  useEffect(() => {
    syncScrollFade();
    const el = scrollRef.current;
    if (!el || typeof window === "undefined") return;
    window.addEventListener("resize", syncScrollFade);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function") {
      ro = new ResizeObserver(() => syncScrollFade());
      ro.observe(el);
      if (el.firstElementChild) ro.observe(el.firstElementChild);
    }
    return () => {
      window.removeEventListener("resize", syncScrollFade);
      ro?.disconnect();
    };
  }, [resetKey, scrollRef, syncScrollFade]);

  return { progress, syncScrollFade };
}

export function ScrollFade({
  progress,
  className = "",
}: {
  progress: number;
  className?: string;
}) {
  const clamped = computeScrollFadeProgress(progress * RAMP_PX);
  const layerStyle = { opacity: clamped };

  return (
    <div
      className={`${styles.overlay} ${className}`.trim()}
      aria-hidden="true"
      data-testid="scroll-fade-overlay"
      data-fade-active={clamped > 0 ? "true" : "false"}
    >
      <div className={styles.layerBlurLight} style={layerStyle} />
      <div className={styles.layerBlurDeep} style={layerStyle} />
      <div className={styles.layerTint} style={layerStyle} />
    </div>
  );
}
