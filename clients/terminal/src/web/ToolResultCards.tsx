"use client";
/** ToolResultCards — Interactive GenUI cards rendered from validated `ToolUiPayload` projections:
 *  1. `TranscriptExcerptCard` — speaker segments & hits with click-to-jump/play audio.
 *  2. `TaskListCard` — task checklist with direct optimistic Done toggle via `workspaceApi`.
 *  3. `MeetingTasksSyncCard` — selective action-item sync checklist & post-sync result summary. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  UiTaskListItem,
  UiTaskListPayload,
  UiTaskMutationPayload,
  UiTranscriptHitsPayload,
  UiTranscriptWindowPayload,
} from "../surfaces/chatMeta";
import {
  readWorkspaceDocument,
  saveWorkspaceDocument,
  syncSelectedMeetingTasks,
} from "../surfaces/workspaceApi";
import { friendlyPageTitle, patchFrontmatterField } from "./knowledgeFriendly";
import { WebIcon } from "./Icons";
import { emitWebToast } from "./lucian/webToast";
import styles from "./ToolResultCards.module.css";

const EPOCH_MS_THRESHOLD = 1_000_000_000_000;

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
  const slug = workspace && workspace !== "personal" && workspace !== "*" ? workspace : undefined;
  const ev = new CustomEvent(OPEN_ENTITY_EVENT, {
    detail: { path, ...(slug ? { slug } : {}) },
    cancelable: true,
  });
  return window.dispatchEvent(ev);
}

interface TasksChangedEventDetail {
  source?: string;
  path?: string;
  workspace?: string;
  done?: boolean;
  deleted?: boolean;
  meetingId?: number;
}

function normTaskWorkspace(ws?: string): string {
  const s = (ws || "").trim();
  return !s || s === "*" ? "personal" : s;
}

async function saveTaskDoneToggle(opts: {
  path: string;
  workspace?: string;
  title: string;
  nextDone: boolean;
}): Promise<void> {
  const nextStatus = opts.nextDone ? "done" : "open";
  const normWs = normTaskWorkspace(opts.workspace);
  const slug = normWs !== "personal" ? normWs : undefined;
  const doc = await readWorkspaceDocument(opts.path, slug ? { slug } : undefined);
  if (doc.writable === false) {
    throw new Error("This workspace is read-only.");
  }
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  let updated = patchFrontmatterField(doc.content, "status", nextStatus);
  updated = patchFrontmatterField(updated, "state", nextStatus);
  updated = patchFrontmatterField(updated, "updated", nowIso);
  if (updated === doc.content) {
    throw new Error("Task file is missing valid frontmatter.");
  }
  await saveWorkspaceDocument({
    path: opts.path,
    content: updated,
    expected_sha256: doc.sha256 ?? null,
    ...(slug ? { slug } : {}),
    commit: true,
    commit_message: `${opts.nextDone ? "Complete" : "Reopen"} task: ${opts.title.slice(0, 60)}`,
  });
  window.dispatchEvent(
    new CustomEvent<TasksChangedEventDetail>("tina:tasks-changed", {
      detail: {
        source: "copilot-card",
        path: opts.path,
        workspace: normWs,
        done: opts.nextDone,
      },
    }),
  );
}

function formatMeetingStamp(iso?: string): string {
  if (!iso) return "";
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return iso.slice(0, 16);
    return dt.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso.slice(0, 16);
  }
}

function isRelativeSeekMs(ms?: number): number | undefined {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > EPOCH_MS_THRESHOLD) {
    return undefined;
  }
  return ms;
}

export function TranscriptExcerptCard({
  payload,
}: {
  payload: UiTranscriptWindowPayload | UiTranscriptHitsPayload;
}) {
  const isWindow = payload.kind === "transcript_window";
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

  const headerText = isWindow
    ? payload.title
    : payload.query
      ? `Transcript matches · “${payload.query}”`
      : "Transcript matches";

  return (
    <section className={styles.card} aria-label={headerText}>
      <header className={styles.header}>
        <span className={styles.headerTitle}>
          <WebIcon name={isWindow ? "video" : "search"} size={13} />
          <span className={styles.truncate}>{headerText}</span>
        </span>
        <span className={styles.badge}>
          {rows.length}
          {payload.truncated ? "+" : ""}
        </span>
      </header>
      <div className={styles.list}>
        {rows.map((row) => {
          const ts = formatMoment(row.startMs);
          return (
            <div key={row.key} className={styles.row}>
              <div className={styles.rowMain}>
                <div className={styles.rowMeta}>
                  {row.meetingTitle && <span className={styles.truncate}>{row.meetingTitle}</span>}
                  {row.speaker && <span className={styles.speaker}>{row.speaker}</span>}
                  {ts && <span>{ts}</span>}
                </div>
                <p className={styles.quote}>{row.text}</p>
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
                <WebIcon name="play" size={10} />
                <span>Play</span>
              </button>
            </div>
          );
        })}
      </div>
      {payload.truncated && (
        <div className={styles.footer}>
          <span>Showing first {rows.length} excerpts (more available in meeting transcript).</span>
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
  const [deletedByKey, setDeletedByKey] = useState<Record<string, boolean>>({});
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
  }, [payloadKey]);

  // Bidirectional cross-card sync: keep checkboxes aligned when another card or TasksView toggles a task.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onTasksChanged = (e: Event) => {
      const detail = (e as CustomEvent<TasksChangedEventDetail | undefined>).detail;
      if (!detail?.path) return;
      const evWs = normTaskWorkspace(detail.workspace);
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
          window.dispatchEvent(
            new CustomEvent<TasksChangedEventDetail>("tina:tasks-changed", {
              detail: { source: "copilot-card", path: item.path, workspace: normTaskWorkspace(item.workspace), deleted: true },
            }),
          );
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

  return (
    <section className={styles.card} aria-label="Tasks">
      <header className={styles.header}>
        <span className={styles.headerTitle}>
          <WebIcon name="listChecks" size={13} />
          <span>Tasks</span>
          {payload.workspace && payload.workspace !== "*" && (
            <span className={`${styles.badge} ${styles.badgeMuted}`}>{payload.workspace}</span>
          )}
        </span>
        <span className={styles.badge}>
          {payload.items.length}
          {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
        </span>
      </header>
      {payload.items.length === 0 ? (
        <div className={styles.empty}>No matching tasks found.</div>
      ) : (
        <div className={styles.list}>
          {payload.items.map((item) => {
            const key = `${item.workspace}:${item.path}`;
            const isDone = doneByKey[key] ?? item.done;
            const isBusy = Boolean(busyByKey[key]);
            const isDeleted = Boolean(deletedByKey[key]);
            return (
              <div key={key} className={`${styles.row} ${isDeleted ? styles.rowMuted : ""}`}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={isDone}
                  disabled={isBusy || isDeleted}
                  aria-label={`Mark "${item.title}" as ${isDone ? "open" : "done"}`}
                  onChange={() => void toggleTask(item)}
                />
                <div className={styles.rowMain}>
                  <button
                    type="button"
                    className={`${styles.linkBtn} ${isDone ? styles.doneText : ""}`}
                    disabled={isDeleted}
                    onClick={() => openWorkspaceEntity(item.path, item.workspace)}
                  >
                    {item.title}
                  </button>
                  <div className={styles.rowMeta}>
                    {isDeleted && <span className={`${styles.badge} ${styles.badgeMuted}`}>Deleted</span>}
                    {item.priority && (
                      <span
                        className={`${styles.badge} ${
                          item.priority === "high" || item.priority === "urgent"
                            ? styles.badgeDanger
                            : item.priority === "medium"
                              ? styles.badgeWarn
                              : styles.badgeMuted
                        }`}
                      >
                        {item.priority}
                      </span>
                    )}
                    {item.assignee && <span>{item.assignee}</span>}
                    {item.due && <span>Due {item.due}</span>}
                    {item.overdue && !isDone && <span className={`${styles.badge} ${styles.badgeDanger}`}>Overdue</span>}
                    {payload.workspace === "*" && item.workspace && (
                      <span className={`${styles.badge} ${styles.badgeMuted}`}>{item.workspace}</span>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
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
  const [saving, setSaving] = useState(false);
  const [savedPaths, setSavedPaths] = useState<string[] | null>(null);
  const [rowOutcome, setRowOutcome] = useState<Record<string, "saved" | "skipped" | "processed">>({});
  const [syncSummary, setSyncSummary] = useState<string | null>(null);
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
    return (
      <section className={styles.card} aria-label={`Synced tasks from ${payload.title}`}>
        <header className={styles.header}>
          <span className={styles.headerTitle}>
            <WebIcon name="check" size={13} />
            <span className={styles.truncate}>{payload.title}</span>
          </span>
          <span className={styles.badge}>
            {payload.created_count} created
            {payload.skipped ? ` · ${payload.skipped} skipped` : ""}
          </span>
        </header>
        {payload.created.length > 0 ? (
          <div className={styles.list}>
            {payload.created.map((c) => (
              <div key={c.path} className={styles.row}>
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => openWorkspaceEntity(c.path, payload.workspace)}
                >
                  {c.title || friendlyPageTitle(c.path)}
                </button>
              </div>
            ))}
          </div>
        ) : (
          <div className={styles.empty}>All action items were already synced or skipped.</div>
        )}
        {payload.truncated && (
          <div className={styles.footer}>
            <span>Showing first {payload.created.length} created tasks.</span>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className={styles.card} aria-label={`Action items from ${payload.title}`}>
      <header className={styles.header}>
        <span className={styles.headerTitle}>
          <WebIcon name="refresh" size={13} />
          <span className={styles.truncate}>{payload.title} · Action items</span>
        </span>
        <span className={styles.badge}>
          {candidates.length}
          {payload.truncated ? "+" : ""}
        </span>
      </header>
      {candidates.length === 0 ? (
        <div className={styles.empty}>No action items available to sync.</div>
      ) : (
        <div className={styles.list}>
          {candidates.map((c) => {
            const outcome = rowOutcome[c.id];
            const isSettled = Boolean(outcome);
            const disabled = isLinkOnlyShared || c.state !== "new" || isSettled || saving;
            const ts = formatMoment(c.start_ms);
            return (
              <div key={c.id} className={`${styles.row} ${c.state !== "new" || isSettled || isLinkOnlyShared ? styles.rowMuted : ""}`}>
                <input
                  type="checkbox"
                  className={styles.checkbox}
                  checked={outcome === "saved" || (!isLinkOnlyShared && !isSettled && c.state === "new" && Boolean(selected[c.id]))}
                  disabled={disabled}
                  aria-label={`Select action item "${c.title}"`}
                  onChange={(e) => setSelected((prev) => ({ ...prev, [c.id]: e.target.checked }))}
                />
                <div className={styles.rowMain}>
                  <span className={styles.quote}>{c.title}</span>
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
                    {c.owner && <span>{c.owner}</span>}
                    {c.due && <span>Due {c.due}</span>}
                  </div>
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
                    <WebIcon name="play" size={10} />
                    <span>{ts || "Open"}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
      {savedPaths && savedPaths.length > 0 && (
        <div className={styles.list}>
          {savedPaths.map((p) => (
            <div key={p} className={styles.row}>
              <button type="button" className={styles.linkBtn} onClick={() => openWorkspaceEntity(p, targetWorkspace)}>
                Open {friendlyPageTitle(p)}
              </button>
            </div>
          ))}
        </div>
      )}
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
    </section>
  );
}

const VIEW_DISPLAY_LABELS: Record<UiNavigationView, string> = {
  home: "Home",
  tasks: "Tasks",
  knowledge: "Knowledge Hub",
  ask: "Ask Tina",
  meetings: "Meetings",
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
    <section className={styles.card} aria-label={payload.label}>
      <div className={styles.row} style={{ alignItems: "center" }}>
        <div className={styles.rowMain}>
          <span className={styles.headerTitle}>
            <WebIcon name={icon} size={13} />
            <span className={styles.truncate}>{payload.label}</span>
          </span>
          <div className={styles.rowMeta}>
            <span className={styles.truncate}>{destination}</span>
            {payload.reason && <span className={styles.truncate}>· {payload.reason}</span>}
          </div>
        </div>
        <button
          type="button"
          className={styles.primaryBtn}
          aria-label={`${payload.label} (${destination})`}
          onClick={handleOpen}
        >
          {opened ? "Opened" : "Open"}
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
      if (normTaskWorkspace(detail.workspace) !== normTaskWorkspace(cur.workspace)) return;
      if (typeof detail.done === "boolean") setDone(detail.done);
      if (detail.deleted === true) setDeleted(true);
    };
    window.addEventListener("tina:tasks-changed", onTasksChanged);
    return () => window.removeEventListener("tina:tasks-changed", onTasksChanged);
  }, []);

  const handleToggle = useCallback(async () => {
    if (busyRef.current || deleted) return;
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
        window.dispatchEvent(
          new CustomEvent<TasksChangedEventDetail>("tina:tasks-changed", {
            detail: { source: "copilot-card", path: payload.path, workspace: normTaskWorkspace(payload.workspace), deleted: true },
          }),
        );
        emitWebToast({ message: "Task no longer exists.", tone: "info" });
      } else {
        emitWebToast({ message: presentError(err).headline || "Could not update task.", tone: "error" });
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [deleted, done, onMutated, payload.path, payload.title, payload.workspace]);

  return (
    <section className={styles.card} aria-label={`${payload.action === "created" ? "Created" : "Updated"} task ${payload.title}`}>
      <header className={styles.header}>
        <span className={styles.headerTitle}>
          <WebIcon name="check" size={13} />
          <span>{payload.action === "created" ? "Created task" : "Updated task"}</span>
          {payload.workspace && payload.workspace !== "personal" && (
            <span className={`${styles.badge} ${styles.badgeMuted}`}>{payload.workspace}</span>
          )}
        </span>
        {payload.changed_fields && payload.changed_fields.length > 0 ? (
          <span className={`${styles.badge} ${styles.badgeMuted}`}>
            {payload.changed_fields.join(", ")}
          </span>
        ) : (
          <span className={styles.badge}>{done ? "done" : payload.status}</span>
        )}
      </header>
      <div className={`${styles.row} ${deleted ? styles.rowMuted : ""}`}>
        <input
          type="checkbox"
          className={styles.checkbox}
          checked={done}
          disabled={busy || deleted}
          aria-label={`Mark "${payload.title}" as ${done ? "open" : "done"}`}
          onChange={() => void handleToggle()}
        />
        <div className={styles.rowMain}>
          <button
            type="button"
            className={`${styles.linkBtn} ${done ? styles.doneText : ""}`}
            disabled={deleted}
            onClick={() => openWorkspaceEntity(payload.path, payload.workspace)}
          >
            {payload.title}
          </button>
          <div className={styles.rowMeta}>
            {deleted && <span className={`${styles.badge} ${styles.badgeMuted}`}>Deleted</span>}
            {payload.priority && (
              <span
                className={`${styles.badge} ${
                  payload.priority === "high" || payload.priority === "urgent"
                    ? styles.badgeDanger
                    : payload.priority === "medium"
                      ? styles.badgeWarn
                      : styles.badgeMuted
                }`}
              >
                {payload.priority}
              </span>
            )}
            {payload.assignee && <span>{payload.assignee}</span>}
            {payload.due && <span>Due {payload.due}</span>}
          </div>
        </div>
      </div>
    </section>
  );
}

export function MeetingListCard({ payload }: { payload: UiMeetingListPayload }) {
  return (
    <section className={styles.card} aria-label="Meetings">
      <header className={styles.header}>
        <span className={styles.headerTitle}>
          <WebIcon name="calendar" size={13} />
          <span>Meetings</span>
        </span>
        <span className={styles.badge}>
          {payload.items.length}
          {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
        </span>
      </header>
      {payload.items.length === 0 ? (
        <div className={styles.empty}>No matching meetings found.</div>
      ) : (
        <div className={styles.list}>
          {payload.items.map((m) => {
            const stamp = formatMeetingStamp(m.scheduled_at || m.start_time);
            const isLive = m.status === "active" || m.status === "live" || m.status === "in_progress";
            const isUpcoming = m.status === "scheduled" || m.status === "upcoming" || m.status === "idle";
            return (
              <div key={m.meeting_id} className={styles.row}>
                <div className={styles.rowMain}>
                  <button
                    type="button"
                    className={styles.linkBtn}
                    onClick={() => dispatchOpenMeeting({ meetingId: m.meeting_id }, { userInitiated: true })}
                  >
                    {m.title}
                  </button>
                  <div className={styles.rowMeta}>
                    <span
                      className={`${styles.badge} ${
                        isLive ? "" : isUpcoming ? styles.badgeWarn : styles.badgeMuted
                      }`}
                    >
                      {m.status.replace(/_/g, " ")}
                    </span>
                    {stamp && <span>{stamp}</span>}
                    {m.workspace_id ? (
                      <span className={`${styles.badge} ${styles.badgeMuted}`}>{m.workspace_id}</span>
                    ) : m.shared ? (
                      <span className={`${styles.badge} ${styles.badgeMuted}`}>Shared</span>
                    ) : null}
                    {m.action_item_count > 0 && (
                      <span>{m.action_item_count} action{m.action_item_count === 1 ? "" : "s"}</span>
                    )}
                    {m.decision_count > 0 && (
                      <span>{m.decision_count} decision{m.decision_count === 1 ? "" : "s"}</span>
                    )}
                  </div>
                  {m.summary_preview && <p className={styles.quote}>{m.summary_preview}</p>}
                </div>
                <button
                  type="button"
                  className={styles.playBtn}
                  aria-label={`Open meeting ${m.title}`}
                  onClick={() => dispatchOpenMeeting({ meetingId: m.meeting_id }, { userInitiated: true })}
                >
                  <WebIcon name="externalLink" size={11} />
                  <span>Open</span>
                </button>
              </div>
            );
          })}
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
  if (payload.kind === "backlink_list") {
    return (
      <section className={styles.card} aria-label={`Backlinks to ${payload.target}`}>
        <header className={styles.header}>
          <span className={styles.headerTitle}>
            <WebIcon name="link" size={13} />
            <span className={styles.truncate}>Backlinks · {payload.target}</span>
            {payload.workspace && payload.workspace !== "*" && (
              <span className={`${styles.badge} ${styles.badgeMuted}`}>{payload.workspace}</span>
            )}
          </span>
          <span className={styles.badge}>
            {payload.items.length}
            {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
          </span>
        </header>
        {payload.items.length === 0 ? (
          <div className={styles.empty}>No backlinks found.</div>
        ) : (
          <div className={styles.list}>
            {payload.items.map((item) => (
              <div key={`${item.workspace}:${item.path}`} className={styles.row}>
                <div className={styles.rowMain}>
                  <button
                    type="button"
                    className={styles.linkBtn}
                    onClick={() => openWorkspaceEntity(item.path, item.workspace)}
                  >
                    {item.title}
                  </button>
                  <div className={styles.rowMeta}>
                    <span className={styles.truncate}>{item.path}</span>
                    {payload.workspace === "*" && item.workspace && (
                      <span className={`${styles.badge} ${styles.badgeMuted}`}>{item.workspace}</span>
                    )}
                    {item.links.slice(0, 3).map((lk) => (
                      <span key={lk} className={styles.badge}>
                        {lk}
                      </span>
                    ))}
                  </div>
                  {item.snippet && <p className={styles.quote}>{item.snippet}</p>}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    );
  }

  const countEntries = Object.entries(payload.counts_by_type).slice(0, 8);
  return (
    <section className={styles.card} aria-label="Knowledge entities">
      <header className={styles.header}>
        <span className={styles.headerTitle}>
          <WebIcon name="layers" size={13} />
          <span>{payload.entity_type ? `Entities · ${payload.entity_type}` : "Entities"}</span>
          {payload.workspace && payload.workspace !== "*" && (
            <span className={`${styles.badge} ${styles.badgeMuted}`}>{payload.workspace}</span>
          )}
        </span>
        <span className={styles.badge}>
          {payload.items.length}
          {payload.total > payload.items.length || payload.truncated ? ` / ${payload.total}` : ""}
        </span>
      </header>
      {countEntries.length > 0 && (
        <div className={styles.chipRow}>
          {countEntries.map(([t, c]) => (
            <span key={t} className={`${styles.badge} ${styles.badgeMuted}`}>
              {t} · {c}
            </span>
          ))}
        </div>
      )}
      {payload.items.length === 0 ? (
        <div className={styles.empty}>No matching entities found.</div>
      ) : (
        <div className={styles.list}>
          {payload.items.map((item) => (
            <div key={`${item.workspace}:${item.path}`} className={styles.row}>
              <div className={styles.rowMain}>
                <button
                  type="button"
                  className={styles.linkBtn}
                  onClick={() => openWorkspaceEntity(item.path, item.workspace)}
                >
                  {item.title}
                </button>
                <div className={styles.rowMeta}>
                  <span className={styles.badge}>{item.type}</span>
                  {payload.workspace === "*" && item.workspace && (
                    <span className={`${styles.badge} ${styles.badgeMuted}`}>{item.workspace}</span>
                  )}
                  {item.tags?.slice(0, 3).map((tag) => (
                    <span key={tag} className={`${styles.badge} ${styles.badgeMuted}`}>
                      #{tag}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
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
    case "meeting_action_items":
    case "meeting_sync_result":
      return <MeetingTasksSyncCard key={key} payload={payload} onMutated={opts?.onMutated} />;
    case "entity_list":
    case "backlink_list":
      return <EntityGraphCard key={key} payload={payload} />;
    case "ui_navigation":
      return <NavigationActionCard key={key} payload={payload} />;
    default:
      return null;
  }
}
