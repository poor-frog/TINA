"use client";
// Lucian UX/UI Prompt #475 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#475
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { WebIcon, type WebIconName } from "../Icons";
import "./lucian-475.css";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface MorphingMenuAction {
  id: string;
  label: string;
  hint?: string;
  doneLabel: string;
  icon: WebIconName;
  tone?: "blue" | "amber" | "mint" | "violet" | "accent";
  onSelect: () => void;
}

export interface LucianMorphingNewMenuProps {
  label?: string;
  items: ReadonlyArray<MorphingMenuAction>;
  align?: "left" | "right";
  compact?: boolean;
  onBeforeOpen?: () => void;
  testId?: string;
}

export function LucianMorphingNewMenu({
  label = "New page",
  items,
  align = "right",
  compact = false,
  onBeforeOpen,
  testId = "lucian-morphing-new-menu",
}: LucianMorphingNewMenuProps) {
  const [open, setOpen] = useState(false);
  const [resolvedAlign, setResolvedAlign] = useState<"left" | "right">(align);
  const [displayLabel, setDisplayLabel] = useState(label);
  const [isDone, setIsDone] = useState(false);
  const [isSwapping, setIsSwapping] = useState(false);
  const [hlIdx, setHlIdx] = useState(-1);
  const [hlY, setHlY] = useState(0);

  const rootRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const labelRef = useRef<HTMLSpanElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const timersRef = useRef<number[]>([]);
  const menuId = useId();

  const clearTimers = useCallback(() => {
    for (const id of timersRef.current) window.clearTimeout(id);
    timersRef.current = [];
  }, []);

  const schedule = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      if (rootRef.current?.isConnected) fn();
    }, ms);
    timersRef.current.push(id);
    return id;
  }, []);

  useEffect(() => {
    setDisplayLabel(label);
    setIsDone(false);
  }, [label]);

  useEffect(() => {
    return () => clearTimers();
  }, [clearTimers]);

  const fitClosedWidth = useCallback(() => {
    if (compact) return;
    const root = rootRef.current;
    const lb = labelRef.current;
    if (!root || !lb) return;
    const w = lb.getBoundingClientRect().width;
    if (w > 0) {
      root.style.setProperty("--u475-w", `${Math.max(112, Math.ceil(34 + w + 16))}px`);
    }
  }, [compact]);

  // Measure closed pill width dynamically so swap text never clips (and re-measure after webfonts load)
  useLayoutEffect(() => {
    fitClosedWidth();
  }, [displayLabel, fitClosedWidth]);

  useEffect(() => {
    if (compact || typeof document === "undefined" || !document.fonts?.ready) return;
    let alive = true;
    void document.fonts.ready.then(() => {
      if (alive && rootRef.current?.isConnected) fitClosedWidth();
    });
    return () => {
      alive = false;
    };
  }, [compact, fitClosedWidth]);

  const openMenu = useCallback(
    (focusTarget?: "first" | "last") => {
      onBeforeOpen?.();
      // Compute horizontal clipping bounds (viewport intersected with nearest overflow-x clipping ancestor such as .main)
      const root = rootRef.current;
      const rect = root?.getBoundingClientRect();
      if (root && rect && rect.width > 0) {
        const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
        let boundLeft = 8;
        let boundRight = vw - 8;
        let clipEl: HTMLElement | null = root.parentElement;
        while (clipEl && clipEl !== document.body && clipEl !== document.documentElement) {
          const ox = typeof window !== "undefined" ? window.getComputedStyle(clipEl).overflowX : "";
          if (ox === "hidden" || ox === "clip" || ox === "auto" || ox === "scroll") {
            const cr = clipEl.getBoundingClientRect();
            if (cr.width > 0) {
              boundLeft = Math.max(boundLeft, cr.left + 8);
              boundRight = Math.min(boundRight, cr.right - 8);
            }
          }
          clipEl = clipEl.parentElement;
        }
        const openWidth = 236;
        if (align === "right" && rect.right - openWidth < boundLeft) {
          setResolvedAlign("left");
        } else if (align === "left" && rect.left + openWidth > boundRight) {
          setResolvedAlign("right");
        } else {
          setResolvedAlign(align);
        }
      } else {
        setResolvedAlign(align);
      }
      setOpen(true);
      setHlIdx(-1);
      if (focusTarget) {
        schedule(() => {
          const idx = focusTarget === "last" ? items.length - 1 : 0;
          const btn = itemRefs.current[idx];
          if (btn) {
            btn.focus({ preventScroll: true });
            setHlY(btn.offsetTop);
            setHlIdx(idx);
          }
        }, prefersReducedMotion() ? 0 : 60);
      }
    },
    [align, items.length, onBeforeOpen, schedule],
  );

  const closeMenu = useCallback(() => {
    setOpen(false);
    setHlIdx(-1);
  }, []);

  // Outside click dismiss
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (shellRef.current && e.target instanceof Node && !shellRef.current.contains(e.target)) {
        closeMenu();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [closeMenu, open]);

  const swapLabel = useCallback(
    (nextText: string, done: boolean) => {
      if (prefersReducedMotion()) {
        setDisplayLabel(nextText);
        setIsDone(done);
        return;
      }
      setIsSwapping(true);
      schedule(() => {
        setDisplayLabel(nextText);
        setIsDone(done);
        setIsSwapping(false);
      }, 160);
    },
    [schedule],
  );

  const handleSelectItem = (item: MorphingMenuAction) => {
    closeMenu();
    clearTimers();
    item.onSelect();
    const rm = prefersReducedMotion();
    schedule(() => swapLabel(item.doneLabel, true), rm ? 0 : 180);
    schedule(() => swapLabel(label, false), rm ? 1200 : 1800);
  };

  const openHeight = (compact ? 34 : 38) + items.length * 40 + 10;
  itemRefs.current.length = items.length;

  return (
    <div
      ref={rootRef}
      className={[
        "ux",
        "u475-inline",
        resolvedAlign === "left" && "is-left",
        compact && "is-compact",
        open && "is-open",
      ]
        .filter(Boolean)
        .join(" ")}
      data-testid={testId}
    >
      <div
        ref={shellRef}
        className={["u475-sh", open && "is-open", isDone && "is-done"].filter(Boolean).join(" ")}
        style={{ "--u475-open-h": `${openHeight}px` } as React.CSSProperties}
      >
        <button
          ref={triggerRef}
          type="button"
          className="u475-tg"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={menuId}
          aria-label={label}
          onClick={() => (open ? closeMenu() : openMenu())}
          onKeyDown={(e) => {
            if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !open) {
              e.preventDefault();
              openMenu(e.key === "ArrowUp" ? "last" : "first");
            } else if (e.key === "Escape" && open) {
              e.preventDefault();
              e.stopPropagation();
              closeMenu();
            }
          }}
        >
          <span className="u475-pi" aria-hidden="true">
            <svg className="p" viewBox="0 0 10 10">
              <path d="M5 1.5v7M1.5 5h7" />
            </svg>
            <svg className="k" viewBox="0 0 10 10">
              <path d="m2 5.2 2 2 4-4.4" />
            </svg>
          </span>
          <span ref={labelRef} className={["u475-lb", isSwapping && "is-swap"].filter(Boolean).join(" ")}>
            {displayLabel}
          </span>
        </button>

        <div
          id={menuId}
          className={["u475-mn", hlIdx >= 0 && "is-hl"].filter(Boolean).join(" ")}
          role="menu"
          aria-label={label}
          aria-hidden={!open}
          inert={!open || undefined}
          onPointerLeave={() => {
            if (!shellRef.current?.querySelector(".u475-mn")?.contains(document.activeElement)) {
              setHlIdx(-1);
            }
          }}
          onKeyDown={(e) => {
            const n = items.length;
            if (n === 0) return;
            const cur = itemRefs.current.indexOf(document.activeElement as HTMLButtonElement);
            let next = -1;
            if (e.key === "ArrowDown") next = (cur + 1) % n;
            else if (e.key === "ArrowUp") next = (cur - 1 + n) % n;
            else if (e.key === "Home") next = 0;
            else if (e.key === "End") next = n - 1;
            else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              closeMenu();
              triggerRef.current?.focus({ preventScroll: true });
              return;
            } else if (e.key === "Tab") {
              closeMenu();
              return;
            }
            if (next >= 0) {
              e.preventDefault();
              const btn = itemRefs.current[next];
              if (btn) {
                btn.focus({ preventScroll: true });
                setHlY(btn.offsetTop);
                setHlIdx(next);
              }
            }
          }}
        >
          <span
            className="u475-hl"
            aria-hidden="true"
            style={{ "--u475-y": `${hlY}px` } as React.CSSProperties}
          />
          {items.map((item, idx) => (
            <button
              key={item.id}
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              type="button"
              role="menuitem"
              tabIndex={open ? 0 : -1}
              className="u475-it"
              data-tone={item.tone ?? "accent"}
              style={{ "--u475-i": idx } as React.CSSProperties}
              onPointerEnter={(e) => {
                if (e.pointerType !== "touch") {
                  setHlY(e.currentTarget.offsetTop);
                  setHlIdx(idx);
                }
              }}
              onFocus={(e) => {
                setHlY(e.currentTarget.offsetTop);
                setHlIdx(idx);
              }}
              onClick={() => handleSelectItem(item)}
            >
              <i aria-hidden="true">
                <WebIcon name={item.icon} size={14} />
              </i>
              <span>{item.label}</span>
              {item.hint && <span className="u475-it-sub">{item.hint}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
