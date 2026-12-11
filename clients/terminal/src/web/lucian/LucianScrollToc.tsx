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

function normalizeHeadingText(s: string): string {
  return s.replace(/\s+/g, " ").trim().toLowerCase();
}

function matchHeadingElements(
  content: HTMLElement,
  headings: ReadonlyArray<TocHeadingItem>,
): Array<HTMLElement | null> {
  const domHeadings = Array.from(content.querySelectorAll<HTMLElement>("h1, h2, h3, h4"));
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
  const liRefs = useRef<Array<HTMLLIElement | null>>([]);
  const markerRef = useRef<HTMLLIElement>(null);
  const clickLockUntilRef = useRef(0);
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
    setActiveIndex(0);
  }, [docKey, headingsKey]);

  useEffect(() => {
    const sc = scrollContainerRef.current;
    const content = contentRef.current;
    const mk = markerRef.current;
    if (!sc || !content || !mk || headings.length === 0) return;

    let raf = 0;
    const parentSc = sc.parentElement;

    const draw = () => {
      raf = 0;
      if (!sc.isConnected || !mk.isConnected) return;
      if (Date.now() < clickLockUntilRef.current) return;

      const activeSc =
        sc.scrollHeight > sc.clientHeight + 2
          ? sc
          : parentSc && parentSc.scrollHeight > parentSc.clientHeight + 2
            ? parentSc
            : sc;

      const els = matchHeadingElements(content, headings);
      const scRect = activeSc.getBoundingClientRect();
      const top = activeSc.scrollTop;
      const viewH = activeSc.clientHeight || 600;
      const bot = top + viewH;
      const scrollEnd = Math.max(activeSc.scrollHeight, bot);

      // Compute top offset of each heading section relative to sc's scroll content
      const offsets: number[] = els.map((el, idx) => {
        if (!el) return idx === 0 ? 0 : scrollEnd;
        const r = el.getBoundingClientRect();
        return r.top - scRect.top + top;
      });

      let first = -1;
      let last = -1;
      let best = 0;
      let bestV = -1;

      for (let i = 0; i < headings.length; i++) {
        const a = offsets[i];
        const b = i + 1 < headings.length ? Math.max(a + 24, offsets[i + 1]) : Math.max(a + 24, scrollEnd);
        const span = Math.max(1, b - a);
        const vis = Math.max(0, Math.min(b, bot) - Math.max(a, top)) / span;
        if (vis > 0.12) {
          if (first < 0) first = i;
          last = i;
        }
        if (vis > bestV) {
          bestV = vis;
          best = i;
        }
      }

      if (first < 0) {
        // Fallback: pick last heading scrolled past viewport top
        let passed = 0;
        for (let i = 0; i < offsets.length; i++) {
          if (offsets[i] <= top + 48) passed = i;
        }
        first = last = best = passed;
      }

      setActiveIndex((prev) => (prev === best ? prev : best));
      placeMarkerRange(first, last);
    };

    const scheduleDraw = () => {
      if (!raf && typeof window.requestAnimationFrame === "function") {
        raf = window.requestAnimationFrame(draw);
      } else if (typeof window.requestAnimationFrame !== "function") {
        draw();
      }
    };

    sc.addEventListener("scroll", scheduleDraw, { passive: true });
    parentSc?.addEventListener("scroll", scheduleDraw, { passive: true });
    window.addEventListener("resize", scheduleDraw, { passive: true });
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(scheduleDraw);
      ro.observe(sc);
      if (parentSc) ro.observe(parentSc);
      ro.observe(content);
    }
    scheduleDraw();

    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      sc.removeEventListener("scroll", scheduleDraw);
      parentSc?.removeEventListener("scroll", scheduleDraw);
      window.removeEventListener("resize", scheduleDraw);
      ro?.disconnect();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contentRef, docKey, headingsKey, scrollContainerRef]);

  if (headings.length === 0) return null;

  liRefs.current.length = headings.length;

  return (
    <nav className="ux u275-toc" aria-label={title} data-testid={testId}>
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
                  clickLockUntilRef.current = Date.now() + 450;
                  setActiveIndex(i);
                  placeMarkerRange(i, i);
                  onSelectHeading(h.text, i);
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
