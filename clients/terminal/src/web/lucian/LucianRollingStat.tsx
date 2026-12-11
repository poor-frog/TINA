"use client";
// Lucian UX/UI Prompt #426 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#426
import { useCallback, useEffect, useMemo, useRef } from "react";
import "./lucian-426.css";

const DIGITS = "01234567890123456789".split("");

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface LucianRollingNumberProps {
  value: number | string;
  caption?: string;
  size?: "card" | "sm";
  liveAccent?: boolean;
  /** CSS selector of ancestor interactive container (e.g. `[data-u228-card]`) whose pointerenter triggers an odometer roll without re-rendering the parent. */
  hoverScopeSelector?: string;
  className?: string;
  testId?: string;
}

export function LucianRollingNumber({
  value,
  caption,
  size = "card",
  liveAccent = false,
  hoverScopeSelector = "[data-u228-card]",
  className,
  testId,
}: LucianRollingNumberProps) {
  const rootRef = useRef<HTMLSpanElement>(null);
  const colRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const shownRef = useRef(false);
  const prevDigitsRef = useRef<number[] | null>(null);
  const busyAtRef = useRef(0);
  const formatted = String(value);

  const tokens = useMemo(() => {
    let digitIdx = 0;
    return formatted.split("").map((ch, idx) => {
      if (/\d/.test(ch)) {
        const k = digitIdx++;
        return { kind: "digit" as const, digit: Number(ch), k, key: `d-${idx}-${k}` };
      }
      return { kind: "char" as const, ch, key: `c-${idx}-${ch}` };
    });
  }, [formatted]);

  const currentDigits = useMemo(
    () => tokens.filter((t): t is Extract<typeof t, { kind: "digit" }> => t.kind === "digit").map((t) => t.digit),
    [tokens],
  );

  const rollCols = useCallback((mode: "reveal" | "hover" | "update", prevDigits: number[] | null) => {
    const root = rootRef.current;
    if (!root) return;
    const cols = colRefs.current.filter((c): c is HTMLSpanElement => c !== null);
    if (cols.length === 0) return;

    if (prefersReducedMotion()) {
      for (const c of cols) {
        const d = Number(c.dataset.d ?? "0");
        c.style.transition = "none";
        c.style.setProperty("--d", String(d + 10));
      }
      return;
    }

    const toAnimate: Array<{ el: HTMLSpanElement; target: number }> = [];
    for (let i = 0; i < cols.length; i++) {
      const c = cols[i];
      const d = Number(c.dataset.d ?? "0");
      if (mode === "update" && prevDigits && prevDigits.length === cols.length) {
        const prev = prevDigits[i];
        if (prev === d) {
          c.style.transition = "none";
          c.style.setProperty("--d", String(d + 10));
          continue;
        }
        c.style.transition = "none";
        c.style.setProperty("--d", String(prev));
        toAnimate.push({ el: c, target: d + 10 });
      } else {
        c.style.transition = "none";
        c.style.setProperty("--d", String(mode === "hover" ? d : 0));
        toAnimate.push({ el: c, target: d + 10 });
      }
    }

    if (toAnimate.length === 0) return;
    void root.offsetWidth;
    for (const { el, target } of toAnimate) {
      el.style.transition = "";
      el.style.setProperty("--d", String(target));
    }
  }, []);

  // Enter-view reveal + smooth diff-only live updates (zero 0-flash on SSR/pre-IO!)
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    if (shownRef.current) {
      rollCols("update", prevDigitsRef.current);
      prevDigitsRef.current = currentDigits;
      return;
    }

    const reveal = () => {
      if (shownRef.current) return;
      shownRef.current = true;
      rollCols("reveal", null);
      prevDigitsRef.current = currentDigits;
    };

    if (typeof IntersectionObserver !== "undefined") {
      const io = new IntersectionObserver(
        (entries) => {
          if (entries[0]?.isIntersecting) {
            reveal();
            io.disconnect();
          }
        },
        { threshold: 0.25 },
      );
      io.observe(root);
      return () => io.disconnect();
    }

    reveal();
  }, [currentDigits, rollCols]);

  // Self-contained hover roll on enclosing card (or self) — avoids parent React re-renders!
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const host = (hoverScopeSelector ? root.closest<HTMLElement>(hoverScopeSelector) : null) ?? root;
    const onEnter = (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      if (!shownRef.current || prefersReducedMotion()) return;
      const now = Date.now();
      if (now - busyAtRef.current < 900) return;
      busyAtRef.current = now;
      rollCols("hover", null);
    };
    host.addEventListener("pointerenter", onEnter);
    return () => host.removeEventListener("pointerenter", onEnter);
  }, [hoverScopeSelector, rollCols]);

  colRefs.current.length = currentDigits.length;

  return (
    <span
      ref={rootRef}
      className={[
        "ux",
        "u426-inline",
        size === "sm" && "u426-sm",
        liveAccent && "is-live",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      data-value={formatted}
      data-testid={testId}
      aria-hidden="true"
    >
      <span className="u426-n">
        {tokens.map((tok) =>
          tok.kind === "digit" ? (
            <span key={tok.key} className="u426-col">
              <span
                ref={(el) => {
                  colRefs.current[tok.k] = el;
                }}
                data-d={tok.digit}
                style={{ "--k": tok.k, "--d": tok.digit + 10 } as React.CSSProperties}
              >
                {DIGITS.map((d, di) => (
                  <b key={di}>{d}</b>
                ))}
              </span>
            </span>
          ) : (
            <i key={tok.key}>{tok.ch}</i>
          ),
        )}
      </span>
      {caption && <span className="u426-inline-cap">{caption}</span>}
    </span>
  );
}
