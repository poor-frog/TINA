"use client";
/** WebApp — TINA Production User UI Shell served at `/` and `/meetings/[meetingId]`.
 *  Reuses AppGates (AuthGate → InviteGate → SetupGate → OnboardingGate), live `/ws` meetings store,
 *  MeetingCanvasView (LiveTranscriptEngine + bilingual translation + audio), MeetingKnowledge,
 *  Ask Tina SSE streaming, workspace tasks, RoutinesBoard, and SettingsBody.
 *  Exposes a link to `/terminal` (the dev Dockview workbench) only when the explicit dev flag is set. */
import { useCallback, useEffect, useId, useMemo, useState, type ButtonHTMLAttributes } from "react";
import "./tina-web.css";
import "./home-ask-panel.css";
import "./lucian/lucianTokens.css";
import { LucianToastStack } from "./lucian/LucianToastStack";
import { AppGates } from "../app/AppGates";
import type { LandingProviders } from "../app/AuthGate";
import { meetingsOnly, workspacePilotMode } from "../app/mode";
import { meetingIdFromPath, meetingPath, TERMINAL_ROUTE_PREFIX, terminalMeetingPath } from "../app/meetingRoute";
import {
  createContainer,
  reg,
  ServicesProvider,
  CommandServiceId,
  createCommandService,
  ContextKeyServiceId,
  createContextKeyService,
  KeybindingServiceId,
  createKeybindingService,
} from "../platform";
import { LayoutServiceId, createLayoutService } from "../workbench/layout";
import { PaletteServiceId, createPaletteService } from "../workbench/palette";
import { useLiveMeetings, useLiveMeetingsConnection, useLiveMeetingsLoaded } from "../surfaces/liveMeetings";
import { meetingPhase } from "../surfaces/meetingModel";
import {
  ASK_CHAT_EVENT,
  MEETING_SEEK_EVENT,
  OPEN_ENTITY_EVENT,
  OPEN_MEETING_EVENT,
  OPEN_VIEW_EVENT,
  type AskChatDetail,
  type OpenMeetingDetail,
  type OpenViewDetail,
} from "../canvas/actions";
import { TinaCopilotProvider, usePublishTinaUiState } from "./TinaCopilotProvider";

function TinaShellUiStateSync({
  state,
}: {
  state: Parameters<typeof usePublishTinaUiState>[1];
}) {
  usePublishTinaUiState("shell", state);
  return null;
}
import { invalidateDocLinkCaches, resolveDocRef } from "../ui-kit/docLinks";
import { useWebIdentity } from "./useWebIdentity";
import { WebSidebar, type SidebarWorkspaceItem, type WebNavView } from "./Sidebar";
import { buildWorkspaceCatalog } from "./tasksViewHelpers";
import { listSharedMemberships, readActiveSet, readAttachedWorkspaces } from "../surfaces/workspaceApi";
import { WebTopBar, type CaptureModalMode } from "./TopBar";
import { TetPetalsLayer } from "./tet/TetDecorations";
import { WebGlobalSearch } from "./GlobalSearch";
import { ExtensionDownloadModal, triggerExtensionDownload } from "./ExtensionDownloadModal";
import { LucianAccountMenu, type AccountMenuRequest } from "./lucian/LucianAccountMenu";
import { HomeView } from "./HomeView";
import { MeetingsView } from "./MeetingsView";
import { MeetingDetailView } from "./MeetingDetailView";
import { AskTinaView, type AskActivityStatus, type AskTinaPrompt } from "./AskTinaView";
import { KnowledgeView, type KnowledgeDeepLink } from "./KnowledgeView";
import { TasksView } from "./TasksView";
import { RoutinesView } from "./RoutinesView";
import { SettingsView } from "./SettingsView";

const webContainer = createContainer([
  reg(ContextKeyServiceId, () => createContextKeyService()),
  reg(CommandServiceId, (c) => createCommandService(c)),
  reg(LayoutServiceId, () => createLayoutService("meetings")),
  reg(PaletteServiceId, () => createPaletteService()),
  reg(KeybindingServiceId, (c) => createKeybindingService(c)),
]);

const NAV_VIEWS: ReadonlyArray<Exclude<WebNavView, "meeting">> = [
  "home",
  "ask",
  "meetings",
  "knowledge",
  "tasks",
  "routines",
  "settings",
];

const AUTO_COLLAPSE_SIDEBAR_VIEWS: ReadonlySet<WebNavView> = new Set([
  "ask",
  "meetings",
  "meeting",
  "knowledge",
  "settings",
]);

const VIEW_TITLES: Record<WebNavView, string> = {
  home: "Home",
  ask: "Ask Tina",
  meetings: "Meetings",
  meeting: "Meeting",
  knowledge: "Knowledge",
  tasks: "Tasks",
  routines: "Routines",
  settings: "Settings",
};

function readInitialRoute(initialMeetingId?: string): { view: WebNavView; meetingId: string | null } {
  if (initialMeetingId) return { view: "meeting", meetingId: initialMeetingId };
  if (typeof window === "undefined") return { view: "home", meetingId: null };
  const fromPath = meetingIdFromPath(window.location.pathname);
  if (fromPath) return { view: "meeting", meetingId: fromPath };
  try {
    const sharedMeeting = localStorage.getItem("tina.openMeeting");
    if (sharedMeeting) {
      localStorage.removeItem("tina.openMeeting");
      return { view: "meeting", meetingId: sharedMeeting };
    }
  } catch {
    /* ignore storage errors */
  }
  const nav = new URLSearchParams(window.location.search).get("nav");
  if (nav && (NAV_VIEWS as readonly string[]).includes(nav)) {
    return { view: nav as Exclude<WebNavView, "meeting">, meetingId: null };
  }
  return { view: "home", meetingId: null };
}

export function WebShell({ initialMeetingId }: { initialMeetingId?: string }) {
  const {
    user,
    isAdmin,
    workspacePilot,
    canOpenTerminal,
    hideModelSettings,
    extensionStoreUrl,
    signOut,
  } = useWebIdentity();
  const meetOnly = meetingsOnly() || (workspacePilotMode() && !workspacePilot);
  const meetings = useLiveMeetings();
  const listLoaded = useLiveMeetingsLoaded();
  const wsConnected = useLiveMeetingsConnection();

  const initial = useMemo(() => readInitialRoute(initialMeetingId), [initialMeetingId]);
  const [view, setView] = useState<WebNavView>(initial.view);
  const [activeMeetingId, setActiveMeetingId] = useState<string | null>(initial.meetingId);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => AUTO_COLLAPSE_SIDEBAR_VIEWS.has(initial.view));
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [accountMenu, setAccountMenu] = useState<(AccountMenuRequest & { source: "sidebar" }) | null>(null);
  const accountMenuId = useId();
  const closeAccountMenu = useCallback(() => setAccountMenu(null), []);
  const [extensionModalOpen, setExtensionModalOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [captureMode, setCaptureMode] = useState<CaptureModalMode>("live");
  const [pendingPrompt, setPendingPrompt] = useState<AskTinaPrompt | null>(null);
  const [pendingKnowledge, setPendingKnowledge] = useState<KnowledgeDeepLink | null>(null);
  const [knowledgeWorkspaces, setKnowledgeWorkspaces] = useState<SidebarWorkspaceItem[]>([]);
  const [activeKnowledgeWs, setActiveKnowledgeWs] = useState<string>(() => {
    if (typeof window === "undefined") return "";
    return new URLSearchParams(window.location.search).get("ws") || "";
  });
  const [pendingMeetingSeek, setPendingMeetingSeek] = useState<OpenMeetingDetail | null>(null);
  const [autoStartBriefId, setAutoStartBriefId] = useState<string | null>(null);
  const [hasVisitedAsk, setHasVisitedAsk] = useState<boolean>(() => initial.view === "ask");
  const [askStatus, setAskStatus] = useState<AskActivityStatus>("idle");
  const [homeAskMode, setHomeAskMode] = useState<"floating" | "docked" | "minimized" | null>(null);
  const homeAskOpen = view === "home" && !meetOnly && (homeAskMode === "floating" || homeAskMode === "docked");
  const askVisible = view === "ask" || homeAskOpen;

  const shellUiState = useMemo(
    () => ({
      view,
      ...(view === "meeting" && activeMeetingId && /^[1-9]\d*$/.test(activeMeetingId)
        ? { active_meeting_id: Number(activeMeetingId) }
        : {}),
    }),
    [activeMeetingId, view],
  );

  useEffect(() => {
    if (view === "ask") setHasVisitedAsk(true);
    if (view !== "home") {
      setHomeAskMode((mode) => (mode === "floating" ? "minimized" : mode));
    }
  }, [view]);

  useEffect(() => {
    if (meetOnly) {
      setKnowledgeWorkspaces([]);
      return;
    }
    let cancelled = false;
    void Promise.all([
      readAttachedWorkspaces().catch(() => ({ active: null, slots: {} })),
      readActiveSet().catch(() => ({ subject: "", active: [] })),
      listSharedMemberships().catch(() => []),
    ]).then(([attached, activeRes, memberships]) => {
      if (cancelled) return;
      const activeList = Array.isArray(activeRes?.active) ? activeRes.active : [];
      const catalog = buildWorkspaceCatalog({
        attached,
        activeSet: activeList,
        memberships: Array.isArray(memberships) ? memberships : [],
      });
      setKnowledgeWorkspaces(
        catalog.map((entry) => {
          const isMounted =
            entry.kind === "personal"
              ? activeList.some((m) => m.primary) || activeList.length === 0
              : entry.kind === "shared"
                ? activeList.some((m) => m.role === "shared" && m.slug === entry.slug)
                : activeList.some((m) => m.slug === entry.slug && m.role !== "shared");
          return {
            key: entry.value || "__personal__",
            slug: entry.slug,
            label: entry.label,
            kind: entry.kind,
            mounted: isMounted,
            readOnly: !entry.writable,
          };
        }),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [meetOnly, view]);

  useEffect(() => {
    if (!homeAskOpen || homeAskMode !== "floating") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (captureOpen || searchOpen || extensionModalOpen || accountMenu) return;
      setHomeAskMode("minimized");
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [accountMenu, captureOpen, extensionModalOpen, homeAskMode, homeAskOpen, searchOpen]);

  const openCapture = useCallback((mode: CaptureModalMode = "live") => {
    setCaptureMode(mode);
    setCaptureOpen(true);
  }, []);

  const openCalendarSettings = useCallback(() => {
    setView("settings");
    setActiveMeetingId(null);
    setSidebarCollapsed(true);
    setAccountMenu(null);
    if (typeof window !== "undefined") {
      const target = "/?nav=settings&settingsWorkspace=personal&settingsSection=calendar";
      try { window.history.pushState({}, "", target); } catch { /* noop */ }
    }
  }, []);

  const openGitHubSettings = useCallback(() => {
    setView("settings");
    setActiveMeetingId(null);
    setSidebarCollapsed(true);
    setAccountMenu(null);
    if (typeof window !== "undefined") {
      const target = "/?nav=settings&settingsWorkspace=personal&settingsSection=github";
      try { window.history.pushState({}, "", target); } catch { /* noop */ }
    }
  }, []);

  const openModelSettings = useCallback(() => {
    setView("settings");
    setActiveMeetingId(null);
    setSidebarCollapsed(true);
    setAccountMenu(null);
    if (typeof window !== "undefined") {
      const target = "/?nav=settings&settingsWorkspace=personal&settingsSection=models";
      try { window.history.pushState({}, "", target); } catch { /* noop */ }
    }
  }, []);

  const openThemeSettings = useCallback(() => {
    setView("settings");
    setActiveMeetingId(null);
    setSidebarCollapsed(true);
    setAccountMenu(null);
    if (typeof window !== "undefined") {
      const target = "/?nav=settings&settingsWorkspace=personal&settingsSection=themes";
      try {
        window.history.pushState({}, "", target);
        window.dispatchEvent(new PopStateEvent("popstate"));
      } catch { /* noop */ }
    }
  }, []);

  const openKnowledgeDoc = useCallback((docPath: string, wsSlug?: string) => {
    if (meetOnly) return;
    setPendingKnowledge({ doc: docPath, ws: wsSlug, tab: "documents" });
    setActiveKnowledgeWs(wsSlug ?? "");
    setPendingMeetingSeek(null);
    setView("knowledge");
    setActiveMeetingId(null);
    setSidebarCollapsed(true);
    setAccountMenu(null);
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams({ nav: "knowledge", doc: docPath, tab: "documents" });
      if (wsSlug) sp.set("ws", wsSlug);
      try { window.history.pushState({}, "", `/?${sp.toString()}`); } catch { /* noop */ }
    }
  }, [meetOnly]);

  const openKnowledgeWorkspace = useCallback((wsSlug?: string) => {
    if (meetOnly) return;
    setPendingKnowledge({ ws: wsSlug, tab: "documents" });
    setActiveKnowledgeWs(wsSlug ?? "");
    setPendingMeetingSeek(null);
    setView("knowledge");
    setActiveMeetingId(null);
    setAccountMenu(null);
    if (typeof window !== "undefined") {
      const sp = new URLSearchParams({ nav: "knowledge", tab: "documents" });
      if (wsSlug) sp.set("ws", wsSlug);
      try { window.history.pushState({}, "", `/?${sp.toString()}`); } catch { /* noop */ }
    }
  }, [meetOnly]);

  const liveMeetings = useMemo(() => meetings.filter((m) => meetingPhase(m) === "live"), [meetings]);

  const navigate = useCallback((next: Exclude<WebNavView, "meeting">) => {
    setView(next);
    setActiveMeetingId(null);
    setPendingMeetingSeek(null);
    setSidebarCollapsed(AUTO_COLLAPSE_SIDEBAR_VIEWS.has(next));
    setAccountMenu(null);
    if (typeof window !== "undefined") {
      if (
        (next === "settings" || next === "ask") &&
        window.location.pathname === "/" &&
        new URLSearchParams(window.location.search).get("nav") === next
      ) {
        return;
      }
      const target = next === "home" ? "/" : `/?nav=${encodeURIComponent(next)}`;
      if (`${window.location.pathname}${window.location.search}` !== target) {
        try { window.history.pushState({}, "", target); } catch { /* noop */ }
      }
    }
  }, []);

  const openMeeting = useCallback((meetingId: string, opts?: { startBrief?: boolean; segmentId?: string }) => {
    setActiveMeetingId(meetingId);
    setAutoStartBriefId(opts?.startBrief ? meetingId : null);
    setPendingMeetingSeek(null);
    setView("meeting");
    setSidebarCollapsed(true);
    setAccountMenu(null);
    if (typeof window !== "undefined") {
      const base = meetingPath(meetingId);
      const target = opts?.segmentId ? `${base}?segment=${encodeURIComponent(opts.segmentId)}` : base;
      if (window.location.pathname + window.location.search !== target) {
        try { window.history.pushState({}, "", target); } catch { /* noop */ }
      }
    }
  }, []);

  const askTina = useCallback(
    (prompt?: string, mode: AskTinaPrompt["mode"] = "send") => {
      if (meetOnly) return;
      if (prompt) setPendingPrompt({ text: prompt, mode });
      navigate("ask");
    },
    [meetOnly, navigate],
  );

  useEffect(() => {
    const onPopState = () => {
      const route = readInitialRoute();
      setView(route.view);
      setActiveMeetingId(route.meetingId);
      setPendingMeetingSeek(null);
      setSidebarCollapsed(AUTO_COLLAPSE_SIDEBAR_VIEWS.has(route.view));
      setAccountMenu(null);
      if (typeof window !== "undefined" && route.view === "knowledge") {
        setActiveKnowledgeWs(new URLSearchParams(window.location.search).get("ws") || "");
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen((cur) => !cur);
      }
      if (e.key === "Escape") {
        setAccountMenu(null);
        setMobileNavOpen(false);
      }
    };
    const onAskChat = (e: Event) => {
      const detail = (e as CustomEvent<AskChatDetail>).detail;
      if (!detail?.prompt) return;
      if (meetOnly) {
        detail.onRejected?.("Workspace chat is unavailable.");
        return;
      }
      detail.onAccepted?.();
      setPendingPrompt({
        text: detail.prompt,
        mode: detail.composeOnly ? "draft" : "send",
        meetingId: detail.focus?.meeting_id,
        focus: detail.focus,
      });
      navigate("ask");
    };
    const onOpenEntity = (e: Event) => {
      if (meetOnly) {
        e.preventDefault();
        return;
      }
      const detail = (e as CustomEvent<{ path?: string; wikilink?: string; slug?: string; docPath?: string }>).detail;
      if (!detail?.path && !detail?.wikilink) return;
      invalidateDocLinkCaches();
      void resolveDocRef(
        { path: detail.path, wikilink: detail.wikilink },
        { path: detail.docPath, slug: detail.slug },
      )
        .then((resolved) => {
          if (resolved?.path) {
            openKnowledgeDoc(resolved.path, resolved.slug);
          } else if (detail.path) {
            openKnowledgeDoc(detail.path.replace(/^\/+/, ""), detail.slug);
          }
        })
        .catch(() => {
          if (detail.path) openKnowledgeDoc(detail.path.replace(/^\/+/, ""), detail.slug);
        });
    };

    window.addEventListener("popstate", onPopState);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(ASK_CHAT_EVENT, onAskChat);
    window.addEventListener(OPEN_ENTITY_EVENT, onOpenEntity);
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(ASK_CHAT_EVENT, onAskChat);
      window.removeEventListener(OPEN_ENTITY_EVENT, onOpenEntity);
    };
  }, [meetOnly, navigate, openKnowledgeDoc]);

  useEffect(() => {
    const onOpenMeetingEvent = (e: Event) => {
      const detail = (e as CustomEvent<OpenMeetingDetail>).detail;
      const mid = typeof detail?.meetingId === "string" ? detail.meetingId.trim() : "";
      if (!/^[1-9]\d*$/.test(mid)) return;
      if (view === "meeting" && activeMeetingId === mid) {
        window.dispatchEvent(new CustomEvent<OpenMeetingDetail>(MEETING_SEEK_EVENT, { detail: { ...detail, meetingId: mid } }));
        return;
      }
      const hasSeek = Boolean(detail.segmentId || typeof detail.seekMs === "number");
      // Omit `?segment=` when `pendingMeetingSeek` carries the target so MeetingDetailView does not double-scroll.
      openMeeting(mid);
      if (hasSeek) {
        setPendingMeetingSeek({ ...detail, meetingId: mid });
      }
    };
    const onOpenViewEvent = (e: Event) => {
      const target = (e as CustomEvent<OpenViewDetail>).detail?.view;
      if (!target) return;
      if (meetOnly && target !== "home" && target !== "meetings") {
        e.preventDefault();
        return;
      }
      if (target === "home") {
        setHomeAskMode((mode) => (mode === "floating" ? "minimized" : mode));
      }
      navigate(target);
    };
    window.addEventListener(OPEN_MEETING_EVENT, onOpenMeetingEvent);
    window.addEventListener(OPEN_VIEW_EVENT, onOpenViewEvent);
    return () => {
      window.removeEventListener(OPEN_MEETING_EVENT, onOpenMeetingEvent);
      window.removeEventListener(OPEN_VIEW_EVENT, onOpenViewEvent);
    };
  }, [activeMeetingId, meetOnly, navigate, openMeeting, view]);

  const accountMenuTrigger = (source: "sidebar"): ButtonHTMLAttributes<HTMLButtonElement> => ({
    "aria-haspopup": "menu",
    "aria-controls": accountMenuId,
    "aria-expanded": accountMenu?.source === source,
    onClick: (event) => {
      const anchor = event.currentTarget;
      const focusAt = event.detail === 0 ? "first" : undefined;
      setAccountMenu((current) => current?.anchor === anchor ? null : { anchor, focusAt, source });
    },
    onKeyDown: (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setAccountMenu({ anchor: event.currentTarget, focusAt: event.key === "ArrowDown" ? "first" : "last", source });
      } else if (accountMenu && (event.key === "Escape" || event.key === "Tab")) {
        if (event.key === "Escape") event.stopPropagation();
        closeAccountMenu();
      }
    },
  });

  const terminalHref = view === "meeting" && activeMeetingId
    ? terminalMeetingPath(activeMeetingId)
    : TERMINAL_ROUTE_PREFIX;

  return (
    <ServicesProvider container={webContainer}>
      <TinaCopilotProvider enabled={!meetOnly}>
      <TinaShellUiStateSync state={meetOnly ? null : shellUiState} />
      <div className="tina-web">
        <TetPetalsLayer />
        <div className="tina-web-shell">
          <WebSidebar
            active={view}
            user={user}
            collapsed={sidebarCollapsed}
            mobileOpen={mobileNavOpen}
            liveCount={liveMeetings.length}
            askStatus={askStatus}
            searchOpen={searchOpen}
            meetingsOnly={meetOnly}
            canOpenTerminal={canOpenTerminal}
            terminalHref={terminalHref}
            knowledgeWorkspaces={knowledgeWorkspaces}
            activeKnowledgeWs={view === "knowledge" ? activeKnowledgeWs : null}
            onToggleCollapse={() => setSidebarCollapsed((v) => !v)}
            onOpenSearch={() => setSearchOpen(true)}
            onNavigate={navigate}
            onOpenKnowledgeWorkspace={openKnowledgeWorkspace}
            onOpenThemeSettings={openThemeSettings}
            accountMenuTrigger={accountMenuTrigger("sidebar")}
            onCloseMobile={() => setMobileNavOpen(false)}
          />

          <main className="tina-web-main" data-home-ask={homeAskOpen ? homeAskMode : undefined}>
            <WebTopBar
              title={view === "ask" ? "" : VIEW_TITLES[view]}
              liveMeeting={liveMeetings[0]}
              liveMeetings={liveMeetings}
              wsConnected={wsConnected}
              meetingsOnly={meetOnly}
              hideBar={view === "meeting"}
              onOpenMobileNav={() => setMobileNavOpen((v) => !v)}
              onOpenSearch={() => setSearchOpen(true)}
              onOpenMeeting={openMeeting}
              onOpenCalendarSettings={openCalendarSettings}
              captureOpen={captureOpen}
              captureMode={captureMode}
              onOpenCapture={openCapture}
              onCloseCapture={() => setCaptureOpen(false)}
            />

            {view === "home" && (
              <HomeView
                firstName={user.firstName}
                userName={user.name}
                meetings={meetings}
                listLoaded={listLoaded}
                meetingsOnly={meetOnly}
                onOpenMeeting={openMeeting}
                onAskTina={(prompt) => {
                  if (prompt) setPendingPrompt({ text: prompt, mode: "send", startNew: true });
                  navigate("ask");
                }}
                hideComposer={homeAskOpen}
                resumeChat={homeAskMode === "minimized"}
                onSubmitPrompt={(prompt, mentions) => {
                  if (prompt) setPendingPrompt({ text: prompt, mode: "send", startNew: true, mentions });
                  setHasVisitedAsk(true);
                  setHomeAskMode("floating");
                }}
                onNavigate={navigate}
                onOpenCapture={() => openCapture("live")}
                onOpenSchedule={() => openCapture("schedule")}
              />
            )}

            {view === "meetings" && (
              <MeetingsView
                meetings={meetings}
                listLoaded={listLoaded}
                userName={user.name}
                wsConnected={wsConnected}
                meetingsOnly={meetOnly}
                onOpenMeeting={openMeeting}
                onAskMeeting={(meeting) => {
                  setPendingPrompt({ text: "", mode: "draft", meetingId: meeting.id });
                  navigate("ask");
                }}
                onOpenCapture={openCapture}
              />
            )}

            {view === "meeting" && activeMeetingId && (
              <MeetingDetailView
                key={activeMeetingId}
                meetingId={activeMeetingId}
                meetings={meetings}
                listLoaded={listLoaded}
                wsConnected={wsConnected}
                meetingsOnly={meetOnly}
                canOpenTerminal={canOpenTerminal}
                user={user}
                autoStartBrief={autoStartBriefId === activeMeetingId}
                onConsumeAutoStartBrief={() => setAutoStartBriefId(null)}
                pendingSeek={pendingMeetingSeek?.meetingId === activeMeetingId ? pendingMeetingSeek : null}
                onConsumePendingSeek={() => setPendingMeetingSeek(null)}
                onOpenKnowledgeDoc={openKnowledgeDoc}
                onBack={() => navigate("meetings")}
                onOpenMeeting={openMeeting}
                onOpenMobileNav={() => setMobileNavOpen((v) => !v)}
                onOpenCapture={openCapture}
              />
            )}

            {hasVisitedAsk && !meetOnly && (
              <div
                className="tina-web-keepalive"
                style={askVisible ? undefined : { display: "none" }}
                aria-hidden={!askVisible || undefined}
                role={homeAskOpen ? "region" : undefined}
                aria-label={homeAskOpen ? "Ask Tina conversation" : undefined}
              >
                <AskTinaView
                  meetings={meetings}
                  initialPrompt={pendingPrompt}
                  onConsumeInitialPrompt={() => setPendingPrompt(null)}
                  isActive={askVisible}
                  onActivityChange={setAskStatus}
                  hideModelSettings={hideModelSettings}
                  onOpenModelSettings={openModelSettings}
                  onOpenKnowledgeDoc={openKnowledgeDoc}
                  homePanel={homeAskOpen ? {
                    docked: homeAskMode === "docked",
                    onToggleDock: () => setHomeAskMode((mode) => mode === "docked" ? "floating" : "docked"),
                    onMinimize: () => setHomeAskMode("minimized"),
                  } : undefined}
                />
              </div>
            )}

            {view === "knowledge" && !meetOnly && (
              <KnowledgeView
                onAskTina={askTina}
                meetings={meetings}
                onOpenGitHubSettings={openGitHubSettings}
                onOpenMeeting={openMeeting}
                initialTarget={pendingKnowledge}
                onConsumeInitialTarget={() => setPendingKnowledge(null)}
                onActiveWorkspaceChange={setActiveKnowledgeWs}
              />
            )}

            {view === "tasks" && !meetOnly && (
              <TasksView
                onAskTina={askTina}
                meetings={meetings}
                currentUserName={user?.name}
                currentUserEmail={user?.email}
                onOpenMeeting={openMeeting}
              />
            )}

            {view === "routines" && !meetOnly && <RoutinesView />}

            {view === "settings" && (
              <SettingsView
                user={user}
                isAdmin={isAdmin}
                canOpenTerminal={canOpenTerminal}
                hideModelSettings={hideModelSettings}
                terminalHref={terminalHref}
                onSignOut={signOut}
              />
            )}
          </main>
        </div>

        {mobileNavOpen && (
          <div
            style={{ position: "fixed", inset: 0, zIndex: 90, background: "rgba(0, 0, 0, 0.52)" }}
            onClick={() => setMobileNavOpen(false)}
            aria-hidden="true"
          />
        )}

        <LucianAccountMenu
          id={accountMenuId}
          request={accountMenu}
          user={user}
          extensionStoreUrl={extensionStoreUrl}
          terminalHref={canOpenTerminal ? terminalHref : undefined}
          onSettings={() => { setMobileNavOpen(false); navigate("settings"); }}
          onDownloadExtension={() => {
            setMobileNavOpen(false);
            triggerExtensionDownload();
            setExtensionModalOpen(true);
          }}
          onSignOut={signOut}
          onClose={closeAccountMenu}
        />

        <WebGlobalSearch
          open={searchOpen}
          meetings={meetings}
          meetingsOnly={meetOnly}
          canOpenTerminal={canOpenTerminal}
          terminalHref={terminalHref}
          onClose={() => setSearchOpen(false)}
          onOpenMeeting={openMeeting}
          onOpenKnowledgeDoc={openKnowledgeDoc}
          onNavigate={navigate}
          onOpenCapture={() => openCapture("live")}
        />

        <ExtensionDownloadModal
          open={extensionModalOpen}
          onClose={() => setExtensionModalOpen(false)}
        />

        <LucianToastStack />
      </div>
      </TinaCopilotProvider>
    </ServicesProvider>
  );
}

export function WebApp({
  initialMeetingId,
  initialLandingProviders,
}: {
  initialMeetingId?: string;
  initialLandingProviders?: LandingProviders;
}) {
  return (
    <AppGates calendarWelcome={!initialMeetingId} initialLandingProviders={initialLandingProviders}>
      <WebShell initialMeetingId={initialMeetingId} />
    </AppGates>
  );
}
