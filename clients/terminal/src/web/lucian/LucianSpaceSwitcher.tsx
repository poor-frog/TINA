"use client";
// Lucian UX/UI Prompt #037 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#037
import { useEffect, useRef, type ReactNode } from "react";
import { WebIcon, type WebIconName } from "../Icons";
import "./lucian-037.css";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface SpaceSwitcherEntry {
  id: string;
  label: string;
  active?: boolean;
  dotKind?: "mounted" | "paused" | "global";
  icon?: WebIconName;
  tag?: string;
  tagTone?: "default" | "shared" | "global";
  tone?: "default" | "muted" | "accent" | "danger";
  onSelect: () => void;
}

export interface SpaceSwitcherSection {
  id: string;
  title?: string;
  dividerBefore?: boolean;
  items: ReadonlyArray<SpaceSwitcherEntry>;
}

export interface LucianSpaceSwitcherProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  activeName: string;
  activeMeta: string;
  activeKind: "personal" | "extra" | "shared" | "global";
  activeId: string;
  sections: ReadonlyArray<SpaceSwitcherSection>;
  triggerIcon: ReactNode;
  testId?: string;
}

export function LucianSpaceSwitcher({
  open,
  onOpenChange,
  activeName,
  activeMeta,
  activeKind,
  activeId,
  sections,
  triggerIcon,
  testId = "lucian-space-switcher",
}: LucianSpaceSwitcherProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const chipRef = useRef<HTMLButtonElement>(null);
  const badgeRef = useRef<HTMLSpanElement>(null);
  const prevActiveIdRef = useRef<string>(activeId);
  const focusTimerRef = useRef<number>(0);

  // #037 playful badge bounce whenever the active space changes
  useEffect(() => {
    if (prevActiveIdRef.current !== activeId) {
      prevActiveIdRef.current = activeId;
      const badge = badgeRef.current;
      if (badge?.animate && !prefersReducedMotion()) {
        const anim = badge.animate(
          [{ transform: "scale(.6) rotate(-20deg)" }, { transform: "none" }],
          { duration: 450, easing: "cubic-bezier(.34, 1.45, .64, 1)" },
        );
        return () => anim.cancel();
      }
    }
  }, [activeId]);

  useEffect(() => {
    return () => {
      if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
    };
  }, []);

  // Clear gliding highlight and pending focus timer when menu closes
  useEffect(() => {
    if (open) return;
    if (focusTimerRef.current) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = 0;
    }
    const root = rootRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLElement>(".u037-list.is-hl").forEach((l) => l.classList.remove("is-hl"));
  }, [open]);

  // Escape, ArrowUp/ArrowDown, and Home/End roving focus across menu items
  useEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    if (!root) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onOpenChange(false);
        chipRef.current?.focus({ preventScroll: true });
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
        const items = Array.from(root.querySelectorAll<HTMLButtonElement>(".u037-it"));
        if (items.length === 0) return;
        e.preventDefault();
        if (e.key === "Home") {
          items[0]?.focus({ preventScroll: true });
          return;
        }
        if (e.key === "End") {
          items[items.length - 1]?.focus({ preventScroll: true });
          return;
        }
        const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextIdx = curIdx < 0 ? (delta > 0 ? 0 : items.length - 1) : (curIdx + delta + items.length) % items.length;
        items[nextIdx]?.focus({ preventScroll: true });
      }
    };

    root.addEventListener("keydown", onKeyDown);
    return () => root.removeEventListener("keydown", onKeyDown);
  }, [onOpenChange, open]);

  const scheduleFocusItem = (which: "first" | "last") => {
    if (focusTimerRef.current) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = 0;
      const root = rootRef.current;
      if (!root || !root.classList.contains("is-open")) return;
      const items = Array.from(root.querySelectorAll<HTMLButtonElement>(".u037-it"));
      const target = which === "last" ? items[items.length - 1] : items[0];
      target?.focus({ preventScroll: true });
    }, 60);
  };

  const highlightItem = (btn: HTMLButtonElement) => {
    const root = rootRef.current;
    const list = btn.closest<HTMLElement>(".u037-list");
    if (!root || !list) return;
    root.querySelectorAll<HTMLElement>(".u037-list").forEach((l) => {
      if (l !== list) l.classList.remove("is-hl");
    });
    const bar = list.querySelector<HTMLElement>(".u037-hl");
    const li = btn.parentElement;
    if (bar && li) {
      bar.style.setProperty("--y", `${li.offsetTop}px`);
      bar.style.setProperty("--h", `${btn.offsetHeight || 34}px`);
      list.classList.add("is-hl");
    }
  };

  const clearHighlights = () => {
    const root = rootRef.current;
    if (!root) return;
    root.querySelectorAll<HTMLElement>(".u037-list.is-hl").forEach((l) => l.classList.remove("is-hl"));
  };

  let staggerIdx = 0;

  return (
    <div
      ref={rootRef}
      className={["ux", "u037-wrap", open && "is-open"].filter(Boolean).join(" ")}
      onClick={(e) => e.stopPropagation()}
      data-testid={testId}
    >
      <button
        ref={chipRef}
        type="button"
        className="u037-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Switch space, current space ${activeName}`}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(e) => {
          if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !open) {
            e.preventDefault();
            onOpenChange(true);
            scheduleFocusItem(e.key === "ArrowUp" ? "last" : "first");
          }
        }}
      >
        <span
          ref={badgeRef}
          className={[
            "u037-ws",
            activeKind === "shared" && "is-shared",
            activeKind === "global" && "is-global",
          ]
            .filter(Boolean)
            .join(" ")}
          aria-hidden="true"
        >
          {triggerIcon}
        </span>
        <span className="u037-chip-text">
          <b>{activeName}</b>
          <small>{activeMeta}</small>
        </span>
        <svg className="u037-car" viewBox="0 0 20 20" aria-hidden="true">
          <path d="M6 8l4 4 4-4" />
        </svg>
      </button>

      <div
        className="u037-menu"
        role="menu"
        aria-label="Spaces menu"
        aria-hidden={!open}
        inert={!open || undefined}
        onPointerLeave={clearHighlights}
      >
        {sections.map((section) => {
          if (section.items.length === 0) return null;
          return (
            <div key={section.id}>
              {section.dividerBefore && <div className="u037-sep" role="separator" />}
              {section.title && <p className="u037-sec">{section.title}</p>}
              <ul className="u037-list">
                <li className="u037-hl" role="presentation" aria-hidden="true" />
                {section.items.map((item) => {
                  const idx = Math.min(10, staggerIdx++);
                  return (
                    <li key={item.id} role="none">
                      <button
                        type="button"
                        role="menuitem"
                        tabIndex={open ? 0 : -1}
                        aria-current={item.active ? "true" : undefined}
                        style={{ "--i": idx } as React.CSSProperties}
                        className={[
                          "u037-it",
                          item.tone === "muted" && "is-muted",
                          item.tone === "accent" && "is-accent",
                          item.tone === "danger" && "out",
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onPointerEnter={(e) => {
                          if (e.pointerType !== "touch") highlightItem(e.currentTarget);
                        }}
                        onFocus={(e) => highlightItem(e.currentTarget)}
                        onClick={() => item.onSelect()}
                      >
                        {item.dotKind && (
                          <span
                            className={[
                              "u037-dot",
                              item.dotKind === "mounted" && "is-mounted",
                              item.dotKind === "global" && "is-global",
                            ]
                              .filter(Boolean)
                              .join(" ")}
                            aria-hidden="true"
                          />
                        )}
                        {item.icon && <WebIcon name={item.icon} size={13} />}
                        <span className="u037-name">{item.label}</span>
                        {item.tag && (
                          <span
                            className={[
                              "u037-tag",
                              item.tagTone === "shared" && "is-shared",
                              item.tagTone === "global" && "is-global",
                            ]
                              .filter(Boolean)
                              .join(" ")}
                          >
                            {item.tag}
                          </span>
                        )}
                        {item.active && (
                          <svg className="u037-ck" viewBox="0 0 18 18" aria-hidden="true">
                            <path d="M4 9.5l3.5 3.5L14 6" />
                          </svg>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}
