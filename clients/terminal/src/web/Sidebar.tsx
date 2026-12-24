"use client";
// Lucian UX/UI Prompt #417 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#417
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
import { Search } from "lucide-react";
import "./lucian/lucian-417.css";
import { WebAvatar } from "./Avatar";
import { WebIcon, type WebIconName } from "./Icons";
import { TinaPetAvatar } from "../ui-kit/TinaPetAvatar";
import type { AskActivityStatus } from "./AskTinaView";
import type { WebUser } from "./useWebIdentity";

export type WebNavView = "home" | "ask" | "meetings" | "meeting" | "knowledge" | "tasks" | "routines" | "settings";

export function WebSidebar({
  active,
  user,
  collapsed,
  mobileOpen,
  liveCount,
  askStatus = "idle",
  searchOpen = false,
  meetingsOnly,
  canOpenTerminal,
  terminalHref,
  onToggleCollapse,
  onOpenSearch,
  onNavigate,
  accountMenuTrigger,
  onCloseMobile,
}: {
  active: WebNavView;
  user: WebUser;
  collapsed: boolean;
  mobileOpen: boolean;
  liveCount: number;
  askStatus?: AskActivityStatus;
  searchOpen?: boolean;
  meetingsOnly: boolean;
  canOpenTerminal: boolean;
  terminalHref: string;
  onToggleCollapse: () => void;
  onOpenSearch?: () => void;
  onNavigate: (view: Exclude<WebNavView, "meeting">) => void;
  accountMenuTrigger: ButtonHTMLAttributes<HTMLButtonElement>;
  onCloseMobile: () => void;
}) {
  const isCollapsed = collapsed && !mobileOpen;
  const [isMac, setIsMac] = useState(true);
  useEffect(() => {
    if (typeof navigator !== "undefined") {
      setIsMac(/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent));
    }
  }, []);
  const primaryNavRef = useRef<HTMLElement | null>(null);
  const pillRef = useRef<HTMLSpanElement | null>(null);
  const hasShownPillRef = useRef(false);

  const activePrimaryId: Exclude<WebNavView, "meeting" | "settings"> | null =
    active === "settings"
      ? null
      : active === "meeting"
        ? "meetings"
        : active;

  const syncPrimaryHighlight = useCallback(
    (animate: boolean) => {
      const nav = primaryNavRef.current;
      const pill = pillRef.current;
      if (!nav || !pill) return;

      if (!activePrimaryId) {
        pill.classList.remove("is-visible");
        hasShownPillRef.current = false;
        return;
      }

      const activeBtn = nav.querySelector<HTMLElement>(`[data-nav-id="${activePrimaryId}"]`);
      if (!activeBtn) {
        pill.classList.remove("is-visible");
        hasShownPillRef.current = false;
        return;
      }

      const top = activeBtn.offsetTop;
      const height = activeBtn.offsetHeight;
      if (height <= 0) {
        pill.classList.remove("is-visible");
        hasShownPillRef.current = false;
        return;
      }
      const shouldAnimate = animate && hasShownPillRef.current;

      if (!shouldAnimate) pill.style.transition = "none";
      pill.style.setProperty("--py", `${top}px`);
      pill.style.setProperty("--ph", `${height}px`);
      pill.classList.add("is-visible");
      if (!shouldAnimate) {
        void pill.offsetWidth;
        pill.style.transition = "";
      }
      hasShownPillRef.current = true;
    },
    [activePrimaryId],
  );

  useLayoutEffect(() => {
    syncPrimaryHighlight(true);
  }, [syncPrimaryHighlight, meetingsOnly, mobileOpen]);

  useEffect(() => {
    const nav = primaryNavRef.current;
    if (!nav) return;
    const onResize = () => syncPrimaryHighlight(false);
    window.addEventListener("resize", onResize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => syncPrimaryHighlight(false));
      ro.observe(nav);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
    };
  }, [syncPrimaryHighlight]);

  const handlePrimaryKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const nav = primaryNavRef.current;
    if (!nav) return;
    const items = Array.from(nav.querySelectorAll<HTMLButtonElement>(".tina-web-nav-item"));
    const idx = items.indexOf(e.currentTarget);
    if (idx < 0) return;
    const nextIdx = e.key === "ArrowDown" ? idx + 1 : idx - 1;
    const target = items[nextIdx];
    if (!target) return;
    e.preventDefault();
    target.focus();
  };

  const navBtn = (
    id: Exclude<WebNavView, "meeting">,
    icon: WebIconName,
    label: string,
    opts?: { ask?: boolean; badge?: number; status?: AskActivityStatus; inPrimary?: boolean },
  ) => {
    const isActive = active === id || (id === "meetings" && active === "meeting");
    const showStatus = !isActive && opts?.status && opts.status !== "idle";
    const statusLabel =
      opts?.status === "approval"
        ? "Tina needs your approval in Ask Tina"
        : "Tina is replying in the background";
    return (
      <button
        key={id}
        type="button"
        data-nav-id={id}
        className={`u417-it tina-web-nav-item ${isActive ? "active" : ""} ${opts?.ask ? "ask" : ""} ${showStatus ? "has-status" : ""}`}
        aria-label={label}
        aria-current={isActive ? "page" : undefined}
        title={showStatus ? `${label} — ${statusLabel}` : isCollapsed ? label : undefined}
        onKeyDown={opts?.inPrimary ? handlePrimaryKeyDown : undefined}
        onClick={() => {
          onNavigate(id);
          onCloseMobile();
        }}
      >
        {opts?.ask ? (
          <span className="tina-web-nav-pet" aria-hidden="true">
            <TinaPetAvatar
              size={20}
              state={
                opts.status === "busy"
                  ? "streaming"
                  : opts.status === "approval"
                    ? "thinking"
                    : "idle"
              }
              animated={isActive || opts.status === "busy" || opts.status === "approval"}
              interactive={false}
            />
          </span>
        ) : (
          <WebIcon name={icon} size={16} strokeWidth={1.7} />
        )}
        <span className="u417-lb tina-web-nav-label">{label}</span>
        {showStatus ? (
          <span
            className={`tina-web-nav-status ${opts.status}`}
            role="status"
            aria-label={statusLabel}
            title={statusLabel}
          />
        ) : null}
        {opts?.badge ? <span className="u417-bd tina-web-nav-badge">{opts.badge}</span> : null}
      </button>
    );
  };

  return (
    <aside
      className={`ux u417-sb tina-web-sidebar ${isCollapsed ? "collapsed is-rail" : ""} ${mobileOpen ? "mobile-open" : ""}`}
    >
      <div className="tina-web-sidebar-head">
        <button
          type="button"
          className="tina-web-brand-btn"
          aria-label={isCollapsed ? "Expand sidebar" : "MeetTINA Home"}
          title={isCollapsed ? "Expand sidebar" : "MeetTINA"}
          onClick={() => {
            if (isCollapsed) {
              onToggleCollapse();
              return;
            }
            onNavigate("home");
            onCloseMobile();
          }}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src="/tina-logo.svg"
            alt=""
            width={22}
            height={22}
            className="tina-web-brand-logo"
            draggable={false}
          />
          <span className="u417-lb tina-web-brand-name" aria-hidden={isCollapsed || undefined}>
            MeetTINA
          </span>
        </button>

        <button
          type="button"
          className="tina-web-collapse-btn"
          aria-label={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!isCollapsed}
          title={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={onToggleCollapse}
        >
          <svg
            className="tina-web-collapse-icon"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3.5" y="3.5" width="17" height="17" rx="4.5" />
            <path d="M8.5 7.5v9" className="tina-web-collapse-rail" />
            {isCollapsed ? (
              <path d="M13 9.25 16 12l-3 2.75" className="tina-web-collapse-chevron" data-dir="expand" />
            ) : (
              <path d="M16 9.25 13 12l3 2.75" className="tina-web-collapse-chevron" data-dir="collapse" />
            )}
          </svg>
        </button>
      </div>

      {onOpenSearch && (
        <button
          type="button"
          className="tina-web-side-search"
          data-testid="sidebar-search-btn"
          aria-label="Search meetings and tasks"
          aria-keyshortcuts={isMac ? "Meta+K" : "Control+K"}
          aria-haspopup="dialog"
          aria-expanded={searchOpen}
          title={isCollapsed ? `Search… (${isMac ? "⌘K" : "Ctrl K"})` : undefined}
          onClick={() => {
            onOpenSearch();
            onCloseMobile();
          }}
        >
          <Search size={15} strokeWidth={1.9} className="tina-web-side-search-icon" aria-hidden="true" />
          <span className="u417-lb tina-web-side-search-label" aria-hidden={isCollapsed || undefined}>
            Search…
          </span>
          <kbd className="u417-lb tina-web-side-search-kbd" aria-hidden={isCollapsed || undefined}>
            {isMac ? "⌘K" : "Ctrl K"}
          </kbd>
        </button>
      )}

      <nav ref={primaryNavRef} className="tina-web-nav tina-web-nav-primary" aria-label="Primary navigation">
        <span ref={pillRef} className="u417-pl u417-pl-nav" aria-hidden="true" />
        {navBtn("home", "home", "Home", { inPrimary: true })}
        {!meetingsOnly && navBtn("ask", "tinaAsk", "Ask Tina", { ask: true, status: askStatus, inPrimary: true })}

        <span className="tina-web-nav-gap" />

        {navBtn("meetings", "video", "Meetings", { badge: liveCount > 0 ? liveCount : undefined, inPrimary: true })}
        {!meetingsOnly && navBtn("knowledge", "bookOpen", "Knowledge", { inPrimary: true })}
        {!meetingsOnly && navBtn("tasks", "tasks", "Tasks", { inPrimary: true })}
        {!meetingsOnly && navBtn("routines", "skills", "Routines", { inPrimary: true })}
      </nav>

      <div className="tina-web-spacer" />

      <div className="tina-web-nav tina-web-nav-bottom">
        {canOpenTerminal && (
          <a
            href={terminalHref}
            className="u417-it tina-web-dev-link"
            title="Switch to TINA Terminal (Dev Workbench)"
            aria-label="Open TINA Terminal"
          >
            <WebIcon name="terminal" size={15} strokeWidth={1.7} />
            <span className="u417-lb tina-web-nav-label">TINA Terminal</span>
          </a>
        )}
        <button
          {...accountMenuTrigger}
          type="button"
          className={`u417-it tina-web-user-btn ${active === "settings" ? "active" : ""}`}
          aria-label="Workspace account"
          title={isCollapsed ? user.email || user.name : user.email || user.name}
        >
          <WebAvatar name={user.name} image={user.image} size={22} />
          <span className="u417-lb tina-web-user-name" aria-hidden={isCollapsed || undefined}>
            {user.firstName}
          </span>
          <WebIcon
            name="chevronUp"
            size={14}
            className="u417-lb tina-web-user-chevron"
          />
        </button>
      </div>
    </aside>
  );
}
