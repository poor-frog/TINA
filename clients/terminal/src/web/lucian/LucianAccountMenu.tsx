// Lucian UX/UI Prompt #408 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#408
"use client";

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { WebIcon } from "../Icons";
import type { WebUser } from "../useWebIdentity";
import { LucianThemeToggle } from "./LucianThemeToggle";
import "./lucian-408.css";

export interface AccountMenuRequest {
  anchor: HTMLButtonElement;
  focusAt?: "first" | "last";
}

export function LucianAccountMenu({
  id, request, user, extensionStoreUrl, terminalHref, onSettings, onDownloadExtension, onSignOut, onClose,
}: {
  id: string;
  request: AccountMenuRequest | null;
  user: WebUser;
  extensionStoreUrl: string | null;
  terminalHref?: string;
  onSettings: () => void;
  onDownloadExtension: () => void;
  onSignOut: () => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<CSSProperties>();
  const [side, setSide] = useState<"top" | "bottom">("bottom");
  const items = () => Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]') ?? []);

  useLayoutEffect(() => {
    if (!request) return;
    const place = () => {
      const anchor = request.anchor.getBoundingClientRect();
      const center = anchor.left + anchor.width / 2;
      const width = Math.min(232, window.innerWidth - 24);
      const left = Math.max(12, Math.min(center - width / 2, window.innerWidth - width - 12));
      const estimatedHeight = menuRef.current?.offsetHeight || 260;
      const spaceBelow = window.innerHeight - anchor.bottom - 12;
      const spaceAbove = anchor.top - 12;
      const openAbove = spaceBelow < estimatedHeight + 12 && spaceAbove > spaceBelow;
      const arrowX = Math.max(20, Math.min(width - 20, center - left));
      setSide(openAbove ? "top" : "bottom");
      const nextStyle: CSSProperties & { "--u408-anchor": string } = {
        left,
        top: openAbove ? "auto" : anchor.bottom + 12,
        bottom: openAbove ? Math.max(12, window.innerHeight - anchor.top + 12) : "auto",
        "--u408-anchor": `${arrowX}px`,
      };
      setPosition(nextStyle);
    };
    place();
    if (request.focusAt) {
      const entries = items();
      (request.focusAt === "first" ? entries[0] : entries.at(-1))?.focus({ preventScroll: true });
    }
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [request]);

  useEffect(() => {
    if (!request) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!request.anchor.contains(target) && !menuRef.current?.contains(target)) onClose();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [request, onClose]);

  function closeWithFocus() {
    request?.anchor.focus({ preventScroll: true });
    onClose();
  }

  function handleKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
      }
      closeWithFocus();
      return;
    }
    const entries = items();
    const index = entries.indexOf(document.activeElement as HTMLElement);
    const last = entries.length - 1;
    const next = event.key === "Home" ? 0 : event.key === "End" ? last
      : event.key === "ArrowDown" ? (index + 1) % entries.length
      : event.key === "ArrowUp" ? (index <= 0 ? last : index - 1) : null;
    if (next === null) return;
    event.preventDefault();
    entries[next]?.focus();
  }

  return (
    <div className={`ux u408${request ? " is-open" : ""}`}>
      <div ref={menuRef} id={id} className="u408-m" data-side={side} role="menu" aria-label="Account menu"
        aria-hidden={!request} inert={!request} style={position} onKeyDown={handleKey}>
        <div className="u408-hd" style={{ "--i": 0 } as CSSProperties}>
          <b>{user.name}</b>
          {user.email && <span>{user.email}</span>}
        </div>
        <button type="button" className="u408-it" role="menuitem" tabIndex={-1}
          style={{ "--i": 1 } as CSSProperties} onClick={() => { closeWithFocus(); onSettings(); }}>
          <WebIcon name="settings" size={18} /><span>Settings</span>
        </button>
        <LucianThemeToggle />
        {extensionStoreUrl ? (
          <a href={extensionStoreUrl} target="_blank" rel="noopener noreferrer" className="u408-it" role="menuitem"
            tabIndex={-1} style={{ "--i": 3 } as CSSProperties} onClick={closeWithFocus}>
            <WebIcon name="puzzle" size={18} /><span>MeetTINA Extension</span><WebIcon name="externalLink" size={13} />
          </a>
        ) : (
          <button type="button" className="u408-it" role="menuitem" tabIndex={-1}
            style={{ "--i": 3 } as CSSProperties} onClick={() => { closeWithFocus(); onDownloadExtension(); }}>
            <WebIcon name="puzzle" size={18} /><span>MeetTINA Extension</span><WebIcon name="download" size={13} />
          </button>
        )}
        {terminalHref && (
          <a href={terminalHref} className="u408-it" role="menuitem" tabIndex={-1}
            style={{ "--i": 4 } as CSSProperties} onClick={closeWithFocus}>
            <WebIcon name="terminal" size={18} /><span>Open TINA Terminal</span>
          </a>
        )}
        <div className="u408-hr" role="separator" style={{ "--i": terminalHref ? 5 : 4 } as CSSProperties} />
        <button type="button" className="u408-it is-out" role="menuitem" tabIndex={-1}
          style={{ "--i": terminalHref ? 6 : 5 } as CSSProperties} onClick={() => { closeWithFocus(); onSignOut(); }}>
          <WebIcon name="logout" size={18} /><span>Log out</span>
        </button>
      </div>
    </div>
  );
}
