"use client";
// Lucian UX/UI Prompt #417 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#417
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight, Search } from "lucide-react";
import "./lucian/lucian-417.css";
import { WebAvatar } from "./Avatar";
import { WebIcon, type WebIconName } from "./Icons";
import { formatWorkspaceDisplay, resolveWorkspaceIcon } from "./workspaceIcons";
import { TinaPetAvatar } from "../ui-kit/TinaPetAvatar";
import { useUiTheme } from "../app/theme";
import { SidebarThemeSwitcher } from "./SidebarThemeSwitcher";
import { TetBrandLogo } from "./tet/TetIcons";
import type { AskActivityStatus } from "./AskTinaView";
import type { WebUser } from "./useWebIdentity";

export type WebNavView = "home" | "ask" | "meetings" | "meeting" | "knowledge" | "tasks" | "routines" | "settings";

export interface SidebarWorkspaceItem {
  key: string;
  slug?: string;
  label: string;
  kind: "personal" | "private" | "shared";
  mounted: boolean;
  readOnly: boolean;
}

const KNOWLEDGE_EXPANDED_KEY = "tina.sidebar.knowledgeExpanded";
const MAX_INLINE_WORKSPACES = 6;

function workspaceActiveMatch(active: WebNavView, activeKnowledgeWs: string | null | undefined, ws: SidebarWorkspaceItem): boolean {
  if (active !== "knowledge") return false;
  return (activeKnowledgeWs ?? "") === (ws.slug ?? "");
}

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
  knowledgeWorkspaces = [],
  activeKnowledgeWs = null,
  onToggleCollapse,
  onOpenSearch,
  onNavigate,
  onOpenKnowledgeWorkspace,
  onOpenThemeSettings,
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
  knowledgeWorkspaces?: ReadonlyArray<SidebarWorkspaceItem>;
  activeKnowledgeWs?: string | null;
  onToggleCollapse: () => void;
  onOpenSearch?: () => void;
  onNavigate: (view: Exclude<WebNavView, "meeting">) => void;
  onOpenKnowledgeWorkspace?: (slug?: string) => void;
  onOpenThemeSettings?: () => void;
  accountMenuTrigger: ButtonHTMLAttributes<HTMLButtonElement>;
  onCloseMobile: () => void;
}) {
  const isCollapsed = collapsed && !mobileOpen;
  const [uiTheme] = useUiTheme();
  const [isMac, setIsMac] = useState(true);
  const [knowledgeExpanded, setKnowledgeExpanded] = useState(false);
  const [railMenuOpen, setRailMenuOpen] = useState(false);
  const [railMenuPos, setRailMenuPos] = useState<{ top: number; left: number } | null>(null);
  const knowledgeRowRef = useRef<HTMLDivElement | null>(null);
  const railPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof navigator !== "undefined") {
      setIsMac(/Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent));
    }
    try {
      setKnowledgeExpanded(window.localStorage.getItem(KNOWLEDGE_EXPANDED_KEY) === "1");
    } catch {
      /* ignore storage errors */
    }
  }, []);

  const openRailPopover = useCallback(() => {
    if (!isCollapsed || knowledgeWorkspaces.length === 0 || !onOpenKnowledgeWorkspace) return;
    const anchor = knowledgeRowRef.current;
    if (anchor) {
      const rect = anchor.getBoundingClientRect();
      const estHeight = Math.min(340, 46 + knowledgeWorkspaces.length * 36);
      const top = Math.max(12, Math.min(rect.top, window.innerHeight - estHeight - 12));
      setRailMenuPos({ top, left: rect.right + 10 });
    }
    setRailMenuOpen(true);
  }, [isCollapsed, knowledgeWorkspaces.length, onOpenKnowledgeWorkspace]);

  useEffect(() => {
    if (!isCollapsed) setRailMenuOpen(false);
  }, [isCollapsed]);

  useEffect(() => {
    if (!railMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (railPopoverRef.current?.contains(target) || knowledgeRowRef.current?.contains(target))) return;
      setRailMenuOpen(false);
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setRailMenuOpen(false);
        knowledgeRowRef.current?.querySelector<HTMLButtonElement>('[data-nav-id="knowledge"]')?.focus();
      }
    };
    const onScrollOrResize = () => setRailMenuOpen(false);
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScrollOrResize);
    };
  }, [railMenuOpen]);

  const toggleKnowledgeExpanded = useCallback(() => {
    setKnowledgeExpanded((cur) => {
      const next = !cur;
      try {
        window.localStorage.setItem(KNOWLEDGE_EXPANDED_KEY, next ? "1" : "0");
      } catch {
        /* ignore storage errors */
      }
      return next;
    });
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

      let top = 0;
      if (activeBtn.offsetParent === nav) {
        top = activeBtn.offsetTop;
      } else {
        const navRect = nav.getBoundingClientRect();
        const btnRect = activeBtn.getBoundingClientRect();
        top = navRect.height > 0 ? btnRect.top - navRect.top : activeBtn.offsetTop;
      }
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
  }, [syncPrimaryHighlight, meetingsOnly, mobileOpen, knowledgeExpanded, isCollapsed, knowledgeWorkspaces.length]);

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
    if (e.key === "ArrowRight" && isCollapsed && e.currentTarget.dataset.navId === "knowledge") {
      if (knowledgeWorkspaces.length > 0 && onOpenKnowledgeWorkspace) {
        e.preventDefault();
        openRailPopover();
        window.requestAnimationFrame(() => {
          railPopoverRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
        });
      }
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const nav = primaryNavRef.current;
    if (!nav) return;
    const items = Array.from(nav.querySelectorAll<HTMLButtonElement>(".tina-web-nav-item, .tina-web-nav-subitem"));
    const idx = items.indexOf(e.currentTarget);
    if (idx < 0) return;
    const nextIdx = e.key === "ArrowDown" ? idx + 1 : idx - 1;
    const target = items[nextIdx];
    if (!target) return;
    e.preventDefault();
    target.focus();
  };

  const hasKnowledgeWs = !meetingsOnly && knowledgeWorkspaces.length > 0 && Boolean(onOpenKnowledgeWorkspace);
  const inlineWorkspaces = knowledgeWorkspaces.slice(0, MAX_INLINE_WORKSPACES);
  const hasMoreWorkspaces = knowledgeWorkspaces.length > MAX_INLINE_WORKSPACES;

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
          {uiTheme === "tet-2027" ? (
            <TetBrandLogo size={22} className="tina-web-brand-logo" />
          ) : (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src="/tina-logo.svg"
              alt=""
              width={22}
              height={22}
              className="tina-web-brand-logo"
              draggable={false}
            />
          )}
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
        {!meetingsOnly && (
          <div className="tina-web-nav-group">
            <div
              ref={knowledgeRowRef}
              className={`tina-web-nav-row ${hasKnowledgeWs ? "has-toggle" : ""}`}
              data-expanded={knowledgeExpanded && !isCollapsed ? "true" : undefined}
            >
              {navBtn("knowledge", "bookOpen", "Knowledge", { inPrimary: true })}
              {hasKnowledgeWs && !isCollapsed && (
                <button
                  type="button"
                  className="u417-lb tina-web-nav-chevron"
                  aria-label={knowledgeExpanded ? "Collapse Knowledge workspaces" : "Expand Knowledge workspaces"}
                  aria-expanded={knowledgeExpanded}
                  aria-controls="tina-sidebar-knowledge-ws"
                  title={knowledgeExpanded ? "Collapse workspaces" : "Expand workspaces"}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleKnowledgeExpanded();
                  }}
                >
                  <ChevronRight size={14} strokeWidth={1.9} aria-hidden="true" />
                </button>
              )}
            </div>

            {hasKnowledgeWs && !isCollapsed && knowledgeExpanded && (
              <div
                id="tina-sidebar-knowledge-ws"
                className="tina-web-nav-sublist"
                data-testid="sidebar-knowledge-sublist"
                role="group"
                aria-label="Knowledge workspaces"
              >
                {inlineWorkspaces.map((ws) => {
                  const displayName = formatWorkspaceDisplay(ws.label);
                  const WsIcon = resolveWorkspaceIcon(displayName);
                  const isWsActive = workspaceActiveMatch(active, activeKnowledgeWs, ws);
                  return (
                    <button
                      key={ws.key}
                      type="button"
                      className={`tina-web-nav-subitem ${isWsActive ? "active" : ""}`}
                      aria-current={isWsActive ? "true" : undefined}
                      title={ws.readOnly ? `${displayName} (Read only)` : displayName}
                      onKeyDown={handlePrimaryKeyDown}
                      onClick={() => {
                        onOpenKnowledgeWorkspace?.(ws.slug);
                        onCloseMobile();
                      }}
                    >
                      <WsIcon size={13.5} strokeWidth={1.65} className="tina-web-nav-subicon" aria-hidden="true" />
                      <span className="tina-web-nav-sublabel">{displayName}</span>
                    </button>
                  );
                })}
                {hasMoreWorkspaces && (
                  <button
                    type="button"
                    className="tina-web-nav-subitem tina-web-nav-submore"
                    onKeyDown={handlePrimaryKeyDown}
                    onClick={() => {
                      onNavigate("knowledge");
                      onCloseMobile();
                    }}
                  >
                    <span className="tina-web-nav-sublabel">View all ({knowledgeWorkspaces.length})</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        {!meetingsOnly && navBtn("tasks", "tasks", "Tasks", { inPrimary: true })}
        {!meetingsOnly && navBtn("routines", "skills", "Routines", { inPrimary: true })}
      </nav>

      {isCollapsed && railMenuOpen && railMenuPos && hasKnowledgeWs && typeof document !== "undefined" && createPortal(
        <div
          ref={railPopoverRef}
          className="tina-web-rail-popover"
          data-testid="sidebar-knowledge-popover"
          role="menu"
          aria-label="Knowledge workspaces"
          style={{ top: `${railMenuPos.top}px`, left: `${railMenuPos.left}px` }}
          onKeyDown={(e) => {
            const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
            const cur = items.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              items[(cur + 1) % items.length]?.focus();
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              items[(cur - 1 + items.length) % items.length]?.focus();
            } else if (e.key === "ArrowLeft" || e.key === "Escape") {
              e.preventDefault();
              setRailMenuOpen(false);
              knowledgeRowRef.current?.querySelector<HTMLButtonElement>('[data-nav-id="knowledge"]')?.focus();
            }
          }}
        >
          <div className="tina-web-rail-popover-head">
            <span>Knowledge</span>
            <span className="tina-web-rail-popover-count">{knowledgeWorkspaces.length}</span>
          </div>
          <div className="tina-web-rail-popover-list">
            {knowledgeWorkspaces.map((ws) => {
              const displayName = formatWorkspaceDisplay(ws.label);
              const WsIcon = resolveWorkspaceIcon(displayName);
              const isWsActive = workspaceActiveMatch(active, activeKnowledgeWs, ws);
              return (
                <button
                  key={ws.key}
                  type="button"
                  role="menuitem"
                  className={`tina-web-rail-popover-item ${isWsActive ? "active" : ""}`}
                  onClick={() => {
                    setRailMenuOpen(false);
                    onOpenKnowledgeWorkspace?.(ws.slug);
                    onCloseMobile();
                  }}
                >
                  <WsIcon size={14} strokeWidth={1.65} className="tina-web-rail-popover-icon" aria-hidden="true" />
                  <span className="tina-web-rail-popover-label">{displayName}</span>
                  {ws.readOnly ? (
                    <span className="tina-web-rail-popover-tag">Read only</span>
                  ) : isWsActive ? (
                    <Check size={13} strokeWidth={2.2} className="tina-web-rail-popover-check" aria-hidden="true" />
                  ) : null}
                </button>
              );
            })}
          </div>
        </div>,
        document.querySelector(".tina-web") ?? document.body,
      )}

      <div className="tina-web-spacer" />

      <div className="tina-web-nav tina-web-nav-bottom">
        <SidebarThemeSwitcher
          collapsed={isCollapsed}
          onOpenThemeSettings={onOpenThemeSettings}
          onAfterSelect={onCloseMobile}
        />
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
