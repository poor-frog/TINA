"use client";
// Lucian UX/UI Prompt #275 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#275
import { useEffect, useRef, useState, type RefObject } from "react";
import "./lucian-275.css";

export interface TocHeadingItem {
  text: string;
  level: number;
}

export interface LucianScrollTocProps {
  headings: ReadonlyArray<TocHeadingItem>;
  scrollContainerRef: RefObject<HTMLElement | null>;
  contentRef: RefObject<HTMLElement | null>;
  onSelectHeading: (text: string, index: number) => void;
  /** Identifies the open document so switching between two pages with identical heading titles resets state cleanly. */
  docKey?: string | null;
  title?: string;
  testId?: string;
}

const HEADING_SELECTOR = "h1, h2, h3, h4, [data-md-heading]";

function normalizeHeadingText(s: string): string {
  return s.replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

function matchHeadingElements(
  content: HTMLElement,
  headings: ReadonlyArray<TocHeadingItem>,
): Array<HTMLElement | null> {
  const domHeadings = Array.from(content.querySelectorAll<HTMLElement>(HEADING_SELECTOR));
  let cursor = 0;
  return headings.map((h) => {
    const needle = normalizeHeadingText(h.text);
    for (let i = cursor; i < domHeadings.length; i++) {
      if (normalizeHeadingText(domHeadings[i].textContent ?? "") === needle) {
        cursor = i + 1;
        return domHeadings[i];
      }
    }
    return domHeadings.find((el) => normalizeHeadingText(el.textContent ?? "") === needle) ?? null;
  });
}

function findScrollableRail(el: HTMLElement | null): HTMLElement | null {
  let cur = el?.parentElement ?? null;
  while (cur && cur !== document.body) {
    const style = window.getComputedStyle(cur);
    if ((style.overflowY === "auto" || style.overflowY === "scroll") && cur.scrollHeight > cur.clientHeight + 2) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

export function LucianScrollToc({
  headings,
  scrollContainerRef,
  contentRef,
  onSelectHeading,
  docKey = null,
  title = "On this page",
  testId = "lucian-scroll-toc",
}: LucianScrollTocProps) {
  const [activeIndex, setActiveIndex] = useState(0);
  const navRef = useRef<HTMLElement>(null);
  const liRefs = useRef<Array<HTMLLIElement | null>>([]);
  const markerRef = useRef<HTMLLIElement>(null);
  const clickLockUntilRef = useRef(0);
  const clickUnlockTimerRef = useRef<number | null>(null);
  const scheduleDrawRef = useRef<(() => void) | null>(null);
  const headingsKey = headings.map((h) => `${h.level}:${h.text}`).join("\u0000");

  const placeMarkerRange = (firstIdx: number, lastIdx: number) => {
    const mk = markerRef.current;
    if (!mk) return;
    const firstLi = liRefs.current[firstIdx];
    const lastLi = liRefs.current[lastIdx];
    if (firstLi && lastLi) {
      const y0 = firstLi.offsetTop;
      const y1 = lastLi.offsetTop + lastLi.offsetHeight;
      mk.style.transform = `translateY(${y0}px)`;
      mk.style.height = `${Math.max(18, y1 - y0)}px`;
      mk.style.opacity = "1";
    } else {
      mk.style.opacity = "0";
    }
  };

  useEffect(() => {
    clickLockUntilRef.current = 0;
    if (clickUnlockTimerRef.current !== null) {
      window.clearTimeout(clickUnlockTimerRef.current);
      clickUnlockTimerRef.current = null;
    }
    setActiveIndex(0);
  }, [docKey, headingsKey]);

  useEffect(() => {
    const sc = scrollContainerRef.current;
    const mk = markerRef.current;
    if (!sc || !mk || headings.length === 0) return;

    let raf = 0;
    const parentSc = sc.parentElement;

    const draw = () => {
      raf = 0;
      if (!sc.isConnected || !mk.isConnected) return;
      if (Date.now() < clickLockUntilRef.current) return;

      const content = contentRef.current;
      if (!content) {
        placeMarkerRange(0, 0);
        return;
      }

      const activeSc =
        sc.scrollHeight > sc.clientHeight + 2
          ? sc
          : parentSc && parentSc.scrollHeight > parentSc.clientHeight + 2
            ? parentSc
            : sc;

      const els = matchHeadingElements(content, headings);
      if (els.every((el) => el === null)) {
        // Async MDX compilation may still be showing "rendering…" — wait for MutationObserver.
        placeMarkerRange(0, 0);
        return;
      }

      const scRect = activeSc.getBoundingClientRect();
      const top = activeSc.scrollTop;
      const viewH = activeSc.clientHeight || 600;
      const bot = top + viewH;
      const scrollEnd = Math.max(activeSc.scrollHeight, bot);

      // Compute top offset of each heading section relative to activeSc's scroll content.
      let lastKnown = 0;
      const offsets: number[] = els.map((el, idx) => {
        if (!el) return idx === 0 ? 0 : lastKnown;
        const r = el.getBoundingClientRect();
        lastKnown = r.top - scRect.top + top;
        return lastKnown;
      });

      let first = -1;
      let last = -1;
      let best = 0;

      const atBottom = top > 0 && top + viewH >= scrollEnd - 8;
      if (scrollEnd <= viewH + 4 && top <= 1) {
        first = last = best = 0;
      } else if (atBottom) {
        best = headings.length - 1;
        first = best;
        for (let i = 0; i < offsets.length; i++) {
          if (offsets[i] >= top - 8) {
            first = i;
            break;
          }
        }
        last = best;
      } else {
        // Active reading heading: last heading at or above the upper reading anchor line.
        const anchorY = top + Math.min(120, Math.max(48, viewH * 0.22));
        for (let i = 0; i < offsets.length; i++) {
          if (offsets[i] <= anchorY) {
            best = i;
          }
        }

        // Spanning track covers sections meaningfully visible in the viewport around `best`.
        for (let i = 0; i < headings.length; i++) {
          const a = offsets[i];
          const b = i + 1 < headings.length ? Math.max(a + 24, offsets[i + 1]) : Math.max(a + 24, scrollEnd);
          const span = Math.max(1, b - a);
          const overlap = Math.max(0, Math.min(b, bot) - Math.max(a, top));
          const vis = overlap / span;
          if (overlap >= Math.min(36, span * 0.35) || vis > 0.15) {
            if (first < 0) first = i;
            last = i;
          }
        }

        if (first < 0) {
          first = last = best;
        } else {
          if (best < first) first = best;
          if (best > last) last = best;
        }
      }

      setActiveIndex((prev) => (prev === best ? prev : best));
      placeMarkerRange(first, last);

      // Keep active TOC item visible if the right outline rail itself overflows.
      const activeLi = liRefs.current[best];
      const rail = activeLi ? findScrollableRail(navRef.current) : null;
      if (activeLi && rail && rail !== activeSc) {
        const liRect = activeLi.getBoundingClientRect();
        const railRect = rail.getBoundingClientRect();
        if (liRect.top < railRect.top + 12) {
          rail.scrollTop = Math.max(0, rail.scrollTop - (railRect.top + 12 - liRect.top));
        } else if (liRect.bottom > railRect.bottom - 12) {
          rail.scrollTop += liRect.bottom - (railRect.bottom - 12);
        }
      }
    };

    const scheduleDraw = () => {
      if (!raf && typeof window.requestAnimationFrame === "function") {
        raf = window.requestAnimationFrame(draw);
      } else if (typeof window.requestAnimationFrame !== "function") {
        draw();
      }
    };
    scheduleDrawRef.current = scheduleDraw;

    sc.addEventListener("scroll", scheduleDraw, { passive: true });
    parentSc?.addEventListener("scroll", scheduleDraw, { passive: true });
    window.addEventListener("resize", scheduleDraw, { passive: true });

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleDraw);
      ro.observe(sc);
      if (parentSc) ro.observe(parentSc);
      if (contentRef.current) ro.observe(contentRef.current);
    }

    // Observe async MDX compile completion & document mount inside the scroll container.
    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      mo = new MutationObserver(() => {
        if (ro && contentRef.current) ro.observe(contentRef.current);
        scheduleDraw();
      });
      mo.observe(sc, { childList: true, subtree: true });
      if (contentRef.current && !sc.contains(contentRef.current)) {
        mo.observe(contentRef.current, { childList: true, subtree: true });
      }
    }

    scheduleDraw();

    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      if (clickUnlockTimerRef.current !== null) {
        window.clearTimeout(clickUnlockTimerRef.current);
        clickUnlockTimerRef.current = null;
      }
      scheduleDrawRef.current = null;
      sc.removeEventListener("scroll", scheduleDraw);
      parentSc?.removeEventListener("scroll", scheduleDraw);
      window.removeEventListener("resize", scheduleDraw);
      ro?.disconnect();
      mo?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentRef, docKey, headingsKey, scrollContainerRef]);

  if (headings.length === 0) return null;

  liRefs.current.length = headings.length;

  return (
    <nav ref={navRef} className="ux u275-toc" aria-label={title} data-testid={testId}>
      <p className="u275-title">{title}</p>
      <ul className="u275-ul">
        <li ref={markerRef} className="u275-mk" role="presentation" aria-hidden="true" />
        {headings.map((h, i) => {
          const isOn = i === activeIndex;
          return (
            <li
              key={`${h.text}-${i}`}
              ref={(el) => {
                liRefs.current[i] = el;
              }}
            >
              <button
                type="button"
                className={["u275-ti", h.level >= 3 && "is-sub", isOn && "on"].filter(Boolean).join(" ")}
                aria-current={isOn ? "true" : undefined}
                onClick={() => {
                  clickLockUntilRef.current = Date.now() + 550;
                  setActiveIndex(i);
                  placeMarkerRange(i, i);
                  onSelectHeading(h.text, i);
                  if (clickUnlockTimerRef.current !== null) {
                    window.clearTimeout(clickUnlockTimerRef.current);
                  }
                  clickUnlockTimerRef.current = window.setTimeout(() => {
                    clickUnlockTimerRef.current = null;
                    clickLockUntilRef.current = 0;
                    scheduleDrawRef.current?.();
                  }, 600);
                }}
              >
                {h.text}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
