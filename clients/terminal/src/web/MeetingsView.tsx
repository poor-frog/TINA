"use client";
/** MeetingsView — Upgraded Meetings Notebook with date grouping, multi-dimensional filter popover,
 *  row rename (POST /api/meetings/{id}/annotate), and `•••` action menu (Ask TINA, Rename, Share,
 *  Copy link, Bot actions, Delete). */
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Briefcase,
  CalendarDays,
  Code2,
  Compass,
  FolderKanban,
  Link2,
  List,
  LockKeyhole,
  Megaphone,
  Mic,
  Palette,
  Plus,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Users,
  type LucideIcon,
} from "lucide-react";
import { ScrollFade, useScrollFade } from "../ui-kit/ScrollFade";
import { MeetingPlatformIcon } from "./MeetingPlatformIcon";
import { MeetingsCalendarView } from "./MeetingsCalendarView";
import { WebIcon } from "./Icons";
import { LucianRadioCards } from "./lucian/LucianRadioCards";
import { LucianSlidingTabs } from "./lucian/LucianSlidingTabs";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
import type { CaptureModalMode } from "./TopBar";
import {
  countActiveFilters,
  EMPTY_MEETING_FILTERS,
  extractFilterFacets,
  formatShortDuration,
  groupMeetingsByDate,
  matchesMeetingFilters,
  meetingDurationMins,
  type DateRangePreset,
  type DurationPreset,
  type MeetingFilterState,
} from "./meetingsFilter";
import { meetingPhase, type MeetingMock } from "../surfaces/meetingModel";
import { useOwnBriefIndex } from "./useOwnBriefIndex";
import { actionsFor, presentMeetingActionFailure } from "../surfaces/meeting";
import { canSetMeetingWorkspace, MeetingWorkspaceDialog } from "./MeetingWorkspaceDialog";
import { refreshMeetings } from "../surfaces/liveMeetings";
import { presentError, readApiFailure } from "../surfaces/apiClient";
import {
  listSharedMemberships,
  mintInvite,
  mintTranscriptShare,
  readAttachedWorkspaces,
  type Membership,
} from "../surfaces/workspaceApi";

type ChannelFilter = "all" | "my" | "shared" | `ws:${string}`;
type PhaseFilter = "all" | "live" | "prep" | "post";
type FilterTabId = "date" | "platform" | "participants" | "duration" | "recording";

const PAGE_SIZE = 24;

const DATE_PRESETS: Array<{ id: DateRangePreset; label: string }> = [
  { id: "any", label: "Any time" },
  { id: "today", label: "Today" },
  { id: "7d", label: "Last 7 days" },
  { id: "14d", label: "Last 14 days" },
  { id: "30d", label: "Last 30 days" },
];

const DURATION_PRESETS: Array<{ id: DurationPreset; label: string }> = [
  { id: "any", label: "Any duration" },
  { id: "under15", label: "< 15 mins" },
  { id: "15to30", label: "15 – 30 mins" },
  { id: "30to60", label: "30 – 60 mins" },
  { id: "over60", label: "60+ mins" },
];

const WORKSPACE_HASH_SUFFIX = /-[0-9a-f]{6,8}$/i;
const WORKSPACE_ACRONYMS = new Map<string, string>([
  ["tina", "TINA"],
  ["ai", "AI"],
  ["api", "API"],
  ["ml", "ML"],
  ["ui", "UI"],
  ["ux", "UX"],
  ["qa", "QA"],
  ["hr", "HR"],
  ["pr", "PR"],
  ["pm", "PM"],
  ["okrs", "OKRs"],
  ["okr", "OKR"],
  ["sdk", "SDK"],
  ["ev", "EV"],
  ["gsm", "GSM"],
]);

function formatWorkspaceDisplay(label: string): string {
  const trimmed = label.trim();
  const stripped = trimmed.replace(WORKSPACE_HASH_SUFFIX, "");
  const base = stripped.length >= 3 ? stripped : trimmed;
  const spaced = base.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  if (!spaced) return trimmed;
  return spaced
    .split(" ")
    .map((word) => {
      const lower = word.toLowerCase();
      const acronym = WORKSPACE_ACRONYMS.get(lower);
      if (acronym) return acronym;
      if (/[A-Z]/.test(word) && word !== word.toUpperCase()) return word;
      return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
    })
    .join(" ");
}

function resolveWorkspaceIcon(label: string): LucideIcon {
  const normalized = ` ${formatWorkspaceDisplay(label).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
  if (/\b(dev|developer|developers|eng|engineer|engineering|tech|code|coding|infra|backend|frontend|fullstack|platform|cloud|data|ai|ml|api|sdk|core|system|systems)\b/.test(normalized)) {
    return Code2;
  }
  if (/\b(design|designer|ui|ux|creative|brand|art|studio)\b/.test(normalized)) {
    return Palette;
  }
  if (/\b(product|roadmap|strategy|plan|planning|growth|pm)\b/.test(normalized)) {
    return Compass;
  }
  if (/\b(sales|biz|business|revenue|deal|deals|finance|legal|exec|admin|client|clients|customer|customers)\b/.test(normalized)) {
    return Briefcase;
  }
  if (/\b(marketing|mkt|content|social|pr|comms|media|launch)\b/.test(normalized)) {
    return Megaphone;
  }
  if (/\b(sec|security|trust|compliance|qa|audit|risk|privacy)\b/.test(normalized)) {
    return ShieldCheck;
  }
  if (/\b(team|hr|people|ops|guild|community|meeting|meetings)\b/.test(normalized)) {
    return Users;
  }
  return FolderKanban;
}

function workspaceTone(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i += 1) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return h % 4;
}

function participantInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
  return (parts[0] ?? "?").slice(0, 2).toUpperCase();
}

function statusClass(m: MeetingMock): string {
  const phase = meetingPhase(m);
  if (phase === "live") return "live";
  if (phase === "prep") return "scheduled";
  if (m.live_status === "failed") return "failed";
  return "completed";
}

function statusLabel(m: MeetingMock): string {
  const raw = m.live_status ?? m.status;
  if (raw === "active") return "Live";
  if (raw === "awaiting_admission") return "Waiting approval";
  if (raw === "needs_help") return "Needs help";
  if (raw === "joining" || raw === "requested") return "Joining";
  if (raw === "stopping") return "Stopping";
  if (raw === "scheduled") return "Scheduled";
  if (raw === "idle") return "Draft";
  if (raw === "failed") return "Failed";
  if (raw === "stopped") return "Stopped";
  return "Completed";
}

function canDeleteRow(m: MeetingMock): boolean {
  if (m.shared) return false;
  if (meetingPhase(m) === "prep") return true;
  return (
    m.status === "past" &&
    !!m.native_id &&
    ["completed", "failed", "stopped"].includes(m.live_status ?? "")
  );
}

export function MeetingsView({
  meetings,
  listLoaded = true,
  wsConnected,
  meetingsOnly = false,
  onOpenMeeting,
  onAskMeeting,
  onOpenCapture,
}: {
  meetings: MeetingMock[];
  listLoaded?: boolean;
  userName: string;
  wsConnected: boolean;
  meetingsOnly?: boolean;
  onOpenMeeting: (meetingId: string) => void;
  onAskMeeting?: (meeting: MeetingMock) => void;
  onOpenCapture: (mode?: CaptureModalMode) => void;
}) {
  const [channel, setChannel] = useState<ChannelFilter>("all");
  const [phaseFilter, setPhaseFilter] = useState<PhaseFilter>("all");
  const [viewMode, setViewMode] = useState<"list" | "calendar">(() => {
    if (typeof window === "undefined") return "list";
    try {
      return window.localStorage.getItem("tina-meetings-view-mode") === "calendar" ? "calendar" : "list";
    } catch {
      return "list";
    }
  });
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<MeetingFilterState>(EMPTY_MEETING_FILTERS);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [filterTab, setFilterTab] = useState<FilterTabId>("date");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);

  const [workspaces, setWorkspaces] = useState<{ id: string; label: string }[]>([]);
  const [sharedMemberships, setSharedMemberships] = useState<Membership[]>([]);
  const [actionErrors, setActionErrors] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<
    | { type: "rename"; meeting: MeetingMock; title: string }
    | { type: "delete"; meeting: MeetingMock }
    | { type: "share"; meeting: MeetingMock }
    | { type: "workspace"; meeting: MeetingMock }
    | null
  >(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const filterPopRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const listScrollRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    try {
      window.localStorage.setItem("tina-meetings-view-mode", viewMode);
    } catch {
      /* ignore storage errors */
    }
  }, [viewMode]);

  const listFade = useScrollFade(listScrollRef, `${channel}:${phaseFilter}:${query}:${viewMode}`);

  useEffect(() => {
    let active = true;
    void Promise.all([
      listSharedMemberships().catch(() => [] as Membership[]),
      readAttachedWorkspaces().catch(() => null),
    ]).then(([memberships, attached]) => {
      if (!active) return;
      setSharedMemberships(memberships);
      const map = new Map<string, string>();
      for (const m of memberships) map.set(m.workspace_id, m.workspace_id);
      if (attached?.slots) {
        for (const [slug, slot] of Object.entries(attached.slots)) {
          if (!slot.archived) map.set(slug, slot.name || slug);
        }
      }
      setWorkspaces(Array.from(map.entries()).map(([id, label]) => ({ id, label })));
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (filterPopRef.current && !filterPopRef.current.contains(target)) setFiltersOpen(false);
      if (openMenuId && !target?.closest("[data-meeting-menu]")) setOpenMenuId(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFiltersOpen(false);
        setOpenMenuId(null);
        setDialog(null);
        return;
      }
      if (
        e.key === "/" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !dialog &&
        !filtersOpen
      ) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName?.toLowerCase();
        if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
          return;
        }
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onOutside);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onOutside);
      window.removeEventListener("keydown", onKey);
    };
  }, [openMenuId, dialog, filtersOpen]);

  const showNotice = (msg: string) => {
    setNotice(msg);
    window.setTimeout(() => {
      setNotice((cur) => (cur === msg ? null : cur));
    }, 3500);
  };

  const facets = useMemo(() => extractFilterFacets(meetings), [meetings]);
  const activeFilterCount = useMemo(() => countActiveFilters(filters), [filters]);
  const hasUpcoming = useMemo(() => meetings.some((m) => meetingPhase(m) === "prep"), [meetings]);
  const briefIndex = useOwnBriefIndex(!meetingsOnly && hasUpcoming);

  const workspaceById = useMemo(() => {
    const map = new Map<string, { id: string; label: string; displayName: string; Icon: LucideIcon; tone: number; role?: string }>();
    const roleById = new Map(sharedMemberships.map((m) => [m.workspace_id, m.role]));
    for (const ws of workspaces) {
      map.set(ws.id, {
        id: ws.id,
        label: ws.label,
        displayName: formatWorkspaceDisplay(ws.label),
        Icon: resolveWorkspaceIcon(ws.label),
        tone: workspaceTone(ws.id),
        role: roleById.get(ws.id),
      });
    }
    return map;
  }, [workspaces, sharedMemberships]);

  const channelStats = useMemo(() => {
    const empty = () => ({ total: 0, live: 0, prep: 0, post: 0 });
    const all = empty();
    const my = empty();
    const shared = empty();
    const byWs = new Map<string, { total: number; live: number; prep: number; post: number }>();
    const bump = (bucket: { total: number; live: number; prep: number; post: number }, phase: "live" | "prep" | "post") => {
      bucket.total += 1;
      bucket[phase] += 1;
    };
    for (const m of meetings) {
      const phase = meetingPhase(m);
      bump(all, phase);
      bump(m.shared ? shared : my, phase);
      if (m.workspace_id) {
        const cur = byWs.get(m.workspace_id) ?? empty();
        bump(cur, phase);
        byWs.set(m.workspace_id, cur);
      }
    }
    return { all, my, shared, byWs };
  }, [meetings]);

  const activeWorkspace = channel.startsWith("ws:") ? workspaceById.get(channel.slice(3)) ?? null : null;
  const activeChannelStats = activeWorkspace
    ? channelStats.byWs.get(activeWorkspace.id) ?? { total: 0, live: 0, prep: 0, post: 0 }
    : channel === "my"
      ? channelStats.my
      : channel === "shared"
        ? channelStats.shared
        : channelStats.all;
  const activeHeading = activeWorkspace
    ? activeWorkspace.displayName
    : channel === "my"
      ? "My Meetings"
      : channel === "shared"
        ? "Shared with me"
        : "All Meetings";

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return meetings.filter((m) => {
      if (channel === "my" && m.shared) return false;
      if (channel === "shared" && !m.shared) return false;
      if (channel.startsWith("ws:") && m.workspace_id !== channel.slice(3)) return false;
      if (phaseFilter !== "all" && meetingPhase(m) !== phaseFilter) return false;
      if (!matchesMeetingFilters(m, filters)) return false;
      if (!q) return true;
      return `${m.title} ${m.title_custom ?? ""} ${m.native_id ?? ""} ${m.platform} ${m.summary ?? ""} ${m.participants.map((p) => p.name).join(" ")}`
        .toLowerCase()
        .includes(q);
    });
  }, [meetings, channel, phaseFilter, filters, query]);

  const visibleMeetings = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);
  const groups = useMemo(() => groupMeetingsByDate(visibleMeetings), [visibleMeetings]);

  const toggleArrayFilter = (key: "platforms" | "participants", value: string) => {
    setFilters((cur) => ({
      ...cur,
      [key]: cur[key].includes(value) ? cur[key].filter((v) => v !== value) : [...cur[key], value],
    }));
    setVisibleCount(PAGE_SIZE);
  };

  const resetFilters = () => {
    setFilters(EMPTY_MEETING_FILTERS);
    setVisibleCount(PAGE_SIZE);
  };

  const runRowAction = async (m: MeetingMock, act: ReturnType<typeof actionsFor>[number]) => {
    setOpenMenuId(null);
    setBusyId(`${m.id}:${act.id}`);
    setActionErrors((prev) => {
      const next = { ...prev };
      delete next[m.id];
      return next;
    });
    try {
      await act.run(
        (failure) => {
          setActionErrors((prev) => ({ ...prev, [m.id]: `${failure.actionLabel}: ${failure.message}` }));
        },
        (result) => {
          if ((act.id === "resend" || act.id === "send") && result.meetingId) {
            onOpenMeeting(result.meetingId);
          }
        },
      );
    } finally {
      setBusyId(null);
    }
  };

  const handleCopyMeetingLink = async (m: MeetingMock) => {
    setOpenMenuId(null);
    const link = `${window.location.origin}/meetings/${encodeURIComponent(m.id)}`;
    try {
      await navigator.clipboard.writeText(link);
      showNotice("Meeting link copied to clipboard.");
    } catch {
      showNotice(`Link ready: ${link}`);
    }
  };

  const submitRename = async (e: FormEvent) => {
    e.preventDefault();
    if (!dialog || dialog.type !== "rename" || dialogBusy) return;
    const nextTitle = dialog.title.trim();
    if (!nextTitle) {
      setDialogError("Enter a meeting title.");
      return;
    }
    setDialogBusy(true);
    setDialogError(null);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(dialog.meeting.id)}/annotate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: nextTitle }),
      });
      if (!res.ok) throw await readApiFailure(res);
      refreshMeetings();
      setDialog(null);
      showNotice(`Renamed meeting to “${nextTitle}”.`);
    } catch (err) {
      setDialogError(presentMeetingActionFailure(err));
    } finally {
      setDialogBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!dialog || dialog.type !== "delete" || dialogBusy) return;
    setDialogBusy(true);
    setDialogError(null);
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(dialog.meeting.id)}`, { method: "DELETE" });
      if (!res.ok) throw await readApiFailure(res);
      refreshMeetings();
      setDialog(null);
      showNotice("Meeting deleted.");
    } catch (err) {
      setDialogError(presentMeetingActionFailure(err));
    } finally {
      setDialogBusy(false);
    }
  };

  return (
    <div className="tina-web-meetings-layout">
      <aside className="tina-web-channels" aria-label="Meeting channels">
        <div className="tina-web-channels-title">Channels</div>
        <button
          type="button"
          className={`tina-web-channel-btn ${channel === "all" ? "active" : ""}`}
          onClick={() => {
            setChannel("all");
            setVisibleCount(PAGE_SIZE);
          }}
        >
          <WebIcon name="video" size={14} />
          <span className="tina-web-channel-label">All Meetings</span>
          {channelStats.all.live > 0 && <span className="tina-web-ws-live-dot" title={`${channelStats.all.live} live`} />}
          {channelStats.all.total > 0 && <span className="tina-web-channel-count">{channelStats.all.total}</span>}
        </button>
        <button
          type="button"
          className={`tina-web-channel-btn ${channel === "my" ? "active" : ""}`}
          onClick={() => {
            setChannel("my");
            setVisibleCount(PAGE_SIZE);
          }}
        >
          <WebIcon name="layers" size={14} />
          <span className="tina-web-channel-label">My Meetings</span>
          {channelStats.my.live > 0 && <span className="tina-web-ws-live-dot" title={`${channelStats.my.live} live`} />}
          {channelStats.my.total > 0 && <span className="tina-web-channel-count">{channelStats.my.total}</span>}
        </button>
        <button
          type="button"
          className={`tina-web-channel-btn ${channel === "shared" ? "active" : ""}`}
          onClick={() => {
            setChannel("shared");
            setVisibleCount(PAGE_SIZE);
          }}
        >
          <WebIcon name="link" size={14} />
          <span className="tina-web-channel-label">Shared with me</span>
          {channelStats.shared.live > 0 && <span className="tina-web-ws-live-dot" title={`${channelStats.shared.live} live`} />}
          {channelStats.shared.total > 0 && <span className="tina-web-channel-count">{channelStats.shared.total}</span>}
        </button>

        {workspaces.length > 0 && (
          <>
            <div className="tina-web-channels-title" style={{ marginTop: 18 }}>
              Workspaces
            </div>
            {workspaces.map((ws) => {
              const meta = workspaceById.get(ws.id);
              const stats = channelStats.byWs.get(ws.id);
              const display = meta?.displayName ?? formatWorkspaceDisplay(ws.label);
              const WsIcon = meta?.Icon ?? resolveWorkspaceIcon(ws.label);
              return (
                <button
                  key={ws.id}
                  type="button"
                  title={ws.label}
                  className={`tina-web-channel-btn tina-web-channel-ws ${channel === `ws:${ws.id}` ? "active" : ""}`}
                  onClick={() => {
                    setChannel(`ws:${ws.id}`);
                    setVisibleCount(PAGE_SIZE);
                  }}
                >
                  <span className="tina-web-ws-avatar" data-tone={meta?.tone ?? 0} aria-hidden="true">
                    <WsIcon size={11} strokeWidth={1.75} />
                  </span>
                  <span className="tina-web-channel-label">{display}</span>
                  {(stats?.live ?? 0) > 0 && <span className="tina-web-ws-live-dot" title={`${stats!.live} live`} />}
                  {(stats?.total ?? 0) > 0 && <span className="tina-web-channel-count">{stats!.total}</span>}
                </button>
              );
            })}
          </>
        )}
      </aside>

      <section className="tina-web-meetings-pane">
        <div className="tina-web-channel-strip" role="tablist" aria-label="Switch meeting channel">
          <button
            type="button"
            role="tab"
            aria-selected={channel === "all"}
            className={`tina-web-strip-pill ${channel === "all" ? "active" : ""}`}
            onClick={() => {
              setChannel("all");
              setVisibleCount(PAGE_SIZE);
            }}
          >
            <span>All</span>
            {channelStats.all.total > 0 && <span className="tina-web-strip-count">{channelStats.all.total}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={channel === "my"}
            className={`tina-web-strip-pill ${channel === "my" ? "active" : ""}`}
            onClick={() => {
              setChannel("my");
              setVisibleCount(PAGE_SIZE);
            }}
          >
            <span>My</span>
            {channelStats.my.total > 0 && <span className="tina-web-strip-count">{channelStats.my.total}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={channel === "shared"}
            className={`tina-web-strip-pill ${channel === "shared" ? "active" : ""}`}
            onClick={() => {
              setChannel("shared");
              setVisibleCount(PAGE_SIZE);
            }}
          >
            <span>Shared</span>
            {channelStats.shared.total > 0 && <span className="tina-web-strip-count">{channelStats.shared.total}</span>}
          </button>
          {workspaces.map((ws) => {
            const meta = workspaceById.get(ws.id);
            const stats = channelStats.byWs.get(ws.id);
            return (
              <button
                key={ws.id}
                type="button"
                role="tab"
                aria-selected={channel === `ws:${ws.id}`}
                title={ws.label}
                className={`tina-web-strip-pill ${channel === `ws:${ws.id}` ? "active" : ""}`}
                onClick={() => {
                  setChannel(`ws:${ws.id}`);
                  setVisibleCount(PAGE_SIZE);
                }}
              >
                <span className="tina-web-ws-dot" data-tone={meta?.tone ?? 0} aria-hidden="true" />
                <span>{meta?.displayName ?? formatWorkspaceDisplay(ws.label)}</span>
                {(stats?.total ?? 0) > 0 && <span className="tina-web-strip-count">{stats!.total}</span>}
              </button>
            );
          })}
        </div>

        <header
          className="tina-web-meetings-header"
          data-testid={activeWorkspace ? "workspace-meetings-banner" : undefined}
        >
          <div className="tina-web-meetings-inner">
            <div className="tina-web-meetings-title-bar">
              <div className="tina-web-meetings-heading-group">
                {activeWorkspace && (
                  <span className="tina-web-ws-avatar tina-web-ws-avatar-lg" data-tone={activeWorkspace.tone} aria-hidden="true">
                    <activeWorkspace.Icon size={15} strokeWidth={1.65} />
                  </span>
                )}
                <h1 title={activeWorkspace?.label ?? activeHeading}>{activeHeading}</h1>
                {activeWorkspace?.role && (
                  <span className="tina-web-ws-role-pill">{activeWorkspace.role}</span>
                )}
                <span className="tina-web-meetings-subtitle">
                  {activeChannelStats.total === 1 ? "1 meeting" : `${activeChannelStats.total} meetings`}
                </span>
              </div>

              <button
                type="button"
                className="tina-web-btn-primary tina-web-meetings-cta"
                onClick={() => onOpenCapture("live")}
              >
                <Plus size={14} strokeWidth={2} aria-hidden="true" />
                <span>New meeting</span>
              </button>
            </div>

            <div className="tina-web-meetings-controls">
              <LucianSlidingTabs
                ariaLabel="Meeting status filter"
                value={phaseFilter}
                onChange={(next) => {
                  setPhaseFilter(next);
                  setVisibleCount(PAGE_SIZE);
                }}
                tabs={[
                  { id: "all", label: "All", count: activeChannelStats.total },
                  { id: "live", label: "Live", count: activeChannelStats.live },
                  { id: "prep", label: "Upcoming", count: activeChannelStats.prep },
                  { id: "post", label: "Recorded", count: activeChannelStats.post },
                ]}
              />

              <div className="tina-web-meetings-controls-right">
                <div className="tina-web-search-box">
                  <Search size={13} strokeWidth={1.75} className="tina-web-search-icon" aria-hidden="true" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    className="tina-web-search-input"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setVisibleCount(PAGE_SIZE);
                    }}
                    placeholder="Search meetings…"
                    aria-label="Filter meetings"
                  />
                  {!query && <kbd className="tina-web-search-kbd" aria-hidden="true">/</kbd>}
                </div>

                <div className="tina-web-view-toggle" role="group" aria-label="Meetings view mode">
                  <button
                    type="button"
                    className={`tina-web-view-toggle-btn ${viewMode === "list" ? "active" : ""}`}
                    aria-pressed={viewMode === "list"}
                    aria-label="List view"
                    title="List view"
                    onClick={() => setViewMode("list")}
                  >
                    <List size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>List</span>
                  </button>
                  <button
                    type="button"
                    className={`tina-web-view-toggle-btn ${viewMode === "calendar" ? "active" : ""}`}
                    aria-pressed={viewMode === "calendar"}
                    aria-label="Calendar view"
                    title="Calendar view"
                    onClick={() => setViewMode("calendar")}
                  >
                    <CalendarDays size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>Calendar</span>
                  </button>
                </div>

                <div className="tina-web-filter-wrap" ref={filterPopRef}>
                  <button
                    type="button"
                    className={`tina-web-filter-btn ${filtersOpen || activeFilterCount > 0 ? "active" : ""}`}
                    aria-expanded={filtersOpen}
                    aria-haspopup="dialog"
                    onClick={() => setFiltersOpen((v) => !v)}
                  >
                    <SlidersHorizontal size={13} strokeWidth={1.75} aria-hidden="true" />
                    <span>Filters</span>
                    {activeFilterCount > 0 && <span className="tina-web-filter-count">{activeFilterCount}</span>}
                  </button>

            {filtersOpen && (
              <div className="tina-web-filter-popover" role="dialog" aria-label="Meeting filters">
                <div className="tina-web-filter-tabs" role="tablist">
                  {(
                    [
                      { id: "date", label: "Date range" },
                      { id: "platform", label: "Platform" },
                      { id: "participants", label: "Participants" },
                      { id: "duration", label: "Duration" },
                      { id: "recording", label: "Recording" },
                    ] as const
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={filterTab === t.id}
                      className={`tina-web-filter-tab ${filterTab === t.id ? "active" : ""}`}
                      onClick={() => setFilterTab(t.id)}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>

                <div className="tina-web-filter-body">
                  {filterTab === "date" && (
                    <div className="tina-web-filter-pane">
                      <div className="tina-web-filter-options">
                        {DATE_PRESETS.map((preset) => (
                          <label key={preset.id} className="tina-web-filter-check">
                            <input
                              type="radio"
                              name="meeting-date-range"
                              checked={filters.dateRange === preset.id}
                              onChange={() => {
                                setFilters((cur) => ({ ...cur, dateRange: preset.id }));
                                setVisibleCount(PAGE_SIZE);
                              }}
                            />
                            <span>{preset.label}</span>
                          </label>
                        ))}
                      </div>
                      <div className="tina-web-filter-dates">
                        <label>
                          <span>From</span>
                          <input
                            type="date"
                            value={filters.dateFrom}
                            onChange={(e) => {
                              setFilters((cur) => ({ ...cur, dateFrom: e.target.value }));
                              setVisibleCount(PAGE_SIZE);
                            }}
                          />
                        </label>
                        <label>
                          <span>To</span>
                          <input
                            type="date"
                            value={filters.dateTo}
                            onChange={(e) => {
                              setFilters((cur) => ({ ...cur, dateTo: e.target.value }));
                              setVisibleCount(PAGE_SIZE);
                            }}
                          />
                        </label>
                      </div>
                    </div>
                  )}

                  {filterTab === "platform" && (
                    <div className="tina-web-filter-pane">
                      {facets.platforms.length === 0 ? (
                        <p className="tina-web-muted-note">No platforms found yet.</p>
                      ) : (
                        <div className="tina-web-filter-options">
                          {facets.platforms.map((platform) => (
                            <label key={platform} className="tina-web-filter-check">
                              <input
                                type="checkbox"
                                checked={filters.platforms.includes(platform)}
                                onChange={() => toggleArrayFilter("platforms", platform)}
                              />
                              <span>{platform}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {filterTab === "participants" && (
                    <div className="tina-web-filter-pane">
                      {facets.participants.length === 0 ? (
                        <p className="tina-web-muted-note">No participant names recorded yet.</p>
                      ) : (
                        <div className="tina-web-filter-options">
                          {facets.participants.map((person) => (
                            <label key={person} className="tina-web-filter-check">
                              <input
                                type="checkbox"
                                checked={filters.participants.includes(person)}
                                onChange={() => toggleArrayFilter("participants", person)}
                              />
                              <span>{person}</span>
                            </label>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  {filterTab === "duration" && (
                    <div className="tina-web-filter-pane">
                      <div className="tina-web-filter-options">
                        {DURATION_PRESETS.map((preset) => (
                          <label key={preset.id} className="tina-web-filter-check">
                            <input
                              type="radio"
                              name="meeting-duration"
                              checked={filters.duration === preset.id}
                              onChange={() => {
                                setFilters((cur) => ({ ...cur, duration: preset.id }));
                                setVisibleCount(PAGE_SIZE);
                              }}
                            />
                            <span>{preset.label}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  )}

                  {filterTab === "recording" && (
                    <div className="tina-web-filter-pane">
                      <label className="tina-web-filter-check">
                        <input
                          type="checkbox"
                          checked={filters.hasRecordingOnly}
                          onChange={(e) => {
                            setFilters((cur) => ({ ...cur, hasRecordingOnly: e.target.checked }));
                            setVisibleCount(PAGE_SIZE);
                          }}
                        />
                        <span>Only meetings with audio recording</span>
                      </label>
                    </div>
                  )}

                  <div className="tina-web-filter-foot">
                    <button type="button" className="tina-web-btn-ghost" onClick={resetFilters}>
                      Reset all
                    </button>
                    <button type="button" className="tina-web-btn-primary" onClick={() => setFiltersOpen(false)}>
                      Done ({filtered.length})
                    </button>
                  </div>
                </div>
              </div>
            )}
                </div>
              </div>
            </div>
          </div>
        </header>

        {(activeFilterCount > 0 || notice) && (
          <div className="tina-web-filter-strip">
            <div className="tina-web-meetings-inner tina-web-filter-strip-inner">
            {activeFilterCount > 0 && (
              <div className="tina-web-filter-chips">
                {filters.dateRange !== "any" && (
                  <button
                    type="button"
                    className="tina-web-filter-chip"
                    onClick={() => setFilters((c) => ({ ...c, dateRange: "any" }))}
                  >
                    <span>Date: {DATE_PRESETS.find((d) => d.id === filters.dateRange)?.label}</span>
                    <WebIcon name="close" size={11} />
                  </button>
                )}
                {(filters.dateFrom || filters.dateTo) && (
                  <button
                    type="button"
                    className="tina-web-filter-chip"
                    onClick={() => setFilters((c) => ({ ...c, dateFrom: "", dateTo: "" }))}
                  >
                    <span>
                      Range: {filters.dateFrom || "…"} → {filters.dateTo || "…"}
                    </span>
                    <WebIcon name="close" size={11} />
                  </button>
                )}
                {filters.platforms.map((p) => (
                  <button
                    key={p}
                    type="button"
                    className="tina-web-filter-chip"
                    onClick={() => toggleArrayFilter("platforms", p)}
                  >
                    <span>Platform: {p}</span>
                    <WebIcon name="close" size={11} />
                  </button>
                ))}
                {filters.participants.map((person) => (
                  <button
                    key={person}
                    type="button"
                    className="tina-web-filter-chip"
                    onClick={() => toggleArrayFilter("participants", person)}
                  >
                    <span>Participant: {person}</span>
                    <WebIcon name="close" size={11} />
                  </button>
                ))}
                {filters.duration !== "any" && (
                  <button
                    type="button"
                    className="tina-web-filter-chip"
                    onClick={() => setFilters((c) => ({ ...c, duration: "any" }))}
                  >
                    <span>Duration: {DURATION_PRESETS.find((d) => d.id === filters.duration)?.label}</span>
                    <WebIcon name="close" size={11} />
                  </button>
                )}
                {filters.hasRecordingOnly && (
                  <button
                    type="button"
                    className="tina-web-filter-chip"
                    onClick={() => setFilters((c) => ({ ...c, hasRecordingOnly: false }))}
                  >
                    <span>Has recording</span>
                    <WebIcon name="close" size={11} />
                  </button>
                )}
                <button type="button" className="tina-web-clear-link" onClick={resetFilters}>
                  Clear all
                </button>
              </div>
            )}
            {notice && (
              <div role="status" className="tina-web-toast-inline">
                <WebIcon name="check" size={13} />
                <span>{notice}</span>
              </div>
            )}
            </div>
          </div>
        )}

        <div className="tina-web-meeting-list-wrap">
          <ScrollFade progress={listFade.progress} />
          <div className="tina-web-meeting-list" ref={listScrollRef} onScroll={listFade.syncScrollFade}>
          <div className="tina-web-meetings-inner">
          {viewMode === "calendar" ? (
            <MeetingsCalendarView
              meetings={filtered}
              onOpenMeeting={onOpenMeeting}
              onAskMeeting={onAskMeeting}
              onOpenCalendarSettings={() => {
                window.location.assign("/?nav=settings&settingsWorkspace=personal&settingsSection=calendar");
              }}
            />
          ) : (
            <>
          {groups.map((group) => (
            <div key={group.key} className="tina-web-meeting-group">
              <div className={`tina-web-group-label ${group.tone}`}>
                {group.tone === "live" && <span className="tina-web-live-dot" aria-hidden="true" />}
                <span>{group.label}</span>
                <span className="tina-web-group-count">{group.items.length}</span>
              </div>

              {group.items.map((m) => {
                const label = m.title_custom || m.title;
                const durMins = meetingDurationMins(m);
                const allRowActions = !m.shared ? actionsFor(m) : [];
                const primaryAction = allRowActions.find((a) => a.id === "stop" || a.id === "send");
                const menuActions = allRowActions.filter((a) => a.id !== "delete");
                const errMsg = actionErrors[m.id];
                const menuOpen = openMenuId === m.id;
                const rowStatus = statusLabel(m);
                const showStatusPill = rowStatus !== "Completed";
                const wsMeta = m.workspace_id ? workspaceById.get(m.workspace_id) : undefined;
                const inWorkspace = channel.startsWith("ws:");
                const showWsTag = !inWorkspace && !!m.workspace_id;
                const summaryPreview = meetingPhase(m) === "post" && m.summary ? m.summary.replace(/\s+/g, " ").trim() : "";

                return (
                  <div
                    key={m.id}
                    className="tina-web-meeting-card"
                    data-in-ws={inWorkspace ? "true" : "false"}
                  >
                    <div className="tina-web-meeting-primary">
                      <MeetingPlatformIcon
                        platform={m.platform}
                        phase={meetingPhase(m)}
                        size={32}
                        live={meetingPhase(m) === "live"}
                      />
                      <div className="tina-web-meeting-body">
                        <button
                          type="button"
                          className="tina-web-meeting-main"
                          onClick={() => onOpenMeeting(m.id)}
                        >
                          <span className="tina-web-meeting-title-row">
                            <span className="tina-web-meeting-title">{label}</span>
                            {m.has_recording && (
                              <span className="tina-web-rec-icon" title="Recording ready" aria-label="Recording ready">
                                <Mic size={12} strokeWidth={1.75} aria-hidden="true" />
                              </span>
                            )}
                            {showStatusPill && (
                              <span className={`tina-web-status-pill ${statusClass(m)}`}>{rowStatus}</span>
                            )}
                            {meetingPhase(m) === "prep" && !meetingsOnly && briefIndex.loaded && !m.shared && (
                              <span
                                className={`tina-web-status-pill ${
                                  briefIndex.hasBrief(m) ? "brief-ready" : "brief-missing"
                                }`}
                              >
                                {briefIndex.hasBrief(m) ? "Brief ready" : "No brief yet"}
                              </span>
                            )}
                            {m.shared && <span className="tina-web-status-pill completed">Shared</span>}
                          </span>
                          {summaryPreview && (
                            <span className="tina-web-meeting-summary">{summaryPreview}</span>
                          )}
                        </button>
                        <div className="tina-web-meeting-mobile-meta">
                          <span>{m.when}</span>
                          {durMins !== null && <span>· {formatShortDuration(durMins)}</span>}
                          {showWsTag && (
                            <button
                              type="button"
                              className="tina-web-ws-link"
                              onClick={() => {
                                setChannel(`ws:${m.workspace_id}`);
                                setVisibleCount(PAGE_SIZE);
                              }}
                            >
                              <span className="tina-web-ws-dot" data-tone={wsMeta?.tone ?? workspaceTone(m.workspace_id!)} aria-hidden="true" />
                              <span>{wsMeta?.displayName ?? formatWorkspaceDisplay(m.workspace_id!)}</span>
                            </button>
                          )}
                        </div>
                        {(m.join_failure_summary || m.auto_join_error || errMsg) && (
                          <span className="tina-web-meeting-error">
                            {errMsg || m.join_failure_summary || m.auto_join_error}
                          </span>
                        )}
                      </div>
                    </div>

                    {!inWorkspace && (
                      <div className="tina-web-meeting-col-ws">
                        {showWsTag && (
                          <button
                            type="button"
                            className="tina-web-ws-link"
                            title={`Filter by ${wsMeta?.displayName ?? wsMeta?.label ?? m.workspace_id}`}
                            onClick={() => {
                              setChannel(`ws:${m.workspace_id}`);
                              setVisibleCount(PAGE_SIZE);
                            }}
                          >
                            <span className="tina-web-ws-dot" data-tone={wsMeta?.tone ?? workspaceTone(m.workspace_id!)} aria-hidden="true" />
                            <span className="tina-web-ws-link-label">{wsMeta?.displayName ?? formatWorkspaceDisplay(m.workspace_id!)}</span>
                          </button>
                        )}
                      </div>
                    )}

                    <div className="tina-web-meeting-col-people">
                      {m.participants.length > 0 && (
                        <span
                          className="tina-web-avatar-stack"
                          title={m.participants.map((p) => p.name).join(", ")}
                          aria-label={`${m.participants.length} participants`}
                        >
                          {m.participants.slice(0, 3).map((p, idx) => (
                            <span key={`${p.name}:${idx}`} className="tina-web-mini-avatar" aria-hidden="true">
                              {participantInitials(p.name)}
                            </span>
                          ))}
                          {m.participants.length > 3 && (
                            <span className="tina-web-mini-avatar is-more" aria-hidden="true">
                              +{m.participants.length - 3}
                            </span>
                          )}
                        </span>
                      )}
                    </div>

                    <div className="tina-web-meeting-col-dur">
                      {durMins !== null ? formatShortDuration(durMins) : ""}
                    </div>

                    <div className="tina-web-meeting-col-when" title={m.when}>
                      {m.when}
                    </div>

                    <div className="tina-web-row-actions">
                      <div className="tina-web-row-hover-actions">
                        {!meetingsOnly && onAskMeeting && (
                          <button
                            type="button"
                            className="tina-web-icon-btn"
                            title="Ask TINA about this meeting"
                            aria-label={`Ask TINA about ${label}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onAskMeeting(m);
                            }}
                          >
                            <Sparkles size={14} strokeWidth={1.65} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="tina-web-icon-btn"
                          title="Copy meeting link"
                          aria-label={`Copy link for ${label}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCopyMeetingLink(m);
                          }}
                        >
                          <Link2 size={14} strokeWidth={1.65} />
                        </button>
                      </div>
                      {primaryAction && (
                        <button
                          type="button"
                          className={primaryAction.id === "send" ? "tina-web-btn-primary" : "tina-web-btn-ghost"}
                          disabled={
                            busyId === `${m.id}:${primaryAction.id}` ||
                            (primaryAction.id === "stop" && !wsConnected)
                          }
                          onClick={() => void runRowAction(m, primaryAction)}
                        >
                          {primaryAction.label}
                        </button>
                      )}

                      <div className="tina-web-row-menu-wrap" data-meeting-menu>
                        <button
                          type="button"
                          className="tina-web-icon-btn"
                          aria-label={`More actions for ${label}`}
                          aria-haspopup="menu"
                          aria-expanded={menuOpen}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpenMenuId(menuOpen ? null : m.id);
                          }}
                        >
                          <WebIcon name="moreHorizontal" size={16} />
                        </button>

                        {menuOpen && (
                          <div className="tina-web-row-menu" role="menu" aria-label={`Actions for ${label}`}>
                            <button
                              type="button"
                              role="menuitem"
                              className="tina-web-row-menu-item"
                              onClick={() => {
                                setOpenMenuId(null);
                                onOpenMeeting(m.id);
                              }}
                            >
                              <WebIcon name="fileText" size={14} />
                              <span>Open meeting</span>
                            </button>

                            {!meetingsOnly && onAskMeeting && (
                              <button
                                type="button"
                                role="menuitem"
                                className="tina-web-row-menu-item"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  onAskMeeting(m);
                                }}
                              >
                                <WebIcon name="tinaAsk" size={14} />
                                <span>Ask TINA about this meeting</span>
                              </button>
                            )}

                            {!m.shared && (
                              <button
                                type="button"
                                role="menuitem"
                                className="tina-web-row-menu-item"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setDialogError(null);
                                  setDialog({ type: "rename", meeting: m, title: label });
                                }}
                              >
                                <WebIcon name="edit" size={14} />
                                <span>Rename</span>
                              </button>
                            )}

                            <button
                              type="button"
                              role="menuitem"
                              className="tina-web-row-menu-item"
                              onClick={() => void handleCopyMeetingLink(m)}
                            >
                              <WebIcon name="copy" size={14} />
                              <span>Copy link</span>
                            </button>

                            {!m.shared && (
                              <button
                                type="button"
                                role="menuitem"
                                className="tina-web-row-menu-item"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setDialogError(null);
                                  setDialog({ type: "share", meeting: m });
                                }}
                              >
                                <WebIcon name="share" size={14} />
                                <span>Share session link…</span>
                              </button>
                            )}

                            {!meetingsOnly && canSetMeetingWorkspace(m) && (
                              <button type="button" role="menuitem" className="tina-web-row-menu-item"
                                onClick={() => {
                                  setOpenMenuId(null);
                                  setDialog({ type: "workspace", meeting: m });
                                }}>
                                <WebIcon name="folder" size={14} />
                                <span>{m.workspace_id ? "Change workspace" : "Add to workspace"}</span>
                              </button>
                            )}
                            {menuActions.length > 0 && <div className="tina-web-dropdown-divider" />}
                            {menuActions.map((act) => (
                              <button
                                key={act.id}
                                type="button"
                                role="menuitem"
                                className={`tina-web-row-menu-item ${act.id === "stop" ? "danger" : ""}`}
                                disabled={
                                  busyId === `${m.id}:${act.id}` || (act.id === "stop" && !wsConnected)
                                }
                                onClick={() => void runRowAction(m, act)}
                              >
                                <WebIcon name={act.id === "stop" ? "stop" : "play"} size={14} />
                                <span>{act.label}</span>
                              </button>
                            ))}

                            {canDeleteRow(m) && (
                              <>
                                <div className="tina-web-dropdown-divider" />
                                <button
                                  type="button"
                                  role="menuitem"
                                  className="tina-web-row-menu-item danger"
                                  onClick={() => {
                                    setOpenMenuId(null);
                                    setDialogError(null);
                                    setDialog({ type: "delete", meeting: m });
                                  }}
                                >
                                  <WebIcon name="trash" size={14} />
                                  <span>Delete meeting</span>
                                </button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}

          {filtered.length > visibleCount && (
            <div style={{ display: "flex", justifyContent: "center", paddingTop: 6 }}>
              <button
                type="button"
                className="tina-web-btn-ghost"
                onClick={() => setVisibleCount((c) => c + PAGE_SIZE)}
              >
                Show more ({filtered.length - visibleCount} remaining)
              </button>
            </div>
          )}

          {groups.length === 0 && !listLoaded && meetings.length === 0 && (
            <LucianSkeletonList count={5} variant="row" label="Loading meetings…" />
          )}

          {groups.length === 0 && (listLoaded || meetings.length > 0) && (
            <div style={{ padding: "48px 16px", textAlign: "center", color: "var(--tw-text-4)" }}>
              <p style={{ margin: "0 0 12px", fontSize: 14, color: "var(--tw-text-2)" }}>
                {meetings.length === 0
                  ? "No meetings captured yet"
                  : activeWorkspace
                    ? `No meetings in ${activeWorkspace.displayName} yet`
                    : "No meetings match these filters"}
              </p>
              {activeFilterCount > 0 ? (
                <button type="button" className="tina-web-btn-ghost" onClick={resetFilters}>
                  Reset filters
                </button>
              ) : (
                <button type="button" className="tina-web-btn-primary" onClick={() => onOpenCapture("live")}>
                  <WebIcon name="capture" size={15} />
                  <span>Capture your first meeting</span>
                </button>
              )}
            </div>
          )}
            </>
          )}
          </div>
          </div>
        </div>
      </section>

      {dialog?.type === "rename" && (
        <div
          className="tina-web-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Rename meeting"
          onClick={() => setDialog(null)}
        >
          <div className="tina-web-modal" onClick={(e) => e.stopPropagation()}>
            <div className="tina-web-modal-head">
              <h2>Rename meeting</h2>
              <button type="button" className="tina-web-icon-btn" aria-label="Close" onClick={() => setDialog(null)}>
                <WebIcon name="close" size={16} />
              </button>
            </div>
            <form onSubmit={submitRename} className="tina-web-modal-body">
              <label className="tina-web-field">
                <span>Meeting title</span>
                <input
                  autoFocus
                  type="text"
                  value={dialog.title}
                  onChange={(e) => setDialog({ ...dialog, title: e.target.value })}
                  disabled={dialogBusy}
                />
              </label>
              {dialogError && (
                <div role="alert" style={{ fontSize: 12.5, color: "var(--tw-danger)" }}>
                  {dialogError}
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="tina-web-btn-ghost" onClick={() => setDialog(null)}>
                  Cancel
                </button>
                <button type="submit" className="tina-web-btn-primary" disabled={dialogBusy || !dialog.title.trim()}>
                  {dialogBusy ? "Saving…" : "Save title"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {dialog?.type === "delete" && (
        <div
          className="tina-web-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Delete meeting"
          onClick={() => setDialog(null)}
        >
          <div className="tina-web-modal" onClick={(e) => e.stopPropagation()}>
            <div className="tina-web-modal-head">
              <h2>Delete meeting</h2>
              <button type="button" className="tina-web-icon-btn" aria-label="Close" onClick={() => setDialog(null)}>
                <WebIcon name="close" size={16} />
              </button>
            </div>
            <div className="tina-web-modal-body">
              <p className="tina-web-muted-note">
                Permanently remove <strong>{dialog.meeting.title_custom || dialog.meeting.title}</strong> and its stored transcript artifacts? This cannot be undone.
              </p>
              {dialogError && (
                <div role="alert" style={{ fontSize: 12.5, color: "var(--tw-danger)" }}>
                  {dialogError}
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button type="button" className="tina-web-btn-ghost" onClick={() => setDialog(null)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="tina-web-btn-danger"
                  disabled={dialogBusy}
                  onClick={() => void confirmDelete()}
                >
                  {dialogBusy ? "Deleting…" : "Delete meeting"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {dialog?.type === "workspace" && (
        <MeetingWorkspaceDialog meeting={dialog.meeting} onClose={() => setDialog(null)} onSaved={(label) => {
          refreshMeetings();
          setDialog(null);
          showNotice(label ? `Meeting added to “${label}”.` : "Meeting removed from the workspace.");
        }} />
      )}
      {dialog?.type === "share" && (
        <ShareMeetingModal
          meeting={dialog.meeting}
          memberships={sharedMemberships.filter((ms) => ms.role === "owner" || ms.role === "contributor")}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

function ShareMeetingModal({
  meeting,
  memberships,
  onClose,
}: {
  meeting: MeetingMock;
  memberships: Membership[];
  onClose: () => void;
}) {
  const [mode, setMode] = useState<"open" | "restricted">("open");
  const [ttlDays, setTtlDays] = useState(7);
  const [emails, setEmails] = useState("");
  const [wsId, setWsId] = useState("");
  const [link, setLink] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const createLink = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const allowed =
        mode === "restricted"
          ? emails
              .split(/[,\s]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const t = await mintTranscriptShare(meeting.id, {
        mode,
        allowed_emails: allowed,
        expires_in_sec: ttlDays * 86400,
      });
      const params = new URLSearchParams();
      params.set("tshare", t.token);
      if (wsId) {
        const inv = await mintInvite({
          workspace_id: wsId,
          role: "contributor",
          mode,
          expires_in_sec: ttlDays * 86400,
          max_uses: mode === "open" ? 50 : 1,
          allowed_emails: allowed,
        });
        params.set("invite", inv.token);
      }
      setLink(`${window.location.origin}/?${params.toString()}`);
      setCopied(false);
    } catch (err) {
      setError(presentError(err).headline);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      /* ignore clipboard denial */
    }
  };

  return (
    <div
      className="tina-web-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="Share meeting session"
      onClick={onClose}
    >
      <div className="tina-web-modal" onClick={(e) => e.stopPropagation()}>
        <div className="tina-web-modal-head">
          <h2>Share session · {meeting.title_custom || meeting.title}</h2>
          <button type="button" className="tina-web-icon-btn" aria-label="Close" onClick={onClose}>
            <WebIcon name="close" size={16} />
          </button>
        </div>
        <form onSubmit={createLink} className="tina-web-modal-body">
          <div className="tina-web-field">
            <span>Access</span>
            <LucianRadioCards ariaLabel="Access" value={mode} disabled={busy} onChange={setMode} options={[
              { value: "open", label: "Anyone with link", icon: <Link2 /> },
              { value: "restricted", label: "Specific emails", icon: <LockKeyhole /> },
            ]} />
          </div>
          <label className="tina-web-field">
            <span>Expires</span>
            <select value={ttlDays} disabled={busy} onChange={(e) => setTtlDays(Number(e.target.value))}>
              <option value={1}>1 day</option>
              <option value={7}>7 days</option>
              <option value={30}>30 days</option>
            </select>
          </label>

          {mode === "restricted" && (
            <label className="tina-web-field">
              <span>Allowed emails</span>
              <input
                type="text"
                value={emails}
                disabled={busy}
                onChange={(e) => setEmails(e.target.value)}
                placeholder="alice@company.com, bob@company.com"
              />
            </label>
          )}

          {memberships.length > 0 && (
            <label className="tina-web-field">
              <span>Bundle shared workspace (optional)</span>
              <select value={wsId} disabled={busy} onChange={(e) => setWsId(e.target.value)}>
                <option value="">Transcript feed only</option>
                {memberships.map((ms) => (
                  <option key={ms.workspace_id} value={ms.workspace_id}>
                    + Workspace: {ms.workspace_id}
                  </option>
                ))}
              </select>
            </label>
          )}

          {error && (
            <div role="alert" style={{ fontSize: 12.5, color: "var(--tw-danger)" }}>
              {error}
            </div>
          )}

          {link && (
            <div className="tina-web-minted-box">
              <input readOnly value={link} aria-label="Session share link" className="tina-web-input" />
              <button type="button" className="tina-web-btn-ghost" onClick={() => void copy()}>
                <WebIcon name={copied ? "check" : "copy"} size={14} />
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="tina-web-btn-ghost" onClick={onClose}>
              Close
            </button>
            <button type="submit" className="tina-web-btn-primary" disabled={busy}>
              {busy ? "Creating…" : link ? "Generate new link" : "Create share link"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
