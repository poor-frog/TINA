"use client";
// Lucian UX/UI Prompt #031 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#031
import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import "./lucian-031.css";

export interface SelectListboxOption<T extends string | number> {
  value: T;
  label: string;
  description?: string;
  badge: string;
  badgeGradient?: string;
}

/**
 * Custom select listbox (#031) with spring-unfolding menu, gliding active highlight,
 * spring checkmark, arrow-key navigation, capture-phase Escape handling, upward flip near
 * viewport bottom, and 600ms typeahead jump.
 */
export function LucianSelectListbox<T extends string | number>({
  options,
  value,
  onChange,
  label,
  ariaLabel,
  disabled = false,
}: {
  options: ReadonlyArray<SelectListboxOption<T>>;
  value: T;
  onChange: (next: T) => void;
  label?: string;
  ariaLabel: string;
  disabled?: boolean;
}) {
  const uid = useId().replace(/:/g, "");
  const listId = `u031-${uid}`;
  const labelId = `u031-lab-${uid}`;
  const valueId = `u031-val-${uid}`;
  const rootRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const valueRef = useRef<HTMLSpanElement | null>(null);
  const typedRef = useRef("");
  const typeTimerRef = useRef<number | null>(null);
  const blurTimerRef = useRef<number | null>(null);
  const focusRafRef = useRef<number>(0);

  const selectedIndex = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  );
  const [open, setOpen] = useState(false);
  const [openUp, setOpenUp] = useState(false);
  const [activeIndex, setActiveIndex] = useState(selectedIndex);

  useEffect(() => {
    setActiveIndex(selectedIndex);
  }, [selectedIndex]);

  const cancelPendingFocus = useCallback(() => {
    if (focusRafRef.current) {
      window.cancelAnimationFrame(focusRafRef.current);
      focusRafRef.current = 0;
    }
    if (blurTimerRef.current !== null) {
      window.clearTimeout(blurTimerRef.current);
      blurTimerRef.current = null;
    }
  }, []);

  const closeList = useCallback(
    (refocus: boolean) => {
      cancelPendingFocus();
      setOpen(false);
      if (refocus) btnRef.current?.focus({ preventScroll: true });
    },
    [cancelPendingFocus],
  );

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!open) return;
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        closeList(false);
      }
    };
    const onCaptureKeyDown = (e: KeyboardEvent) => {
      if (!open) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeList(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    // Capture phase ensures Escape closes the listbox before a wrapping Modal (e.g. /terminal SettingsDialog).
    window.addEventListener("keydown", onCaptureKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onCaptureKeyDown, true);
    };
  }, [open, closeList]);

  useEffect(() => {
    return () => {
      cancelPendingFocus();
      if (typeTimerRef.current !== null) window.clearTimeout(typeTimerRef.current);
    };
  }, [cancelPendingFocus]);

  const openList = () => {
    if (disabled) return;
    cancelPendingFocus();
    if (btnRef.current && typeof window !== "undefined") {
      const rect = btnRef.current.getBoundingClientRect();
      const needed = options.length * 42 + 24;
      const spaceBelow = window.innerHeight - rect.bottom;
      const spaceAbove = rect.top;
      setOpenUp(spaceBelow < needed && spaceAbove > spaceBelow);
    } else {
      setOpenUp(false);
    }
    setActiveIndex(selectedIndex);
    setOpen(true);
    focusRafRef.current = window.requestAnimationFrame(() => {
      focusRafRef.current = 0;
      listRef.current?.focus();
    });
  };

  const choose = (index: number) => {
    const picked = options[index];
    if (!picked) return;
    onChange(picked.value);
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (!reduced && valueRef.current?.animate) {
      valueRef.current.animate(
        [
          { transform: "translateY(8px)", opacity: 0 },
          { transform: "none", opacity: 1 },
        ],
        { duration: 380, easing: "cubic-bezier(.34,1.45,.64,1)" },
      );
    }
    closeList(true);
  };

  const selectedOption = options[selectedIndex] ?? options[0];
  if (!selectedOption) return null;

  return (
    <div
      ref={rootRef}
      className={`ux u031-f ${open ? "is-open" : ""}`}
      data-testid="lucian-select-listbox"
    >
      {label && (
        <span id={labelId} className="u031-lab">
          {label}
        </span>
      )}
      <button
        ref={btnRef}
        type="button"
        className="u031-btn"
        aria-label={label ? undefined : `${ariaLabel}: ${selectedOption.label}`}
        aria-labelledby={label ? `${labelId} ${valueId}` : undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        disabled={disabled}
        onClick={() => (open ? closeList(true) : openList())}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            openList();
          }
        }}
      >
        <span
          className="u031-flag"
          style={selectedOption.badgeGradient ? ({ "--c": selectedOption.badgeGradient } as CSSProperties) : undefined}
          aria-hidden="true"
        >
          {selectedOption.badge}
        </span>
        <span ref={valueRef} id={valueId} className="u031-v">
          <b>{selectedOption.label}</b>
          {selectedOption.description && <small>{selectedOption.description}</small>}
        </span>
        <svg className="u031-car" viewBox="0 0 18 18" aria-hidden="true">
          <path d="M4.5 7l4.5 4.5L13.5 7" />
        </svg>
      </button>

      <ul
        ref={listRef}
        id={listId}
        className={`u031-list ${open ? "is-open" : ""} ${openUp ? "is-up" : ""}`}
        role="listbox"
        tabIndex={-1}
        aria-label={ariaLabel}
        aria-activedescendant={open ? `${listId}-${activeIndex}` : undefined}
        onBlur={() => {
          if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
          blurTimerRef.current = window.setTimeout(() => {
            blurTimerRef.current = null;
            if (rootRef.current && !rootRef.current.contains(document.activeElement)) {
              setOpen(false);
            }
          }, 0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIndex((cur) => Math.min(options.length - 1, cur + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIndex((cur) => Math.max(0, cur - 1));
          } else if (e.key === "Home") {
            e.preventDefault();
            setActiveIndex(0);
          } else if (e.key === "End") {
            e.preventDefault();
            setActiveIndex(options.length - 1);
          } else if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            choose(activeIndex);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            closeList(true);
          } else if (e.key === "Tab") {
            closeList(false);
          } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            typedRef.current += e.key.toLowerCase();
            if (typeTimerRef.current !== null) window.clearTimeout(typeTimerRef.current);
            typeTimerRef.current = window.setTimeout(() => {
              typedRef.current = "";
            }, 600);
            const hit = options.findIndex(
              (o) =>
                o.label.toLowerCase().startsWith(typedRef.current) ||
                o.badge.toLowerCase().startsWith(typedRef.current),
            );
            if (hit >= 0) setActiveIndex(hit);
          }
        }}
      >
        <li
          className="u031-hl"
          role="presentation"
          aria-hidden="true"
          style={{ "--i": activeIndex } as CSSProperties}
        />
        {options.map((opt, idx) => (
          <li
            key={String(opt.value)}
            id={`${listId}-${idx}`}
            className="u031-o"
            role="option"
            aria-selected={idx === selectedIndex}
            onPointerMove={() => {
              if (activeIndex !== idx) setActiveIndex(idx);
            }}
            onClick={() => choose(idx)}
          >
            <span
              className="u031-flag"
              style={opt.badgeGradient ? ({ "--c": opt.badgeGradient } as CSSProperties) : undefined}
              aria-hidden="true"
            >
              {opt.badge}
            </span>
            <span className="u031-o-copy">
              <span>{opt.label}</span>
              {opt.description && <small>{opt.description}</small>}
            </span>
            <svg className="u031-ck" viewBox="0 0 18 18" aria-hidden="true">
              <path d="M4 9.5l3.5 3.5L14 6" />
            </svg>
          </li>
        ))}
      </ul>
    </div>
  );
}
