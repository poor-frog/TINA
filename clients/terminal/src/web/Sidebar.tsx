"use client";
import type { ButtonHTMLAttributes } from "react";
import { WebAvatar } from "./Avatar";
import { WebIcon, type WebIconName } from "./Icons";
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
  meetingsOnly,
  canOpenTerminal,
  terminalHref,
  onToggleCollapse,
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
  meetingsOnly: boolean;
  canOpenTerminal: boolean;
  terminalHref: string;
  onToggleCollapse: () => void;
  onNavigate: (view: Exclude<WebNavView, "meeting">) => void;
  accountMenuTrigger: ButtonHTMLAttributes<HTMLButtonElement>;
  onCloseMobile: () => void;
}) {
  const isCollapsed = collapsed && !mobileOpen;

  const navBtn = (
    id: Exclude<WebNavView, "meeting">,
    icon: WebIconName,
    label: string,
    opts?: { ask?: boolean; badge?: number; status?: AskActivityStatus },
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
        className={`tina-web-nav-item ${isActive ? "active" : ""} ${opts?.ask ? "ask" : ""} ${showStatus ? "has-status" : ""}`}
        aria-label={label}
        aria-current={isActive ? "page" : undefined}
        title={showStatus ? `${label} — ${statusLabel}` : isCollapsed ? label : undefined}
        onClick={() => {
          onNavigate(id);
          onCloseMobile();
        }}
      >
        <WebIcon name={icon} size={16} />
        <span className="tina-web-nav-label">{label}</span>
        {showStatus ? (
          <span
            className={`tina-web-nav-status ${opts.status}`}
            role="status"
            aria-label={statusLabel}
            title={statusLabel}
          />
        ) : null}
        {opts?.badge ? <span className="tina-web-nav-badge">{opts.badge}</span> : null}
      </button>
    );
  };

  return (
    <aside className={`tina-web-sidebar ${isCollapsed ? "collapsed" : ""} ${mobileOpen ? "mobile-open" : ""}`}>
      <div className="tina-web-sidebar-head">
        <button
          {...(isCollapsed ? { onClick: onToggleCollapse } : accountMenuTrigger)}
          type="button"
          className="tina-web-user-btn"
          aria-label={isCollapsed ? "Expand sidebar" : "Workspace account"}
          title={isCollapsed ? "Expand sidebar" : user.email || user.name}
        >
          <WebAvatar name={user.name} image={user.image} size={20} />
          {!isCollapsed && (
            <>
              <span className="tina-web-user-name">{user.firstName}</span>
              <WebIcon name="chevronDown" size={14} className="tina-web-user-chevron" />
            </>
          )}
        </button>

        <button
          type="button"
          className="tina-web-collapse-btn"
          aria-label={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!isCollapsed}
          title={isCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={onToggleCollapse}
        >
          <WebIcon name="sidebar" size={16} strokeWidth={1.5} />
        </button>
      </div>

      <nav className="tina-web-nav" aria-label="Primary navigation">
        {navBtn("home", "home", "Home")}
        {!meetingsOnly && navBtn("ask", "tinaAsk", "Ask Tina", { ask: true, status: askStatus })}

        <span className="tina-web-nav-gap" />

        {navBtn("meetings", "video", "Meetings", { badge: liveCount > 0 ? liveCount : undefined })}
        {!meetingsOnly && navBtn("knowledge", "bookOpen", "Knowledge")}
        {!meetingsOnly && navBtn("tasks", "tasks", "Tasks")}
        {!meetingsOnly && navBtn("routines", "skills", "Routines")}
      </nav>

      <div className="tina-web-spacer" />

      <div className="tina-web-nav tina-web-nav-bottom">
        {canOpenTerminal && (
          <a
            href={terminalHref}
            className="tina-web-dev-link"
            title="Switch to TINA Terminal (Dev Workbench)"
            aria-label="Open TINA Terminal"
          >
            <WebIcon name="terminal" size={15} />
            <span className="tina-web-nav-label">TINA Terminal</span>
          </a>
        )}
        {navBtn("settings", "settings", "Settings")}
      </div>
    </aside>
  );
}
