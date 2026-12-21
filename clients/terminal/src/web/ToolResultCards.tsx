"use client";
/** ToolResultCards — Interactive GenUI cards rendered from validated `ToolUiPayload` projections:
 *  1. `TranscriptExcerptCard` — speaker avatars, highlighted hits & monospace click-to-play pills.
 *  2. `TaskListCard` & `TaskMutationCard` — custom checkboxes, priority dots, progress & confirmation receipt.
 *  3. `MeetingListCard` & `MeetingTasksSyncCard` — date tiles, live pulse, selective sync & clean empty state.
 *  4. `EntityGraphCard` — semantic entity pill grid & backlink reference rows.
 *  5. `NavigationActionCard` — 1-row spotlight action banner with verified destination.
 *  6. `ToolCardSkeleton` — in-flight shimmer card for running allowlisted GenUI tools. */
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { OPEN_ENTITY_EVENT, dispatchOpenMeeting, dispatchOpenView } from "../canvas/actions";
import { presentError } from "../surfaces/apiClient";
import type {
  ToolUiPayload,
  UiBacklinkListPayload,
  UiEntityListPayload,
  UiMeetingActionCandidate,
  UiMeetingActionItemsPayload,
  UiMeetingListPayload,
  UiMeetingSyncResultPayload,
  UiNavigationPayload,
  UiNavigationView,
  UiRoutineListItem,
  UiRoutineListPayload,
  UiRoutineMutationPayload,
  UiTaskListItem,
  UiTaskListPayload,
  UiTaskMutationPayload,
  UiTranscriptHitsPayload,
  UiTranscriptWindowPayload,
} from "../surfaces/chatMeta";
import { setRoutineEnabled } from "../surfaces/routinesApi";
import { syncSelectedMeetingTasks } from "../surfaces/workspaceApi";
import { friendlyPageTitle } from "./knowledgeFriendly";
import {
  normTaskWorkspace,
  resolveTaskWorkspaceTarget,
  saveTaskDoneToggle,
  type TasksChangedEventDetail,
} from "./taskMutations";
import { WebIcon, type WebIconName } from "./Icons";
import { emitWebToast } from "./lucian/webToast";
import { ChartCard, ComparisonTableCard, KpiGridCard } from "./VizCards";
import { HitlQuestionCard } from "./HitlCards";
import styles from "./ToolResultCards.module.css";
import ui from "./genUiCardsCompact.module.css";

const EPOCH_MS_THRESHOLD = 1_000_000_000_000;
const DEFAULT_VISIBLE_ROWS = 5;
const COMPACT_VISIBLE_ROWS = 3;
const DEFAULT_VISIBLE_CHIPS = 8;
const COMPACT_VISIBLE_CHIPS = 6;

/** Adaptive density context set by `ToolStepGenUiCards` when >= 2 cards stack in one turn. */
export const ToolCardDensityContext = createContext<{ compact: boolean }>({ compact: false });

function CardCollapseButton({
  collapsed,
  label,
  controlsId,
  onToggle,
}: {
  collapsed: boolean;
  label: string;
  controlsId?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className={ui.collapseBtn}
      aria-expanded={!collapsed}
      aria-controls={collapsed ? undefined : controlsId}
      aria-label={collapsed ? `Expand ${label}` : `Collapse ${label}`}
      onClick={onToggle}
    >
      <WebIcon name={collapsed ? "chevronDown" : "chevronUp"} size={12} />
    </button>
  );
}

function CardExpandToggle({
  total,
  limit,
  expanded,
  onToggle,
}: {
  total: number;
  limit: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (total <= limit) return null;
  return (
    <button
      type="button"
      className={`${styles.expandToggle} ${ui.expandToggleCompact}`}
      aria-expanded={expanded}
      onClick={onToggle}
    >
      <span>{expanded ? "Show less" : `Show all (${total})`}</span>
      <WebIcon name={expanded ? "chevronUp" : "chevronDown"} size={12} />
    </button>
  );
}

function formatMoment(ms?: number): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  if (ms > EPOCH_MS_THRESHOLD) {
    try {
      return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } catch {
      return "";
    }
  }
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function openWorkspaceEntity(path: string, workspace?: string): boolean {
  if (typeof window === "undefined" || !path) return false;
  const trimmed = (workspace || "").trim();
  let slug: string | undefined;
  if (trimmed && trimmed !== "*" && trimmed.toLowerCase() !== "personal") {
    if (trimmed.toLowerCase() === "_global") {
      slug = "_global";
    } else {
      const target = resolveTaskWorkspaceTarget(trimmed);
      if (!target.ok) return false;
      slug = target.slug;
    }
  }
  const ev = new CustomEvent(OPEN_ENTITY_EVENT, {
    detail: { path, ...(slug ? { slug } : {}) },
    cancelable: true,
  });
  return window.dispatchEvent(ev);
}

function parseMeetingDateTile(iso?: string): { month: string; day: string; time: string } | null {
  if (!iso) return null;
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return null;
    const month = dt.toLocaleString("en-US", { month: "short" }).toUpperCase();
    const day = String(dt.getDate());
    const time = dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return { month, day, time };
  } catch {
    return null;
  }
}

function formatPlatformLabel(platform?: string): string {
  const p = (platform || "").trim().toLowerCase();
  if (!p || p === "unknown") return "";
  if (p === "google_meet" || p === "meet") return "Google Meet";
  if (p === "zoom") return "Zoom";
  if (p === "teams" || p === "ms_teams" || p === "microsoft_teams") return "Teams";
  return p.replace(/_/g, " ");
}

function isRelativeSeekMs(ms?: number): number | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > EPOCH_MS_THRESHOLD) {
    return undefined;
  }
  return ms;
}

const AVATAR_TONES = [
  styles.avatarTone0,
  styles.avatarTone1,
  styles.avatarTone2,
  styles.avatarTone3,
  styles.avatarTone4,
  styles.avatarTone5,
] as const;

function speakerAvatarMeta(speaker?: string): { initial: string; toneClass: string } | null {
  const clean = (speaker || "").trim();
  if (!clean) return null;
  let hash = 0;
  for (let i = 0; i < clean.length; i += 1) {
    hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  }
  const initial = Array.from(clean)[0]?.toUpperCase() || "?";
  return { initial, toneClass: AVATAR_TONES[hash % AVATAR_TONES.length] };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightMatch(text: string, query?: string): ReactNode {
  const q = (query || "").trim();
  if (!q || q.length < 2) return text;
  const terms = Array.from(
    new Set(
      q
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2)
        .slice(0, 5),
    ),
  );
  if (terms.length === 0) return text;
  try {
    const re = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
    const parts = text.split(re);
    if (parts.length <= 1) return text;
    let marks = 0;
    return parts.map((part, idx) => {
      if (idx % 2 === 1 && marks < 8) {
        marks += 1;
        return (
          <mark key={idx} className={styles.matchMark}>
            {part}
          </mark>
        );
      }
      return part;
    });
  } catch {
    return text;
  }
}

function entityVisual(rawType: string): { icon: WebIconName; toneClass: string } {
  const t = rawType.trim().toLowerCase();
  if (t === "person" || t === "people" || t === "contact") {
    return { icon: "user", toneClass: styles.entPerson };
  }
  if (t === "company" || t === "organization" || t === "org" || t === "team") {
    return { icon: "globe", toneClass: styles.entOrg };
  }
  if (t === "project" || t === "initiative" || t === "product") {
    return { icon: "folder", toneClass: styles.entProject };
  }
  if (t === "task" || t === "action") {
    return { icon: "listChecks", toneClass: styles.entTask };
  }
  if (t === "meeting" || t === "call") {
    return { icon: "calendar", toneClass: styles.entMeeting };
  }
  if (t === "topic" || t === "concept" || t === "tag") {
    return { icon: "hash", toneClass: styles.entTopic };
  }
  return { icon: "fileText", toneClass: styles.entDefault };
}

function priorityBadgeClass(priority: string): string {
  if (priority === "high" || priority === "urgent") return `${styles.badge} ${styles.badgeDanger}`;
  if (priority === "medium") return `${styles.badge} ${styles.badgeWarn}`;
  return `${styles.badge} ${styles.badgeMuted}`;
}

export function TranscriptExcerptCard({
  payload,
}: {
  payload: UiTranscriptWindowPayload | UiTranscriptHitsPayload;
}) {
  const bodyId = useId();
  const { compact } = useContext(ToolCardDensityContext);
  const rowLimit = compact ? COMPACT_VISIBLE_ROWS : DEFAULT_VISIBLE_ROWS;
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevKeyRef = useRef(payloadKey);
  useEffect(() => {
    if (prevKeyRef.current === payloadKey) return;
    prevKeyRef.current = payloadKey;
    setExpanded(false);
    setCollapsed(false);
  }, [payloadKey]);

  const isWindow = payload.kind === "transcript_window";
  const matchQuery = isWindow ? undefined : payload.query;
  const rows = isWindow
    ? payload.segments.map((s, i) => ({
        key: s.segment_id || `seg-${s.start_ms}-${i}`,
        meetingId: payload.meeting_id,
        meetingTitle: "",
        segmentId: s.segment_id,
        speaker: s.speaker,
        startMs: s.start_ms,
        text: s.text,
      }))
    : payload.hits.map((h, i) => ({
        key: `${h.meeting_id}-${h.segment_id || h.start_ms}-${i}`,
        meetingId: h.meeting_id,
        meetingTitle: h.meeting_title,
        segmentId: h.segment_id,
        speaker: h.speaker,
        startMs: h.start_ms,
        text: h.text,
      }));
  const visibleRows = expanded ? rows : rows.slice(0, rowLimit);

  const headerText = isWindow
    ? payload.title
    : payload.query
      ? `Transcript matches · “${payload.query}”`
      : "Transcript matches";

  return (
    <section className={`${styles.card} ${ui.card} ${collapsed ? ui.cardCollapsed : ""}`} aria-label={headerText}>
      <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name={isWindow ? "video" : "search"} size={13} />
          </span>
          <span className={styles.truncate}>{headerText}</span>
        </span>
        <span className={styles.headerRight}>
          <span className={styles.badge}>
            {rows.length}
            {payload.truncated ? "+" : ""}
          </span>
          <CardCollapseButton
            collapsed={collapsed}
            label={headerText}
            controlsId={bodyId}
            onToggle={() => setCollapsed((c) => !c)}
          />
        </span>
      </header>
      {!collapsed && (
        <div id={bodyId}>
          <div className={styles.list}>
            {visibleRows.map((row) => {
              const ts = formatMoment(row.startMs);
              const avatar = speakerAvatarMeta(row.speaker);
              return (
                <div key={row.key} className={`${styles.row} ${ui.rowCompact}`}>
                  {avatar && (
                    <span className={`${styles.speakerAvatar} ${avatar.toneClass}`} aria-hidden="true">
                      {avatar.initial}
                    </span>
                  )}
                  <div className={styles.rowMain}>
                    <div className={styles.rowMeta}>
                      {row.speaker && <span className={styles.speaker}>{row.speaker}</span>}
                      {row.meetingTitle && <span className={styles.truncate}>{row.meetingTitle}</span>}
                    </div>
                    <p className={styles.quote}>{highlightMatch(row.text, matchQuery)}</p>
                  </div>
                  <button
                    type="button"
                    className={styles.playBtn}
                    aria-label={`Play ${row.meetingTitle || `meeting #${row.meetingId}`}${ts ? ` at ${ts}` : ""}`}
                    onClick={() =>
                      dispatchOpenMeeting(
                        {
                          meetingId: row.meetingId,
                          segmentId: row.segmentId,
                          seekMs: isRelativeSeekMs(row.startMs),
                          autoPlay: true,
                        },
                        { userInitiated: true },
                      )
                    }
                  >
                    <WebIcon name="play" size={9} />
                    <span>{ts || "Play"}</span>
                  </button>
                </div>
              );
            })}
          </div>
          <CardExpandToggle
            total={rows.length}
            limit={rowLimit}
            expanded={expanded}
            onToggle={() => setExpanded((e) => !e)}
          />
          {payload.truncated && (
            <div className={styles.footer}>
              <span>Showing first {rows.length} excerpts (more available in meeting transcript).</span>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function TaskListCard({
  payload,
  onMutated,
}: {
  payload: UiTaskListPayload;
  onMutated?: () => void;
}) {
  const [doneByKey, setDoneByKey] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    for (const it of payload.items) init[`${it.workspace}:${it.path}`] = it.done;
    return init;
  });
  const [busyByKey, setBusyByKey] = useState<Record<string, boolean>>({});
  const bodyId = useId();
  const { compact } = useContext(ToolCardDensityContext);
  const rowLimit = compact ? COMPACT_VISIBLE_ROWS : DEFAULT_VISIBLE_ROWS;
  const [deletedByKey, setDeletedByKey] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const busyRef = useRef<Set<string>>(new Set());
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevPayloadKeyRef = useRef(payloadKey);
  const latestPayloadRef = useRef(payload);
  latestPayloadRef.current = payload;

  useEffect(() => {
    if (prevPayloadKeyRef.current === payloadKey) return;
    prevPayloadKeyRef.current = payloadKey;
    const next: Record<string, boolean> = {};
    for (const it of latestPayloadRef.current.items) next[`${it.workspace}:${it.path}`] = it.done;
    setDoneByKey(next);
    setDeletedByKey({});
    setExpanded(false);
    setCollapsed(false);
  }, [payloadKey]);

  // Bidirectional cross-card sync: keep checkboxes aligned when another card or TasksView toggles a task.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onTasksChanged = (e: Event) => {
      const detail = (e as CustomEvent<TasksChangedEventDetail | undefined>).detail;
      if (!detail?.path) return;
      const evWs = normTaskWorkspace(detail.workspace);
      if (!evWs) return;
      const matchingKeys = latestPayloadRef.current.items
        .filter((it) => it.path === detail.path && normTaskWorkspace(it.workspace) === evWs)
        .map((it) => `${it.workspace}:${it.path}`);
      if (matchingKeys.length === 0) return;
      if (typeof detail.done === "boolean") {
        setDoneByKey((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const k of matchingKeys) {
            if (next[k] !== detail.done) {
              next[k] = detail.done!;
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
      if (detail.deleted === true) {
        setDeletedByKey((prev) => {
          const next = { ...prev };
          for (const k of matchingKeys) next[k] = true;
          return next;
        });
      }
    };
    window.addEventListener("tina:tasks-changed", onTasksChanged);
    return () => window.removeEventListener("tina:tasks-changed", onTasksChanged);
  }, []);

  const toggleTask = useCallback(
    async (item: UiTaskListItem) => {
      const key = `${item.workspace}:${item.path}`;
      if (busyRef.current.has(key) || deletedByKey[key]) return;
      busyRef.current.add(key);
      const prevDone = doneByKey[key] ?? item.done;
      const nextDone = !prevDone;

      setBusyByKey((prev) => ({ ...prev, [key]: true }));
      setDoneByKey((prev) => ({ ...prev, [key]: nextDone }));
      try {
        await saveTaskDoneToggle({
          path: item.path,
          workspace: item.workspace,
          title: item.title,
          nextDone,
        });
        onMutated?.();
      } catch (err) {
        setDoneByKey((prev) => ({ ...prev, [key]: prevDone }));
        const status = (err as { status?: number } | null)?.status;
        if (status === 404) {
          setDeletedByKey((prev) => ({ ...prev, [key]: true }));
          const resolvedWs = normTaskWorkspace(item.workspace);
          if (resolvedWs) {
            window.dispatchEvent(
              new CustomEvent<TasksChangedEventDetail>("tina:tasks-changed", {
                detail: { source: "copilot-card", path: item.path, workspace: resolvedWs, deleted: true },
              }),
            );
          }
          emitWebToast({ message: "Task no longer exists.", tone: "info" });
        } else {
          emitWebToast({ message: presentError(err).headline || "Could not update task.", tone: "error" });
        }
      } finally {
        busyRef.current.delete(key);
        setBusyByKey((prev) => ({ ...prev, [key]: false }));
      }
    },
    [deletedByKey, doneByKey, onMutated],
  );

  const doneCount = useMemo(() => {
    let n = 0;
    for (const it of payload.items) {
      const k = `${it.workspace}:${it.path}`;
      if (doneByKey[k] ?? it.done) n += 1;
    }
    return n;
  }, [doneByKey, payload.items]);

  const pct = payload.items.length > 0 ? Math.round((doneCount / payload.items.length) * 100) : 0;

  const cardLabel =
    payload.workspace && payload.workspace !== "*" && payload.workspace !== "personal"
      ? `Tasks (${payload.workspace})`
      : "Tasks";

  return (
    <section className={`${styles.card} ${ui.card} ${collapsed ? ui.cardCollapsed : ""}`} aria-label={cardLabel}>
      <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name="listChecks" size={13} />
          </span>
          <span>Tasks</span>
          {payload.workspace && payload.workspace !== "*" && (
            <span className={`${styles.badge} ${styles.badgeMuted}`}>{payload.workspace}</span>
          )}
        </span>
        <span className={styles.headerRight}>
          {payload.items.length > 0 && doneCount > 0 && (
            <span className={styles.progressWrap} aria-label={`${doneCount} of ${payload.items.length} completed`}>
              <span className={styles.progressTrack} aria-hidden="true">
                <span className={styles.progressFill} style={{ transform: `translateX(${pct - 100}%)` }} />
              </span>
            </span>
          )}
          <span className={styles.badge}>
            {payload.items.length}
            {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
          </span>
          <CardCollapseButton
            collapsed={collapsed}
            label={cardLabel}
            controlsId={bodyId}
            onToggle={() => setCollapsed((c) => !c)}
          />
        </span>
      </header>
      {!collapsed && (
        <div id={bodyId}>
          {payload.items.length === 0 ? (
            <div className={styles.empty}>
              <WebIcon name="listChecks" size={13} />
              <span>No matching tasks found.</span>
            </div>
          ) : (
            <>
              <div className={styles.list}>
                {(expanded ? payload.items : payload.items.slice(0, rowLimit)).map((item) => {
                  const key = `${item.workspace}:${item.path}`;
                  const isDone = doneByKey[key] ?? item.done;
                  const isBusy = Boolean(busyByKey[key]);
                  const isDeleted = Boolean(deletedByKey[key]);
                  const isWritableWs = resolveTaskWorkspaceTarget(item.workspace).ok;
                  const showOverdue = Boolean(item.overdue && !isDone);
                  const hasMeta = Boolean(
                    isDeleted ||
                      item.priority ||
                      item.assignee ||
                      item.due ||
                      showOverdue ||
                      (payload.workspace === "*" && item.workspace),
                  );
                  return (
                    <div
                      key={key}
                      className={`${styles.row} ${ui.rowCompact} ${ui.rowCenterCompact} ${isDeleted ? styles.rowMuted : ""}`}
                    >
                      <input
                        type="checkbox"
                        className={`${styles.checkbox} ${ui.checkboxCompact}`}
                        checked={isDone}
                        disabled={isBusy || isDeleted || !isWritableWs}
                        aria-label={`Mark "${item.title}" as ${isDone ? "open" : "done"}`}
                        onChange={() => void toggleTask(item)}
                      />
                      <div className={ui.taskRowInner}>
                        <button
                          type="button"
                          className={`${styles.linkBtn} ${ui.taskTitleBtn} ${isDone ? styles.doneText : ""}`}
                          disabled={isDeleted}
                          onClick={() => openWorkspaceEntity(item.path, item.workspace)}
                        >
                          {item.title}
                        </button>
                        {hasMeta && (
                          <div className={ui.taskInlineMeta}>
                            {isDeleted && <span className={`${styles.badge} ${styles.badgeMuted}`}>Deleted</span>}
                            {item.priority && (
                              <span className={priorityBadgeClass(item.priority)}>
                                <span className={styles.priorityDot} aria-hidden="true" />
                                <span>{item.priority}</span>
                              </span>
                            )}
                            {item.assignee && (
                              <span className={styles.metaItem}>
                                <WebIcon name="user" size={11} />
                                <span>{item.assignee}</span>
                              </span>
                            )}
                            {item.due && (
                              <span className={`${styles.metaItem} ${showOverdue ? styles.metaDanger : ""}`}>
                                <WebIcon name="clock" size={11} />
                                <span>Due {item.due}</span>
                              </span>
                            )}
                            {showOverdue && <span className={`${styles.badge} ${styles.badgeDanger}`}>Overdue</span>}
                            {payload.workspace === "*" && item.workspace && (
                              <span className={`${styles.badge} ${styles.badgeMuted}`}>{item.workspace}</span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              <CardExpandToggle
                total={payload.items.length}
                limit={rowLimit}
                expanded={expanded}
                onToggle={() => setExpanded((e) => !e)}
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}

export function MeetingTasksSyncCard({
  payload,
  onMutated,
}: {
  payload: UiMeetingActionItemsPayload | UiMeetingSyncResultPayload;
  onMutated?: () => void;
}) {
  const isChecklist =
    payload.kind === "meeting_action_items" || (payload.kind === "meeting_sync_result" && payload.dry_run);
  const candidates: UiMeetingActionCandidate[] = useMemo(() => {
    if (payload.kind === "meeting_action_items") return payload.items;
    return payload.candidates ?? [];
  }, [payload]);

  const isLinkOnlyShared =
    payload.kind === "meeting_action_items" && payload.shared && !payload.workspace_id;
  const targetWorkspace =
    payload.kind === "meeting_action_items" ? payload.workspace_id || (payload.shared ? "" : "personal") : payload.workspace;

  const [selected, setSelected] = useState<Record<string, boolean>>(() => {
    const init: Record<string, boolean> = {};
    if (!isLinkOnlyShared) {
      for (const c of candidates) {
        if (c.state === "new") init[c.id] = true;
      }
    }
    return init;
  });
  const bodyId = useId();
  const { compact } = useContext(ToolCardDensityContext);
  const rowLimit = compact ? COMPACT_VISIBLE_ROWS : DEFAULT_VISIBLE_ROWS;
  const [saving, setSaving] = useState(false);
  const [savedPaths, setSavedPaths] = useState<string[] | null>(null);
  const [rowOutcome, setRowOutcome] = useState<Record<string, "saved" | "skipped" | "processed">>({});
  const [syncSummary, setSyncSummary] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevPayloadKeyRef = useRef(payloadKey);
  const latestResetInputRef = useRef({ candidates, isLinkOnlyShared });
  latestResetInputRef.current = { candidates, isLinkOnlyShared };

  useEffect(() => {
    if (prevPayloadKeyRef.current === payloadKey) return;
    prevPayloadKeyRef.current = payloadKey;
    const { candidates: nextCandidates, isLinkOnlyShared: nextLinkOnly } = latestResetInputRef.current;
    const next: Record<string, boolean> = {};
    if (!nextLinkOnly) {
      for (const c of nextCandidates) {
        if (c.state === "new") next[c.id] = true;
      }
    }
    setSelected(next);
    setSavedPaths(null);
    setRowOutcome({});
    setSyncSummary(null);
    setExpanded(false);
    setCollapsed(false);
  }, [payloadKey]);

  const selectedIds = useMemo(
    () =>
      isLinkOnlyShared
        ? []
        : candidates.filter((c) => c.state === "new" && !rowOutcome[c.id] && selected[c.id]).map((c) => c.id),
    [candidates, isLinkOnlyShared, rowOutcome, selected],
  );

  const handleSave = useCallback(async () => {
    if (saving || isLinkOnlyShared || selectedIds.length === 0) return;
    setSaving(true);
    try {
      const slug = targetWorkspace && targetWorkspace !== "personal" ? targetWorkspace : null;
      const res = await syncSelectedMeetingTasks(payload.meeting_id, { actionItemIds: selectedIds, slug });
      const created = Array.isArray(res.created_paths) ? res.created_paths : [];
      if (created.length > 0) {
        setSavedPaths((prev) => Array.from(new Set([...(prev ?? []), ...created])));
      }
      const createdIdSet = Array.isArray(res.created_ids) ? new Set(res.created_ids) : null;
      setRowOutcome((prev) => {
        const next = { ...prev };
        for (const id of selectedIds) {
          if (createdIdSet) {
            next[id] = createdIdSet.has(id) ? "saved" : "skipped";
          } else if (res.synced === selectedIds.length && res.skipped === 0) {
            next[id] = "saved";
          } else if (res.synced === 0) {
            next[id] = "skipped";
          } else {
            next[id] = "processed";
          }
        }
        return next;
      });
      setSyncSummary(`Saved ${res.synced} task${res.synced === 1 ? "" : "s"}${res.skipped ? ` · ${res.skipped} skipped` : ""}`);
      if (res.synced > 0) {
        window.dispatchEvent(
          new CustomEvent("tina:tasks-changed", { detail: { source: "copilot-sync", meetingId: payload.meeting_id } }),
        );
        onMutated?.();
      }
    } catch (err) {
      emitWebToast({ message: presentError(err).headline || "Could not sync selected tasks.", tone: "error" });
    } finally {
      setSaving(false);
    }
  }, [isLinkOnlyShared, onMutated, payload.meeting_id, saving, selectedIds, targetWorkspace]);

  if (!isChecklist && payload.kind === "meeting_sync_result") {
    const syncLabel = `Synced tasks from ${payload.title}`;
    return (
      <section
        className={`${styles.card} ${ui.card} ${styles.cardAccentMint} ${collapsed ? ui.cardCollapsed : ""}`}
        aria-label={syncLabel}
      >
        <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
          <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
            <span className={ui.headerIconPlain} aria-hidden="true">
              <WebIcon name="check" size={13} />
            </span>
            <span className={styles.truncate}>{payload.title}</span>
          </span>
          <span className={styles.headerRight}>
            <span className={styles.badge}>
              {payload.created_count} created
              {payload.skipped ? ` · ${payload.skipped} skipped` : ""}
            </span>
            <CardCollapseButton
              collapsed={collapsed}
              label={syncLabel}
              controlsId={bodyId}
              onToggle={() => setCollapsed((c) => !c)}
            />
          </span>
        </header>
        {!collapsed && (
          <div id={bodyId}>
            {payload.created.length > 0 ? (
              <>
                <div className={styles.list}>
                  {(expanded ? payload.created : payload.created.slice(0, rowLimit)).map((c) => (
                    <div key={c.path} className={`${styles.row} ${ui.rowCompact} ${styles.rowCenter}`}>
                      <div className={styles.rowMain}>
                        <button
                          type="button"
                          className={`${styles.linkBtn} ${ui.taskTitleBtn}`}
                          onClick={() => openWorkspaceEntity(c.path, payload.workspace)}
                        >
                          {c.title || friendlyPageTitle(c.path)}
                        </button>
                      </div>
                      <WebIcon name="chevronRight" size={12} />
                    </div>
                  ))}
                </div>
                <CardExpandToggle
                  total={payload.created.length}
                  limit={rowLimit}
                  expanded={expanded}
                  onToggle={() => setExpanded((e) => !e)}
                />
              </>
            ) : (
              <div className={styles.empty}>
                <WebIcon name="check" size={13} />
                <span>All action items were already synced or skipped.</span>
              </div>
            )}
            {payload.truncated && (
              <div className={styles.footer}>
                <span>Showing first {payload.created.length} created tasks.</span>
              </div>
            )}
          </div>
        )}
      </section>
    );
  }

  const showFooter = candidates.length > 0 || (savedPaths && savedPaths.length > 0);
  const actionLabel = `Action items from ${payload.title}`;

  return (
    <section className={`${styles.card} ${ui.card} ${collapsed ? ui.cardCollapsed : ""}`} aria-label={actionLabel}>
      <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name="listChecks" size={13} />
          </span>
          <span className={styles.truncate}>{payload.title} · Action items</span>
        </span>
        <span className={styles.headerRight}>
          <span className={`${styles.badge} ${candidates.length === 0 ? styles.badgeMuted : ""}`}>
            {candidates.length}
            {payload.truncated ? "+" : ""}
          </span>
          <CardCollapseButton
            collapsed={collapsed}
            label={actionLabel}
            controlsId={bodyId}
            onToggle={() => setCollapsed((c) => !c)}
          />
        </span>
      </header>
      {!collapsed && (
        <div id={bodyId}>
          {candidates.length === 0 ? (
            <div className={styles.empty}>
              <WebIcon name="info" size={13} />
              <span>No action items available to sync.</span>
            </div>
          ) : (
            <>
              <div className={styles.list}>
                {(expanded ? candidates : candidates.slice(0, rowLimit)).map((c) => {
                  const outcome = rowOutcome[c.id];
                  const isSettled = Boolean(outcome);
                  const disabled = isLinkOnlyShared || c.state !== "new" || isSettled || saving;
                  const ts = formatMoment(c.start_ms);
                  return (
                    <div key={c.id} className={`${styles.row} ${ui.rowCompact} ${c.state !== "new" || isSettled || isLinkOnlyShared ? styles.rowMuted : ""}`}>
                      <input
                        type="checkbox"
                        className={`${styles.checkbox} ${ui.checkboxCompact}`}
                        checked={outcome === "saved" || (!isLinkOnlyShared && !isSettled && c.state === "new" && Boolean(selected[c.id]))}
                        disabled={disabled}
                        aria-label={`Select action item "${c.title}"`}
                        onChange={(e) => setSelected((prev) => ({ ...prev, [c.id]: e.target.checked }))}
                      />
                      <div className={styles.rowMain}>
                        <span className={styles.quote}>{c.title}</span>
                        {(outcome || c.state !== "new" || c.owner || c.due) && (
                          <div className={styles.rowMeta}>
                            {outcome === "saved" && <span className={styles.badge}>Saved</span>}
                            {outcome === "skipped" && (
                              <span className={`${styles.badge} ${styles.badgeMuted}`}>Skipped</span>
                            )}
                            {outcome === "processed" && (
                              <span className={`${styles.badge} ${styles.badgeMuted}`}>Processed</span>
                            )}
                            {!outcome && c.state === "exists" && (
                              <span className={`${styles.badge} ${styles.badgeMuted}`}>Already synced</span>
                            )}
                            {!outcome && c.state === "dismissed" && (
                              <span className={`${styles.badge} ${styles.badgeMuted}`}>Dismissed</span>
                            )}
                            {c.owner && (
                              <span className={styles.metaItem}>
                                <WebIcon name="user" size={11} />
                                <span>{c.owner}</span>
                              </span>
                            )}
                            {c.due && (
                              <span className={styles.metaItem}>
                                <WebIcon name="clock" size={11} />
                                <span>Due {c.due}</span>
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      {(c.segment_id || isRelativeSeekMs(c.start_ms) !== undefined) && (
                        <button
                          type="button"
                          className={styles.playBtn}
                          aria-label={`Jump to ${ts || "transcript"} for "${c.title}"`}
                          onClick={() =>
                            dispatchOpenMeeting(
                              {
                                meetingId: payload.meeting_id,
                                segmentId: c.segment_id,
                                seekMs: isRelativeSeekMs(c.start_ms),
                                autoPlay: true,
                              },
                              { userInitiated: true },
                            )
                          }
                        >
                          <WebIcon name="play" size={9} />
                          <span>{ts || "Open"}</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
              <CardExpandToggle
                total={candidates.length}
                limit={rowLimit}
                expanded={expanded}
                onToggle={() => setExpanded((e) => !e)}
              />
            </>
          )}
          {savedPaths && savedPaths.length > 0 && (
            <div className={styles.list}>
              {savedPaths.map((p) => (
                <div key={p} className={`${styles.row} ${ui.rowCompact} ${ui.rowCenterCompact}`}>
                  <div className={styles.rowMain}>
                    <button
                      type="button"
                      className={`${styles.linkBtn} ${ui.taskTitleBtn}`}
                      onClick={() => openWorkspaceEntity(p, targetWorkspace)}
                    >
                      Open {friendlyPageTitle(p)}
                    </button>
                  </div>
                  <WebIcon name="externalLink" size={11} />
                </div>
              ))}
            </div>
          )}
          {showFooter && (
            <footer className={styles.footer}>
              <span>
                {isLinkOnlyShared
                  ? "Shared link-only meetings cannot save tasks to a workspace."
                  : syncSummary ||
                    (targetWorkspace
                      ? `Target: ${targetWorkspace}${payload.kind === "meeting_action_items" ? " · duplicates skipped" : ""}`
                      : "Select tasks to save")}
              </span>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={isLinkOnlyShared || saving || selectedIds.length === 0}
                onClick={() => void handleSave()}
              >
                {saving ? "Saving…" : `Save ${selectedIds.length} selected`}
              </button>
            </footer>
          )}
        </div>
      )}
    </section>
  );
}

const VIEW_DISPLAY_LABELS: Record<UiNavigationView, string> = {
  home: "Home",
  tasks: "Tasks",
  knowledge: "Knowledge Hub",
  ask: "Ask Tina",
  meetings: "Meetings",
  routines: "Routines",
};

/** Click-only navigation shortcut card. Always displays the verified destination beneath `label`
 *  so prompt injection cannot disguise where a click will navigate. */
export function NavigationActionCard({ payload }: { payload: UiNavigationPayload }) {
  const [opened, setOpened] = useState(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevPayloadKeyRef = useRef(payloadKey);

  useEffect(() => {
    if (prevPayloadKeyRef.current === payloadKey) return;
    prevPayloadKeyRef.current = payloadKey;
    setOpened(false);
  }, [payloadKey]);

  const { destination, icon } = useMemo(() => {
    if (payload.target === "meeting" && payload.meeting_id) {
      const ts = formatMoment(payload.seek_ms);
      return {
        destination: `Meeting #${payload.meeting_id}${ts ? ` · ${ts}` : ""}`,
        icon: "video" as const,
      };
    }
    if (payload.target === "entity" && payload.path) {
      return {
        destination: payload.slug ? `${payload.slug} · ${payload.path}` : payload.path,
        icon: "fileText" as const,
      };
    }
    const v = payload.view ?? "home";
    const viewIcon =
      v === "tasks"
        ? ("listChecks" as const)
        : v === "knowledge"
          ? ("bookOpen" as const)
          : v === "meetings"
            ? ("calendar" as const)
            : v === "routines"
              ? ("clock" as const)
              : v === "ask"
                ? ("tinaAsk" as const)
                : ("externalLink" as const);
    return {
      destination: `View · ${VIEW_DISPLAY_LABELS[v] ?? v}`,
      icon: viewIcon,
    };
  }, [payload]);

  const handleOpen = useCallback(() => {
    let ok = false;
    if (payload.target === "meeting" && payload.meeting_id) {
      ok = dispatchOpenMeeting(
        {
          meetingId: payload.meeting_id,
          segmentId: payload.segment_id,
          seekMs: isRelativeSeekMs(payload.seek_ms),
          autoPlay: payload.seek_ms !== undefined,
        },
        { userInitiated: true },
      );
    } else if (payload.target === "entity" && payload.path) {
      ok = openWorkspaceEntity(payload.path, payload.slug);
    } else if (payload.target === "view" && payload.view) {
      ok = dispatchOpenView({ view: payload.view }, { userInitiated: true });
    }
    if (ok) setOpened(true);
  }, [payload]);

  return (
    <section className={`${styles.card} ${ui.card} ${styles.cardSpotlight}`} aria-label={payload.label}>
      <div className={styles.spotlightRow}>
        <span className={styles.spotlightIcon} aria-hidden="true">
          <WebIcon name={icon} size={15} />
        </span>
        <div className={styles.rowMain}>
          <span className={`${styles.spotlightTitle} ${styles.truncate}`}>{payload.label}</span>
          <div className={styles.rowMeta}>
            <span className={`${styles.monoMeta} ${styles.truncate}`}>{destination}</span>
            {payload.reason && <span className={styles.truncate}>· {payload.reason}</span>}
          </div>
        </div>
        <button
          type="button"
          className={styles.primaryBtn}
          aria-label={`${payload.label} (${destination})`}
          onClick={handleOpen}
        >
          <span>{opened ? "Opened" : "Open"}</span>
          <WebIcon name={opened ? "check" : "chevronRight"} size={12} />
        </button>
      </div>
    </section>
  );
}

export function TaskMutationCard({
  payload,
  onMutated,
}: {
  payload: UiTaskMutationPayload;
  onMutated?: () => void;
}) {
  const [done, setDone] = useState(payload.done);
  const [busy, setBusy] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const busyRef = useRef(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevPayloadKeyRef = useRef(payloadKey);
  const latestPayloadRef = useRef(payload);
  latestPayloadRef.current = payload;

  useEffect(() => {
    if (prevPayloadKeyRef.current === payloadKey) return;
    prevPayloadKeyRef.current = payloadKey;
    setDone(latestPayloadRef.current.done);
    setDeleted(false);
  }, [payloadKey]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onTasksChanged = (e: Event) => {
      const detail = (e as CustomEvent<TasksChangedEventDetail | undefined>).detail;
      const cur = latestPayloadRef.current;
      if (!detail?.path || detail.path !== cur.path) return;
      const evWs = normTaskWorkspace(detail.workspace);
      const curWs = normTaskWorkspace(cur.workspace);
      if (!evWs || !curWs || evWs !== curWs) return;
      if (typeof detail.done === "boolean") setDone(detail.done);
      if (detail.deleted === true) setDeleted(true);
    };
    window.addEventListener("tina:tasks-changed", onTasksChanged);
    return () => window.removeEventListener("tina:tasks-changed", onTasksChanged);
  }, []);

  const isWritableWs = resolveTaskWorkspaceTarget(payload.workspace).ok;

  const handleToggle = useCallback(async () => {
    if (busyRef.current || deleted || !isWritableWs) return;
    busyRef.current = true;
    const prevDone = done;
    const nextDone = !prevDone;
    setBusy(true);
    setDone(nextDone);
    try {
      await saveTaskDoneToggle({
        path: payload.path,
        workspace: payload.workspace,
        title: payload.title,
        nextDone,
      });
      onMutated?.();
    } catch (err) {
      setDone(prevDone);
      const status = (err as { status?: number } | null)?.status;
      if (status === 404) {
        setDeleted(true);
        const resolvedWs = normTaskWorkspace(payload.workspace);
        if (resolvedWs) {
          window.dispatchEvent(
            new CustomEvent<TasksChangedEventDetail>("tina:tasks-changed", {
              detail: { source: "copilot-card", path: payload.path, workspace: resolvedWs, deleted: true },
            }),
          );
        }
        emitWebToast({ message: "Task no longer exists.", tone: "info" });
      } else {
        emitWebToast({ message: presentError(err).headline || "Could not update task.", tone: "error" });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [deleted, done, isWritableWs, onMutated, payload.path, payload.title, payload.workspace]);

  const isCreated = payload.action === "created";

  return (
    <section
      className={`${styles.card} ${ui.card} ${isCreated ? styles.cardAccentMint : styles.cardAccentInfo}`}
      aria-label={`${isCreated ? "Created" : "Updated"} task ${payload.title}`}
    >
      <div className={`${ui.receiptRow} ${ui.hoverRevealRow} ${deleted ? styles.rowMuted : ""}`}>
        <input
          type="checkbox"
          className={`${styles.checkbox} ${ui.checkboxCompact}`}
          checked={done}
          disabled={busy || deleted || !isWritableWs}
          aria-label={`Mark "${payload.title}" as ${done ? "open" : "done"}`}
          onChange={() => void handleToggle()}
        />
        <div className={ui.receiptMain}>
          <span className={`${ui.receiptLead} ${isCreated ? "" : ui.receiptLeadInfo}`}>
            <WebIcon name={isCreated ? "check" : "edit"} size={11} />
            <span>{isCreated ? "Created task" : "Updated task"}</span>
          </span>
          <button
            type="button"
            className={`${styles.linkBtn} ${ui.receiptTitle} ${done ? styles.doneText : ""}`}
            disabled={deleted}
            onClick={() => openWorkspaceEntity(payload.path, payload.workspace)}
          >
            {payload.title}
          </button>
          <span className={ui.receiptMeta}>
            {deleted && <span className={`${styles.badge} ${styles.badgeMuted}`}>Deleted</span>}
            {payload.changed_fields && payload.changed_fields.length > 0 ? (
              <span className={`${styles.badge} ${styles.badgeInfo}`}>{payload.changed_fields.join(", ")}</span>
            ) : (
              <span className={isCreated ? styles.badge : `${styles.badge} ${styles.badgeInfo}`}>
                {done ? "done" : payload.status}
              </span>
            )}
            {payload.priority && (
              <span className={priorityBadgeClass(payload.priority)}>
                <span className={styles.priorityDot} aria-hidden="true" />
                <span>{payload.priority}</span>
              </span>
            )}
            {payload.assignee && (
              <span className={styles.metaItem}>
                <WebIcon name="user" size={11} />
                <span>{payload.assignee}</span>
              </span>
            )}
            {payload.due && (
              <span className={styles.metaItem}>
                <WebIcon name="clock" size={11} />
                <span>Due {payload.due}</span>
              </span>
            )}
            {payload.workspace && payload.workspace !== "personal" && (
              <span className={`${styles.badge} ${styles.badgeMuted}`}>{payload.workspace}</span>
            )}
          </span>
        </div>
        {!deleted && (
          <button
            type="button"
            className={`${styles.ghostBtn} ${ui.hoverRevealBtn}`}
            aria-label={`Open task ${payload.title}`}
            onClick={() => openWorkspaceEntity(payload.path, payload.workspace)}
          >
            <span>Open</span>
            <WebIcon name="externalLink" size={10} />
          </button>
        )}
      </div>
    </section>
  );
}

export function MeetingListCard({ payload }: { payload: UiMeetingListPayload }) {
  const bodyId = useId();
  const { compact } = useContext(ToolCardDensityContext);
  const rowLimit = compact ? COMPACT_VISIBLE_ROWS : DEFAULT_VISIBLE_ROWS;
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevKeyRef = useRef(payloadKey);
  useEffect(() => {
    if (prevKeyRef.current === payloadKey) return;
    prevKeyRef.current = payloadKey;
    setExpanded(false);
    setCollapsed(false);
  }, [payloadKey]);

  const visibleItems = expanded ? payload.items : payload.items.slice(0, rowLimit);
  const isSchedule = typeof payload.days_ahead === "number" && payload.days_ahead > 0;
  const headerLabel = isSchedule ? `Upcoming schedule (${payload.days_ahead}d)` : "Meetings";

  return (
    <section className={`${styles.card} ${ui.card} ${collapsed ? ui.cardCollapsed : ""}`} aria-label={headerLabel}>
      <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name="calendar" size={13} />
          </span>
          <span>{headerLabel}</span>
        </span>
        <span className={styles.headerRight}>
          <span className={styles.badge}>
            {payload.items.length}
            {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
          </span>
          <CardCollapseButton
            collapsed={collapsed}
            label={headerLabel}
            controlsId={bodyId}
            onToggle={() => setCollapsed((c) => !c)}
          />
        </span>
      </header>
      {!collapsed && (
        <div id={bodyId}>
          {payload.items.length === 0 ? (
            <div className={styles.empty}>
              <WebIcon name="calendar" size={13} />
              <span>{isSchedule ? `No meetings scheduled in the next ${payload.days_ahead} day(s).` : "No matching meetings found."}</span>
            </div>
          ) : (
            <>
              <div className={styles.list}>
                {visibleItems.map((m) => {
                  const tile = parseMeetingDateTile(m.scheduled_at || m.start_time);
                  const platformLabel = formatPlatformLabel(m.platform);
                  const isFailed = m.status === "failed" || m.status === "error";
                  const isProcessing =
                    m.status === "processing" || m.status === "transcribing" || m.status === "summarizing";
                  const isNeedsHelp = m.status === "needs_help";
                  const isLive =
                    m.bucket === "live" || m.status === "active" || m.status === "live" || m.status === "in_progress";
                  const isUpcoming =
                    !isFailed &&
                    !isProcessing &&
                    !isLive &&
                    (m.bucket === "today" ||
                      m.bucket === "upcoming" ||
                      m.status === "scheduled" ||
                      m.status === "upcoming" ||
                      m.status === "idle");
                  const displayTime = m.local_time || tile?.time;
                  const showStatusBadge =
                    isFailed ||
                    isLive ||
                    isProcessing ||
                    isNeedsHelp ||
                    isUpcoming ||
                    m.bucket === "ended_today" ||
                    Boolean(m.status && m.status !== "completed" && m.status !== "unknown");
                  const statusTone = isFailed
                    ? styles.badgeDanger
                    : isLive
                      ? ""
                      : isProcessing
                        ? styles.badgeInfo
                        : isUpcoming || isNeedsHelp
                          ? styles.badgeWarn
                          : styles.badgeMuted;
                  const statusText =
                    isFailed || isLive || isProcessing || isNeedsHelp
                      ? m.status.replace(/_/g, " ")
                      : m.bucket === "today"
                        ? "Today"
                        : m.bucket === "ended_today"
                          ? "Ended today"
                          : m.status.replace(/_/g, " ");
                  const hasMeta = Boolean(
                    showStatusBadge ||
                      displayTime ||
                      m.auto_join === true ||
                      platformLabel ||
                      m.workspace_id ||
                      m.shared ||
                      m.action_item_count > 0 ||
                      m.decision_count > 0,
                  );
                  return (
                    <div key={m.meeting_id} className={`${styles.row} ${ui.rowCompact} ${ui.hoverRevealRow}`}>
                      <div className={`${styles.dateTile} ${ui.dateTileCompact}`} aria-hidden="true">
                        {tile ? (
                          <>
                            <span className={`${styles.dateTileMonth} ${ui.dateTileMonthCompact}`}>{tile.month}</span>
                            <span className={`${styles.dateTileDay} ${ui.dateTileDayCompact}`}>{tile.day}</span>
                          </>
                        ) : (
                          <span className={styles.dateTileIcon}>
                            <WebIcon name="video" size={13} />
                          </span>
                        )}
                      </div>
                      <div className={styles.rowMain}>
                        <div className={ui.meetingTopLine}>
                          <button
                            type="button"
                            className={`${styles.linkBtn} ${ui.taskTitleBtn}`}
                            onClick={() => dispatchOpenMeeting({ meetingId: m.meeting_id }, { userInitiated: true })}
                          >
                            {m.title}
                          </button>
                        </div>
                        {hasMeta && (
                          <div className={styles.rowMeta}>
                            {showStatusBadge && (
                              <span className={`${styles.badge} ${statusTone}`}>
                                {isLive && <span className={styles.liveDot} aria-hidden="true" />}
                                <span>{statusText}</span>
                              </span>
                            )}
                            {displayTime && (
                              <span className={styles.metaItem}>
                                <WebIcon name="clock" size={11} />
                                <span>{displayTime}</span>
                              </span>
                            )}
                            {m.auto_join === true && (
                              <span className={`${styles.badge} ${styles.badgeInfo}`}>Auto-join</span>
                            )}
                            {platformLabel && (
                              <span className={styles.metaItem}>
                                <WebIcon name="video" size={11} />
                                <span>{platformLabel}</span>
                              </span>
                            )}
                            {m.workspace_id ? (
                              <span className={`${styles.badge} ${styles.badgeMuted}`}>{m.workspace_id}</span>
                            ) : m.shared ? (
                              <span className={`${styles.badge} ${styles.badgeMuted}`}>Shared</span>
                            ) : null}
                            {m.action_item_count > 0 && (
                              <span className={styles.metaItem}>
                                <WebIcon name="listChecks" size={11} />
                                <span>{m.action_item_count} action{m.action_item_count === 1 ? "" : "s"}</span>
                              </span>
                            )}
                            {m.decision_count > 0 && (
                              <span className={styles.metaItem}>
                                <WebIcon name="check" size={11} />
                                <span>{m.decision_count} decision{m.decision_count === 1 ? "" : "s"}</span>
                              </span>
                            )}
                          </div>
                        )}
                        {m.summary_preview && (
                          <p className={ui.meetingSummaryClamp} title={m.summary_preview}>
                            {m.summary_preview}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        className={`${styles.ghostBtn} ${ui.hoverRevealBtn}`}
                        aria-label={`Open meeting ${m.title}`}
                        onClick={() => dispatchOpenMeeting({ meetingId: m.meeting_id }, { userInitiated: true })}
                      >
                        <span>Open</span>
                        <WebIcon name="externalLink" size={10} />
                      </button>
                    </div>
                  );
                })}
              </div>
              <CardExpandToggle
                total={payload.items.length}
                limit={rowLimit}
                expanded={expanded}
                onToggle={() => setExpanded((e) => !e)}
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}

export function EntityGraphCard({
  payload,
}: {
  payload: UiEntityListPayload | UiBacklinkListPayload;
}) {
  const bodyId = useId();
  const { compact } = useContext(ToolCardDensityContext);
  const rowLimit = compact ? COMPACT_VISIBLE_ROWS : DEFAULT_VISIBLE_ROWS;
  const chipLimit = compact ? COMPACT_VISIBLE_CHIPS : DEFAULT_VISIBLE_CHIPS;
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevKeyRef = useRef(payloadKey);
  useEffect(() => {
    if (prevKeyRef.current === payloadKey) return;
    prevKeyRef.current = payloadKey;
    setExpanded(false);
    setCollapsed(false);
  }, [payloadKey]);

  if (payload.kind === "backlink_list") {
    const visibleBacklinks = expanded ? payload.items : payload.items.slice(0, rowLimit);
    const label = `Backlinks to ${payload.target}`;
    return (
      <section className={`${styles.card} ${ui.card} ${collapsed ? ui.cardCollapsed : ""}`} aria-label={label}>
        <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
          <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
            <span className={ui.headerIconPlain} aria-hidden="true">
              <WebIcon name="link" size={13} />
            </span>
            <span className={styles.truncate}>Backlinks · {payload.target}</span>
            {payload.workspace && payload.workspace !== "*" && (
              <span className={`${styles.badge} ${styles.badgeMuted}`}>{payload.workspace}</span>
            )}
          </span>
          <span className={styles.headerRight}>
            <span className={styles.badge}>
              {payload.items.length}
              {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
            </span>
            <CardCollapseButton
              collapsed={collapsed}
              label={label}
              controlsId={bodyId}
              onToggle={() => setCollapsed((c) => !c)}
            />
          </span>
        </header>
        {!collapsed && (
          <div id={bodyId}>
            {payload.items.length === 0 ? (
              <div className={styles.empty}>
                <WebIcon name="link" size={13} />
                <span>No backlinks found.</span>
              </div>
            ) : (
              <>
                <div className={styles.list}>
                  {visibleBacklinks.map((item) => (
                    <div key={`${item.workspace}:${item.path}`} className={`${styles.row} ${ui.rowCompact}`}>
                      <span className={ui.headerIconPlainMuted} aria-hidden="true">
                        <WebIcon name="fileText" size={13} />
                      </span>
                      <div className={styles.rowMain}>
                        <button
                          type="button"
                          className={`${styles.linkBtn} ${ui.taskTitleBtn}`}
                          onClick={() => openWorkspaceEntity(item.path, item.workspace)}
                        >
                          {item.title}
                        </button>
                        <div className={styles.rowMeta}>
                          <span className={`${styles.monoMeta} ${styles.truncate}`}>{item.path}</span>
                          {payload.workspace === "*" && item.workspace && (
                            <span className={`${styles.badge} ${styles.badgeMuted}`}>{item.workspace}</span>
                          )}
                          {item.links.slice(0, 3).map((lk) => (
                            <span key={lk} className={styles.badge}>
                              {lk}
                            </span>
                          ))}
                        </div>
                        {item.snippet && (
                          <p className={ui.meetingSummaryClamp} title={item.snippet}>
                            {item.snippet}
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                <CardExpandToggle
                  total={payload.items.length}
                  limit={rowLimit}
                  expanded={expanded}
                  onToggle={() => setExpanded((e) => !e)}
                />
              </>
            )}
          </div>
        )}
      </section>
    );
  }

  const countEntries = Object.entries(payload.counts_by_type).slice(0, 8);
  const visibleEntities = expanded ? payload.items : payload.items.slice(0, chipLimit);
  const entitiesHeading = payload.entity_type ? `Entities · ${payload.entity_type}` : "Entities";
  const entitiesAriaLabel = payload.entity_type
    ? `Knowledge entities (${payload.entity_type})`
    : payload.workspace && payload.workspace !== "*" && payload.workspace !== "personal"
      ? `Knowledge entities (${payload.workspace})`
      : "Knowledge entities";
  return (
    <section
      className={`${styles.card} ${ui.card} ${collapsed ? ui.cardCollapsed : ""}`}
      aria-label={entitiesAriaLabel}
    >
      <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name="layers" size={13} />
          </span>
          <span>{entitiesHeading}</span>
          {payload.workspace && payload.workspace !== "*" && (
            <span className={`${styles.badge} ${styles.badgeMuted}`}>{payload.workspace}</span>
          )}
        </span>
        <span className={styles.headerRight}>
          <span className={styles.badge}>
            {payload.items.length}
            {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
          </span>
          <CardCollapseButton
            collapsed={collapsed}
            label={entitiesHeading}
            controlsId={bodyId}
            onToggle={() => setCollapsed((c) => !c)}
          />
        </span>
      </header>
      {!collapsed && (
        <div id={bodyId}>
          {countEntries.length > 0 && (
            <div className={styles.chipRow}>
              {countEntries.map(([t, c]) => {
                const vis = entityVisual(t);
                return (
                  <span key={t} className={`${styles.badge} ${vis.toneClass}`}>
                    <WebIcon name={vis.icon} size={10} />
                    <span>{t} · {c}</span>
                  </span>
                );
              })}
            </div>
          )}
          {payload.items.length === 0 ? (
            <div className={styles.empty}>
              <WebIcon name="layers" size={13} />
              <span>No matching entities found.</span>
            </div>
          ) : (
            <>
              <div className={styles.entityGrid}>
                {visibleEntities.map((item) => {
                  const vis = entityVisual(item.type);
                  return (
                    <div key={`${item.workspace}:${item.path}`} className={styles.entityChip}>
                      <span className={`${styles.entityIconDot} ${vis.toneClass}`} aria-hidden="true">
                        <WebIcon name={vis.icon} size={11} />
                      </span>
                      <button
                        type="button"
                        className={styles.entityBtn}
                        title={`${item.title} (${item.type}${item.workspace ? ` · ${item.workspace}` : ""})`}
                        onClick={() => openWorkspaceEntity(item.path, item.workspace)}
                      >
                        {item.title}
                      </button>
                      {payload.workspace === "*" && item.workspace && (
                        <span className={styles.entitySub}>{item.workspace}</span>
                      )}
                    </div>
                  );
                })}
              </div>
              <CardExpandToggle
                total={payload.items.length}
                limit={chipLimit}
                expanded={expanded}
                onToggle={() => setExpanded((e) => !e)}
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}

function formatRoutineNextRun(ts: number | undefined, timezone?: string): string | null {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return null;
  const ms = ts >= EPOCH_MS_THRESHOLD ? ts : ts * 1000;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      ...(timezone ? { timeZone: timezone } : {}),
    }).format(d);
  } catch {
    return d.toISOString().slice(0, 16).replace("T", " ");
  }
}

export function RoutineListCard({
  payload,
  onMutated,
}: {
  payload: UiRoutineListPayload;
  onMutated?: () => void;
}) {
  const bodyId = useId();
  const { compact } = useContext(ToolCardDensityContext);
  const rowLimit = compact ? COMPACT_VISIBLE_ROWS : DEFAULT_VISIBLE_ROWS;
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [enabledById, setEnabledById] = useState<Record<string, boolean>>({});
  const [busyById, setBusyById] = useState<Record<string, boolean>>({});
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevKeyRef = useRef(payloadKey);
  useEffect(() => {
    if (prevKeyRef.current === payloadKey) return;
    prevKeyRef.current = payloadKey;
    setExpanded(false);
    setCollapsed(false);
    setEnabledById({});
  }, [payloadKey]);

  const toggleRoutine = useCallback(
    async (item: UiRoutineListItem) => {
      if (item.editable === false || busyById[item.id]) return;
      const cur = enabledById[item.id] ?? item.enabled;
      const next = !cur;
      setBusyById((prev) => ({ ...prev, [item.id]: true }));
      setEnabledById((prev) => ({ ...prev, [item.id]: next }));
      try {
        await setRoutineEnabled(item.id || item.routine_name || "", next);
        emitWebToast(next ? `Enabled routine "${item.name}".` : `Paused routine "${item.name}".`);
        onMutated?.();
      } catch (err) {
        setEnabledById((prev) => ({ ...prev, [item.id]: cur }));
        emitWebToast({ message: presentError(err).headline || "Could not update routine.", tone: "error" });
      } finally {
        setBusyById((prev) => ({ ...prev, [item.id]: false }));
      }
    },
    [busyById, enabledById, onMutated],
  );

  const visible = expanded ? payload.items : payload.items.slice(0, rowLimit);
  return (
    <section className={`${styles.card} ${ui.card} ${collapsed ? ui.cardCollapsed : ""}`} aria-label="Routines">
      <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name="clock" size={13} />
          </span>
          <span>Routines</span>
        </span>
        <span className={styles.headerRight}>
          <span className={styles.badge}>
            {payload.items.length}
            {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
          </span>
          <CardCollapseButton
            collapsed={collapsed}
            label="Routines"
            controlsId={bodyId}
            onToggle={() => setCollapsed((c) => !c)}
          />
        </span>
      </header>
      {!collapsed && (
        <div id={bodyId}>
          {payload.items.length === 0 ? (
            <div className={styles.empty}>
              <WebIcon name="clock" size={13} />
              <span>No scheduled routines found.</span>
            </div>
          ) : (
            <>
              <div className={styles.list}>
                {visible.map((item) => {
                  const isEnabled = enabledById[item.id] ?? item.enabled;
                  const isEditable = item.editable !== false;
                  const isBusy = Boolean(busyById[item.id]);
                  const nextRunLabel = isEnabled ? formatRoutineNextRun(item.next_run, item.timezone) : null;
                  return (
                    <div key={item.id} className={`${styles.row} ${ui.rowCompact} ${ui.rowCenterCompact}`}>
                      {isEditable ? (
                        <input
                          type="checkbox"
                          className={`${styles.checkbox} ${ui.checkboxCompact}`}
                          checked={isEnabled}
                          disabled={isBusy}
                          aria-label={`${isEnabled ? "Pause" : "Enable"} routine "${item.name}"`}
                          onChange={() => void toggleRoutine(item)}
                        />
                      ) : (
                        <span
                          className={styles.rowReadOnlyIcon}
                          title="Managed by scheduler — cannot toggle from chat"
                          aria-hidden="true"
                        >
                          <WebIcon name="clock" size={12} />
                        </span>
                      )}
                      <div className={ui.taskRowInner}>
                        <div className={ui.routineMain}>
                          <div className={`${styles.rowTitle} ${ui.taskTitleBtn}`}>{item.name}</div>
                          {item.prompt && (
                            <p className={ui.meetingSummaryClamp} title={item.prompt}>
                              {item.prompt}
                            </p>
                          )}
                        </div>
                        <div className={ui.taskInlineMeta}>
                          <span className={`${styles.badge} ${isEnabled ? styles.badgeSuccess : styles.badgeMuted}`}>
                            {isEnabled ? "Active" : "Paused"}
                          </span>
                          {item.cron && (
                            <span className={styles.metaItem}>
                              <WebIcon name="clock" size={11} />
                              <span>
                                {item.cron} · {item.timezone}
                              </span>
                            </span>
                          )}
                          {nextRunLabel && (
                            <span className={styles.metaItem}>
                              <WebIcon name="calendar" size={11} />
                              <span>Next {nextRunLabel}</span>
                            </span>
                          )}
                          {item.workspace && <span className={`${styles.badge} ${styles.badgeMuted}`}>{item.workspace}</span>}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
              <CardExpandToggle
                total={payload.items.length}
                limit={rowLimit}
                expanded={expanded}
                onToggle={() => setExpanded((e) => !e)}
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}

export function RoutineMutationCard({ payload }: { payload: UiRoutineMutationPayload }) {
  const actionLabel =
    payload.action === "created"
      ? "Routine scheduled"
      : payload.action === "deleted"
        ? "Routine deleted"
        : payload.enabled
          ? "Routine updated"
          : "Routine paused";
  const badgeClass =
    payload.action === "deleted"
      ? styles.badgeDanger
      : payload.enabled
        ? styles.badgeSuccess
        : styles.badgeMuted;
  const leadClass =
    payload.action === "deleted"
      ? `${ui.receiptLead} ${ui.receiptLeadDanger}`
      : payload.enabled
        ? ui.receiptLead
        : `${ui.receiptLead} ${ui.receiptLeadMuted}`;
  return (
    <section
      className={`${styles.card} ${ui.card} ${payload.action === "deleted" ? "" : payload.enabled ? styles.cardAccentMint : styles.cardAccentInfo}`}
      aria-label={actionLabel}
    >
      <div className={ui.receiptRow}>
        <div className={ui.receiptMain}>
          <span className={leadClass}>
            <WebIcon name={payload.action === "deleted" ? "trash" : "clock"} size={11} />
            <span>{actionLabel}</span>
          </span>
          <span className={`${styles.rowTitle} ${ui.receiptTitle}`}>{payload.name}</span>
          <span className={ui.receiptMeta}>
            <span className={`${styles.badge} ${badgeClass}`}>
              {payload.action === "deleted" ? "Removed" : payload.enabled ? "Active" : "Paused"}
            </span>
            {payload.cron && (
              <span className={styles.metaItem}>
                <WebIcon name="clock" size={11} />
                <span>
                  {payload.cron}
                  {payload.timezone ? ` · ${payload.timezone}` : ""}
                </span>
              </span>
            )}
          </span>
          {payload.prompt && (
            <p className={`${ui.meetingSummaryClamp} ${ui.receiptPrompt}`} title={payload.prompt}>
              {payload.prompt}
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

const SKELETON_TOOL_META: Record<string, { icon: WebIconName; label: string }> = {
  list_tasks: { icon: "listChecks", label: "Loading tasks…" },
  create_task: { icon: "check", label: "Creating task…" },
  update_task: { icon: "edit", label: "Updating task…" },
  list_meetings: { icon: "calendar", label: "Loading meetings…" },
  list_upcoming_schedule: { icon: "calendar", label: "Loading upcoming schedule…" },
  list_routines: { icon: "clock", label: "Loading routines…" },
  create_routine: { icon: "clock", label: "Scheduling routine…" },
  update_routine: { icon: "edit", label: "Updating routine…" },
  delete_routine: { icon: "trash", label: "Deleting routine…" },
  get_transcript_window: { icon: "video", label: "Loading transcript…" },
  search_transcript: { icon: "search", label: "Searching transcript…" },
  get_meeting_summary: { icon: "listChecks", label: "Loading action items…" },
  sync_meeting_tasks: { icon: "refresh", label: "Syncing meeting tasks…" },
  list_entities: { icon: "layers", label: "Loading entities…" },
  get_backlinks: { icon: "link", label: "Finding backlinks…" },
  open_ui: { icon: "externalLink", label: "Preparing shortcut…" },
  render_kpi: { icon: "chart", label: "Building KPI summary…" },
  render_table: { icon: "list", label: "Building comparison table…" },
  render_chart: { icon: "chart", label: "Rendering chart…" },
  ask_user: { icon: "info", label: "Preparing choices…" },
};

/** Compact shimmer skeleton rendered while an allowlisted GenUI tool step is still running. */
export function ToolCardSkeleton({ tool }: { tool: string }) {
  const meta = SKELETON_TOOL_META[tool];
  if (!meta) return null;
  return (
    <section className={`${styles.card} ${ui.card}`} role="status" aria-label={meta.label}>
      <header className={`${styles.header} ${ui.header}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name={meta.icon} size={13} />
          </span>
          <span>{meta.label}</span>
        </span>
      </header>
      <div className={styles.skeletonBody} aria-hidden="true">
        <div className={`${styles.skeletonLine} ${styles.skeletonLineWide}`} />
        <div className={`${styles.skeletonLine} ${styles.skeletonLineMid}`} />
      </div>
    </section>
  );
}

export function renderToolUiPayload(
  payload: ToolUiPayload,
  key: string,
  opts?: { onMutated?: () => void },
) {
  switch (payload.kind) {
    case "transcript_window":
    case "transcript_hits":
      return <TranscriptExcerptCard key={key} payload={payload} />;
    case "task_list":
      return <TaskListCard key={key} payload={payload} onMutated={opts?.onMutated} />;
    case "task_mutation":
      return <TaskMutationCard key={key} payload={payload} onMutated={opts?.onMutated} />;
    case "meeting_list":
      return <MeetingListCard key={key} payload={payload} />;
    case "routine_list":
      return <RoutineListCard key={key} payload={payload} onMutated={opts?.onMutated} />;
    case "routine_mutation":
      return <RoutineMutationCard key={key} payload={payload} />;
    case "meeting_action_items":
    case "meeting_sync_result":
      return <MeetingTasksSyncCard key={key} payload={payload} onMutated={opts?.onMutated} />;
    case "entity_list":
    case "backlink_list":
      return <EntityGraphCard key={key} payload={payload} />;
    case "ui_navigation":
      return <NavigationActionCard key={key} payload={payload} />;
    case "viz_kpi":
      return <KpiGridCard key={key} payload={payload} />;
    case "viz_table":
      return <ComparisonTableCard key={key} payload={payload} />;
    case "viz_chart":
      return <ChartCard key={key} payload={payload} />;
    case "hitl_question":
      return <HitlQuestionCard key={key} payload={payload} />;
    default:
      return null;
  }
}
