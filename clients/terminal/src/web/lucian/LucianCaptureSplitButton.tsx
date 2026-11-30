// Lucian UX/UI Prompt #010 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#010
"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { WebIcon } from "../Icons";
import "./lucian-010.css";

export function LucianCaptureSplitButton({
  onJoin,
  onSchedule,
  onConnectCalendar,
}: {
  onJoin: () => void;
  onSchedule: () => void;
  onConnectCalendar: () => void;
}) {
  const menuId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const caretRef = useRef<HTMLButtonElement>(null);
  const [focusAt, setFocusAt] = useState<"first" | "last" | null>(null);
  const menuOpen = focusAt !== null;
  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button") ?? []);

  useLayoutEffect(() => {
    if (!focusAt) return;
    const entries = items();
    (focusAt === "first" ? entries[0] : entries.at(-1))?.focus({ preventScroll: true });
  }, [focusAt]);

  useEffect(() => {
    if (!menuOpen) return;
    const dismissOutside = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setFocusAt(null);
    };
    document.addEventListener("pointerdown", dismissOutside);
    return () => document.removeEventListener("pointerdown", dismissOutside);
  }, [menuOpen]);

  const closeWithFocus = () => {
    setFocusAt(null);
    caretRef.current?.focus({ preventScroll: true });
  };

  function handleMenuKey(event: KeyboardEvent<HTMLUListElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      closeWithFocus();
      return;
    }
    const entries = items();
    const current = entries.indexOf(event.target as HTMLButtonElement);
    const last = entries.length - 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowDown" ? (current + 1) % entries.length
      : event.key === "ArrowUp" ? (current <= 0 ? last : current - 1) : null;
    if (next === null) return;
    event.preventDefault();
    entries[next]?.focus({ preventScroll: true });
  }

  const options = [
    { icon: "broadcast", title: "Join live meeting", description: "Send TINA bot to Google Meet, Zoom, Teams, Jitsi or Discord", action: onJoin },
    { icon: "calendarCheck", title: "Plan / Schedule meeting", description: "Add an upcoming call with auto-join & meeting prep", action: onSchedule },
    { icon: "calendar", title: "Connect Calendar", description: "Auto-capture meetings from Google or ICS feeds", action: onConnectCalendar },
  ] as const;

  return (
    <div ref={rootRef} className="ux u010" data-open={menuOpen ? "1" : "0"}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusAt(null);
      }}>
      <div className="u010-grp">
        <button type="button" className="u010-main" aria-label="Capture"
          onClick={() => { setFocusAt(null); onJoin(); }}>
          <span className="u010-ic" aria-hidden="true"><WebIcon name="capture" size={15} /></span>
          <span className="u010-labs">Capture</span>
        </button>
        <span className="u010-div" aria-hidden="true" />
        <button ref={caretRef} type="button" className="u010-caret" aria-label="More capture options"
          aria-haspopup="menu" aria-expanded={menuOpen} aria-controls={menuId}
          onClick={() => setFocusAt(menuOpen ? null : "first")}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              const next = event.key === "ArrowDown" ? "first" : "last";
              if (menuOpen) {
                const entries = items();
                (next === "first" ? entries[0] : entries.at(-1))?.focus({ preventScroll: true });
              } else {
                setFocusAt(next);
              }
            } else if (event.key === "Escape" && menuOpen) {
              event.stopPropagation();
              closeWithFocus();
            }
          }}>
          <WebIcon name="chevronDown" size={14} strokeWidth={2.2} />
        </button>
      </div>
      <ul ref={menuRef} id={menuId} className="u010-menu" role="menu" aria-label="Capture options"
        aria-hidden={!menuOpen} inert={!menuOpen} onKeyDown={handleMenuKey}>
        {options.map(({ icon, title, description, action }) => (
          <li key={title} role="none">
            <button type="button" className="u010-opt" role="menuitem" tabIndex={-1}
              onClick={() => { closeWithFocus(); action(); }}>
              <span className="u010-oi" aria-hidden="true"><WebIcon name={icon} size={18} /></span>
              <span><strong>{title}</strong><small>{description}</small></span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
