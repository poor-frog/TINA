"use client";
// Lucian UX/UI Prompt #417 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#417
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import "./lucian-417.css";

/**
 * Spring-animated active row highlight bar for scrollable sidebar lists.
 * Tracks the active `[data-session-row-id]` row inside `containerRef` across
 * nested time-bucket group wrappers and sibling collapse/restore transitions.
 */
export function LucianSessionHighlight({
  containerRef,
  activeId,
  layoutKey,
  testId = "lucian-session-highlight",
}: {
  containerRef: RefObject<HTMLElement | null>;
  activeId: string | null;
  layoutKey: string;
  testId?: string;
}) {
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const hasShownRef = useRef(false);

  const measure = useCallback(
    (animate: boolean) => {
      const container = containerRef.current;
      const pill = pillRef.current;
      if (!container || !pill) return;

      if (!activeId) {
        pill.classList.remove("is-visible");
        hasShownRef.current = false;
        return;
      }

      const nodes = container.querySelectorAll<HTMLElement>("[data-session-row-id]");
      let activeEl: HTMLElement | null = null;
      for (let i = 0; i < nodes.length; i += 1) {
        if (nodes[i]?.dataset.sessionRowId === activeId) {
          activeEl = nodes[i] ?? null;
          break;
        }
      }

      if (!activeEl) {
        pill.classList.remove("is-visible");
        hasShownRef.current = false;
        return;
      }

      const containerRect = container.getBoundingClientRect();
      const elRect = activeEl.getBoundingClientRect();
      const top = elRect.top - containerRect.top + container.scrollTop;
      const height = elRect.height || activeEl.offsetHeight || 36;

      if (height <= 0) {
        pill.classList.remove("is-visible");
        return;
      }

      const shouldAnimate = animate && hasShownRef.current;
      if (!shouldAnimate) pill.style.transition = "none";
      pill.style.setProperty("--py", `${Math.round(top)}px`);
      pill.style.setProperty("--ph", `${Math.round(height)}px`);
      pill.classList.add("is-visible");
      if (!shouldAnimate) {
        void pill.offsetWidth;
        pill.style.transition = "";
      }
      hasShownRef.current = true;
    },
    [activeId, containerRef],
  );

  useLayoutEffect(() => {
    measure(true);
  }, [measure, layoutKey]);

  // Track active row smoothly during sibling .u470-r collapse/restore CSS grid transitions.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || !activeId) return;
    if (!container.querySelector(".u470-r.is-gone, .u470-r.is-back")) return;

    let rafId = 0;
    const deadline = performance.now() + 600;
    const track = (now: number) => {
      measure(false);
      if (now < deadline) {
        rafId = window.requestAnimationFrame(track);
      } else {
        rafId = 0;
      }
    };
    rafId = window.requestAnimationFrame(track);
    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [activeId, containerRef, layoutKey, measure]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const onResize = () => measure(false);
    const onTransitionEnd = (e: TransitionEvent) => {
      if (e.propertyName === "grid-template-rows") {
        measure(false);
      }
    };
    window.addEventListener("resize", onResize);
    container.addEventListener("transitionend", onTransitionEnd);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => measure(false));
      ro.observe(container);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      container.removeEventListener("transitionend", onTransitionEnd);
      ro?.disconnect();
    };
  }, [containerRef, measure]);

  return (
    <span
      ref={pillRef}
      className="u417-pl"
      aria-hidden="true"
      data-testid={testId}
    />
  );
}
