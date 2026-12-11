"use client";
// Lucian UX/UI Prompt #415 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#415
import { Fragment, useEffect, useRef, useState } from "react";
import "./lucian-415.css";

export interface BreadcrumbStep {
  id: string;
  label: string;
  title?: string;
  onClick?: () => void;
}

export interface LucianBreadcrumbProps {
  items: ReadonlyArray<BreadcrumbStep>;
  ariaLabel?: string;
  /** Fold middle items behind `…` when the trail length is at least this count (default 4, matching #415). */
  collapseThreshold?: number;
  testId?: string;
}

export function LucianBreadcrumb({
  items,
  ariaLabel = "Location",
  collapseThreshold = 4,
  testId = "lucian-breadcrumb",
}: LucianBreadcrumbProps) {
  const [expanded, setExpanded] = useState(false);
  const firstHiddenRef = useRef<HTMLButtonElement | HTMLSpanElement | null>(null);
  const focusTimerRef = useRef<number>(0);
  const trailKey = items.map((item) => item.id).join("\u0000");

  useEffect(() => {
    setExpanded(false);
    if (focusTimerRef.current) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = 0;
    }
    return () => {
      if (focusTimerRef.current) {
        window.clearTimeout(focusTimerRef.current);
        focusTimerRef.current = 0;
      }
    };
  }, [trailKey]);

  const canFold = items.length >= collapseThreshold;
  const hiddenCount = canFold ? items.length - 2 : 0;

  return (
    <nav className="ux u415-inline" aria-label={ariaLabel} data-testid={testId}>
      <ol className="u415-ol">
        {items.map((item, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === items.length - 1;
          const isMiddle = !isFirst && !isLast;
          const isShut = canFold && !expanded && isMiddle;

          return (
            <Fragment key={item.id}>
              {idx === 1 && canFold && (
                <li
                  className={["u415-li", expanded && "is-shut"].filter(Boolean).join(" ")}
                  aria-hidden={expanded || undefined}
                  inert={expanded || undefined}
                >
                  <span>
                    <span className="u415-in">
                      <span className="u415-sep" aria-hidden="true">
                        <svg viewBox="0 0 10 10">
                          <path d="M3.8 2 6.8 5l-3 3" />
                        </svg>
                      </span>
                      <button
                        type="button"
                        className="u415-more"
                        aria-label={`Show ${hiddenCount} hidden ${hiddenCount === 1 ? "step" : "steps"}`}
                        aria-expanded={expanded}
                        onClick={() => {
                          setExpanded(true);
                          if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
                          focusTimerRef.current = window.setTimeout(() => {
                            focusTimerRef.current = 0;
                            firstHiddenRef.current?.focus({ preventScroll: true });
                          }, 40);
                        }}
                      >
                        …
                      </button>
                    </span>
                  </span>
                </li>
              )}

              <li
                className={["u415-li", isShut && "is-shut"].filter(Boolean).join(" ")}
                aria-hidden={isShut || undefined}
                inert={isShut || undefined}
              >
                <span>
                  <span className="u415-in">
                    {!isFirst && (
                      <span className="u415-sep" aria-hidden="true">
                        <svg viewBox="0 0 10 10">
                          <path d="M3.8 2 6.8 5l-3 3" />
                        </svg>
                      </span>
                    )}
                    {isLast && !item.onClick ? (
                      <span className="u415-cur" aria-current="page" title={item.title ?? item.label}>
                        {item.label}
                      </span>
                    ) : isLast ? (
                      <button
                        type="button"
                        className="u415-a"
                        aria-current="page"
                        title={item.title ?? item.label}
                        onClick={item.onClick}
                      >
                        {item.label}
                      </button>
                    ) : item.onClick ? (
                      <button
                        ref={idx === 1 ? (el) => { firstHiddenRef.current = el; } : undefined}
                        type="button"
                        className="u415-a"
                        title={item.title ?? item.label}
                        onClick={item.onClick}
                      >
                        {item.label}
                      </button>
                    ) : (
                      <span
                        ref={idx === 1 ? (el) => { firstHiddenRef.current = el; } : undefined}
                        tabIndex={idx === 1 ? -1 : undefined}
                        className="u415-a is-static"
                        title={item.title ?? item.label}
                      >
                        {item.label}
                      </span>
                    )}
                  </span>
                </span>
              </li>
            </Fragment>
          );
        })}
      </ol>
    </nav>
  );
}
