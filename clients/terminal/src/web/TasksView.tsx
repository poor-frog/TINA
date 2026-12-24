"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { usePublishTinaUiState } from "./TinaCopilotProvider";
import { WebIcon } from "./Icons";
import { LucianSlidingTabs } from "./lucian/LucianSlidingTabs";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
import { LucianTaskChecklist } from "./lucian/LucianTaskChecklist";
import {
  PinTaskCard,
  type PinTaskItem,
  type PinTaskMenuItem,
  type PinTaskOption,
  type PinTaskPerson,
  type PinTaskPropertyRow,
} from "./PinTaskCard";
import { emitWebToast } from "./lucian/webToast";
import { patchFrontmatterField } from "./knowledgeFriendly";
import { Markdown } from "../ui-kit/Markdown";
import { Select, type SelectOption, type SelectOptionGroup } from "../ui-kit/Select";
import { TinaPetAvatar } from "../ui-kit/TinaPetAvatar";
import {
  deleteWorkspaceDocument,
  listSharedMemberships,
  listWorkspaceTree,
  readActiveSet,
  readAttachedWorkspaces,
  readWorkspaceDocument,
  readWorkspaceFile,
  saveWorkspaceDocument,
  syncMeetingTasksToWorkspace,
  type ActiveMount,
  type AttachedWorkspaces,
  type Membership,
} from "../surfaces/workspaceApi";
import type { MeetingMock } from "../surfaces/meetingModel";
import { presentError } from "../surfaces/apiClient";
import {
  appendMarkdownSubtaskInContent,
  applyTaskDocumentEdits,
  buildStandaloneTaskMarkdown,
  buildWorkspaceCatalog,
  extractTaskAssignees,
  groupWorkspaceTasks,
  isTaskDone,
  matchesAssignedToMe,
  parseMarkdownSubtasks,
  parseWorkspaceTaskFile,
  PERSONAL_WORKSPACE_KEY,
  setAllMarkdownSubtasksInContent,
  stripMarkdownSubtaskLines,
  TASK_FILE_RE,
  toggleMarkdownSubtaskInContent,
  type TaskGroupMode,
  type WorkspaceCatalogEntry,
  type WorkspaceTaskItem,
} from "./tasksViewHelpers";
import styles from "./tasksView.module.css";

const MAX_READ_CONCURRENCY = 6;

const TASK_PRIORITY_OPTIONS: readonly PinTaskOption[] = [
  { value: "urgent", label: "Urgent", tone: "red" },
  { value: "high", label: "High", tone: "orange" },
  { value: "medium", label: "Medium", tone: "blue" },
  { value: "low", label: "Low", tone: "gray" },
  { value: "", label: "None", tone: "gray" },
];

const TASK_STATUS_OPTIONS: readonly PinTaskOption[] = [
  { value: "open", label: "Open", tone: "blue" },
  { value: "in_progress", label: "In Progress", tone: "amber" },
  { value: "draft", label: "Draft", tone: "violet" },
  { value: "done", label: "Done", tone: "green" },
];

const CREATE_PRIORITY_SELECT_OPTIONS: ReadonlyArray<SelectOption> = [
  { value: "", label: "Priority: None" },
  { value: "low", label: "Priority: Low" },
  { value: "medium", label: "Priority: Medium" },
  { value: "high", label: "Priority: High" },
  { value: "urgent", label: "Priority: Urgent" },
];

const GROUP_STATUS_OPTIONS: readonly PinTaskOption[] = [
  { value: "todo", label: "To Do", tone: "gray" },
  { value: "in_progress", label: "In Progress", tone: "amber" },
  { value: "done", label: "Done", tone: "green" },
];

function normalizeTaskStatusValue(state: string): string {
  const s = state.trim().toLowerCase();
  if (isTaskDone(s)) return "done";
  if (s === "in_progress" || s === "in progress") return "in_progress";
  if (s === "draft") return "draft";
  return "open";
}

function normalizeTaskPriorityValue(priority: string): string {
  const p = priority.trim().toLowerCase();
  return ["urgent", "high", "medium", "low"].includes(p) ? p : "";
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx]);
      }
    }),
  );
  return results;
}

export function TasksView({
  onAskTina,
  meetings = [],
  currentUserName,
  currentUserEmail,
  onOpenMeeting,
}: {
  onAskTina: (prompt: string, mode?: "draft") => void;
  meetings?: MeetingMock[];
  currentUserName?: string;
  currentUserEmail?: string;
  onOpenMeeting?: (meetingId: string, opts?: { startBrief?: boolean; segmentId?: string }) => void;
}) {
  // "all" aggregates tasks across every workspace (personal + attached private + shared);
  // "" narrows to primary personal workspace; any other string narrows to that workspace slug.
  const [workspace, setWorkspace] = useState<string>(() => {
    if (typeof window === "undefined") return "all";
    const wsParam = new URLSearchParams(window.location.search).get("ws");
    if (wsParam === "personal") return "";
    return wsParam && wsParam.trim() ? wsParam.trim() : "all";
  });
  const [memberships, setMemberships] = useState<Membership[]>([]);
  const [attached, setAttached] = useState<AttachedWorkspaces | null>(null);
  const [activeSet, setActiveSet] = useState<ActiveMount[]>([]);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  const loadVersion = useRef(0);
  const mountedRef = useRef(true);
  const activeWorkspaceRef = useRef(workspace);
  activeWorkspaceRef.current = workspace;
  const syncedWorkspacesRef = useRef<Set<string>>(new Set());

  const [tasks, setTasks] = useState<WorkspaceTaskItem[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "open" | "done">(() => {
    if (typeof window === "undefined") return "all";
    const status = new URLSearchParams(window.location.search).get("taskStatus");
    return status === "open" || status === "done" ? status : "all";
  });
  const [assignedToMe, setAssignedToMe] = useState(false);
  const [meetingFilter, setMeetingFilter] = useState<string>("all");
  const [groupBy, setGroupBy] = useState<TaskGroupMode>("list");
  const [showTaskOnMobile, setShowTaskOnMobile] = useState(false);
  const taskDetailRef = useRef<HTMLElement>(null);
  const selectedButtonRef = useRef<HTMLButtonElement | null>(null);
  const writeInProgress = useRef(false);
  const [query, setQuery] = useState("");
  const tasksUiState = useMemo(
    () => ({
      tasks_filter: {
        status: filter,
        workspace: workspace === "" ? "personal" : workspace,
        ...(query.trim() ? { search: query.trim() } : {}),
      },
    }),
    [filter, query, workspace],
  );
  usePublishTinaUiState("tasks", tasksUiState);
  const [loading, setLoading] = useState(true);
  const [syncingMeetings, setSyncingMeetings] = useState(false);
  const [togglingKey, setTogglingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [partialError, setPartialError] = useState<string | null>(null);

  // Inline create state
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [createTargetWs, setCreateTargetWs] = useState<string>("");
  const [newTitle, setNewTitle] = useState("");
  const [newAssignee, setNewAssignee] = useState("");
  const [newDue, setNewDue] = useState("");
  const [newPriority, setNewPriority] = useState("");
  const [newNote, setNewNote] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);

  // Inline edit / delete state for selected task
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editAssignee, setEditAssignee] = useState("");
  const [editDue, setEditDue] = useState("");
  const [editPriority, setEditPriority] = useState("");
  const [editState, setEditState] = useState("open");
  const [editBody, setEditBody] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const [newSubtaskDraft, setNewSubtaskDraft] = useState("");
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [batchBusyGroupKey, setBatchBusyGroupKey] = useState<string | null>(null);

  const workspaceCatalog = useMemo(
    () => buildWorkspaceCatalog({ attached, activeSet, memberships }),
    [activeSet, attached, memberships],
  );
  const writableWorkspaces = useMemo(
    () => workspaceCatalog.filter((entry) => entry.writable),
    [workspaceCatalog],
  );
  const activeTargets = useMemo<WorkspaceCatalogEntry[]>(() => {
    if (workspace === "all") return workspaceCatalog;
    const found = workspaceCatalog.find((entry) => entry.value === workspace);
    if (found) return [found];
    return [
      {
        value: workspace,
        slug: workspace || undefined,
        label: workspace || "My workspace",
        kind: workspace ? "shared" : "personal",
        writable: !workspace,
      },
    ];
  }, [workspace, workspaceCatalog]);

  const canCreateInScope = activeTargets.some((entry) => entry.writable);
  const scopeReadOnly = workspace !== "all" && !canCreateInScope;
  const hasMultipleWorkspaces = workspaceCatalog.length > 1;
  const showWorkspaceBadges = workspace === "all" && hasMultipleWorkspaces;
  const hasCurrentUser = Boolean((currentUserName || "").trim() || (currentUserEmail || "").trim());

  const meetingsById = useMemo(() => {
    const map = new Map<string, MeetingMock>();
    for (const m of meetings) {
      if (m.id) map.set(String(m.id), m);
    }
    return map;
  }, [meetings]);
  const meetingsByIdRef = useRef(meetingsById);
  meetingsByIdRef.current = meetingsById;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const syncFromUrl = () => {
      const params = new URLSearchParams(window.location.search);
      const status = params.get("taskStatus");
      setFilter(status === "open" || status === "done" ? status : "all");
      const wsParam = params.get("ws");
      if (wsParam === "personal") setWorkspace("");
      else if (wsParam && wsParam.trim()) setWorkspace(wsParam.trim());
      else setWorkspace("all");
      setShowTaskOnMobile(false);
    };
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, []);

  useEffect(() => {
    if (showTaskOnMobile && selectedButtonRef.current?.getClientRects().length === 0) {
      taskDetailRef.current?.focus();
    }
  }, [showTaskOnMobile]);

  useEffect(() => {
    let active = true;
    const readAttachedSafe = typeof readAttachedWorkspaces === "function"
      ? readAttachedWorkspaces().catch(() => null)
      : Promise.resolve(null);
    const readActiveSafe = typeof readActiveSet === "function"
      ? readActiveSet().catch(() => null)
      : Promise.resolve(null);
    void Promise.allSettled([listSharedMemberships(), readAttachedSafe, readActiveSafe])
      .then(([membersRes, attRes, actRes]) => {
        if (!active) return;
        if (attRes.status === "fulfilled") setAttached(attRes.value);
        if (actRes.status === "fulfilled") setActiveSet(actRes.value?.active ?? []);
        if (membersRes.status === "fulfilled") {
          setMemberships(membersRes.value);
          setWorkspaceError(null);
        } else {
          setMemberships([]);
          setWorkspaceError(presentError(membersRes.reason).headline);
        }
        setCatalogLoaded(true);
      });
    return () => {
      active = false;
    };
  }, []);

  // Keep createTargetWs synced with current writable workspace selection
  useEffect(() => {
    if (workspace !== "all") {
      const found = writableWorkspaces.find((w) => w.value === workspace);
      if (found) setCreateTargetWs(found.value);
    } else if (!writableWorkspaces.some((w) => w.value === createTargetWs)) {
      setCreateTargetWs(writableWorkspaces[0]?.value ?? "");
    }
  }, [createTargetWs, workspace, writableWorkspaces]);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    const targets = activeTargets;
    setLoading(true);
    try {
      const perWorkspace = await Promise.all(
        targets.map(async (entry) => {
          try {
            const scope = entry.slug ? { slug: entry.slug } : undefined;
            const tree = scope ? await listWorkspaceTree(scope) : await listWorkspaceTree();
            const files = tree.filter((f) => TASK_FILE_RE.test(f));
            const rawItems = await mapWithConcurrency(
              files,
              MAX_READ_CONCURRENCY,
              async (path) => {
                const content = scope ? await readWorkspaceFile(path, scope) : await readWorkspaceFile(path);
                if (content === null) return null;
                return parseWorkspaceTaskFile(path, content, meetingsByIdRef.current, {
                  slug: entry.slug,
                  label: entry.label,
                  kind: entry.kind,
                  writable: entry.writable,
                });
              },
            );
            const items = rawItems.filter((x): x is WorkspaceTaskItem => x !== null);
            return { entry, items, error: null as string | null };
          } catch (err) {
            return { entry, items: [] as WorkspaceTaskItem[], error: presentError(err).headline };
          }
        }),
      );

      if (version !== loadVersion.current || !mountedRef.current) return;
      const failed = perWorkspace.filter((r) => r.error !== null);
      const succeeded = perWorkspace.filter((r) => r.error === null);
      if (succeeded.length === 0 && failed.length > 0) {
        setError(failed[0].error || "Could not load workspace tasks.");
        setPartialError(null);
        return;
      }

      const merged = perWorkspace.flatMap((r) => r.items);
      setTasks(merged);
      setSelectedKey((cur) => (cur && merged.some((i) => i.key === cur) ? cur : merged[0]?.key ?? null));
      setError(null);
      setPartialError(
        failed.length > 0
          ? `Some workspaces could not be loaded: ${failed.map((f) => f.entry.label).join(", ")}.`
          : null,
      );
    } catch (err) {
      if (version === loadVersion.current && mountedRef.current) {
        setError(presentError(err).headline);
      }
    } finally {
      if (version === loadVersion.current && mountedRef.current) {
        setLoading(false);
      }
    }
  }, [activeTargets]);

  // Refresh live meeting titles when `meetings` feed hydrates after initial task load
  useEffect(() => {
    if (meetingsById.size === 0) return;
    setTasks((cur) => {
      let changed = false;
      const next = cur.map((task) => {
        if (!task.meetingId) return task;
        const live = meetingsById.get(task.meetingId);
        const liveTitle = live ? (live.title_custom || live.title || "").trim() : "";
        if (liveTitle && task.meetingTitle === `Meeting #${task.meetingId}`) {
          changed = true;
          return { ...task, meetingTitle: liveTitle };
        }
        return task;
      });
      return changed ? next : cur;
    });
  }, [meetingsById]);

  const runMeetingTaskBackfill = useCallback(
    async (opts?: { manual?: boolean }) => {
      const reqWorkspace = workspace;
      const writableTargets = activeTargets.filter((entry) => entry.writable);
      if (writableTargets.length === 0 || typeof syncMeetingTasksToWorkspace !== "function") {
        if (opts?.manual) {
          await load();
        }
        return;
      }
      const toSync = opts?.manual
        ? writableTargets
        : writableTargets.filter((entry) => !syncedWorkspacesRef.current.has(entry.slug || PERSONAL_WORKSPACE_KEY));
      if (toSync.length === 0) {
        if (opts?.manual) await load();
        return;
      }
      if (opts?.manual) setSyncingMeetings(true);
      try {
        let totalSynced = 0;
        await Promise.all(
          toSync.map(async (entry) => {
            const wsKey = entry.slug || PERSONAL_WORKSPACE_KEY;
            try {
              const scope = entry.slug ? { slug: entry.slug } : undefined;
              const res = await syncMeetingTasksToWorkspace(scope);
              syncedWorkspacesRef.current.add(wsKey);
              if (res && typeof res.synced === "number" && res.synced > 0) {
                totalSynced += res.synced;
              }
            } catch {
              /* retryable on next load or manual refresh */
            }
          }),
        );
        if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return;
        if (totalSynced > 0) {
          await load();
          if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return;
          emitWebToast({
            message: `Synced ${totalSynced} action item${totalSynced === 1 ? "" : "s"} from meetings.`,
            tone: "success",
          });
        } else if (opts?.manual) {
          await load();
        }
      } finally {
        if (opts?.manual && mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          setSyncingMeetings(false);
        }
      }
    },
    [activeTargets, load, workspace],
  );

  useEffect(() => {
    if (!catalogLoaded) return;
    void load();
    void runMeetingTaskBackfill({ manual: false });
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<{ source?: string }>).detail?.source === "tasks-view") return;
      void load();
    };
    window.addEventListener("tina:tasks-changed", onChanged);
    return () => {
      loadVersion.current += 1;
      window.removeEventListener("tina:tasks-changed", onChanged);
    };
  }, [catalogLoaded, load, runMeetingTaskBackfill]);

  const handleToggleDone = useCallback(
    async (taskKey: string, nextDone: boolean) => {
      const target = tasks.find((t) => t.key === taskKey);
      if (!target || !target.workspaceWritable || writeInProgress.current) return;
      const reqWorkspace = workspace;
      const targetSlug = target.workspaceSlug;
      writeInProgress.current = true;
      const nextState = nextDone ? "done" : "open";

      setTogglingKey(taskKey);
      setError(null);

      try {
        const doc = targetSlug
          ? await readWorkspaceDocument(target.path, { slug: targetSlug })
          : await readWorkspaceDocument(target.path);
        let patched = patchFrontmatterField(doc.content, "status", nextState);
        patched = patchFrontmatterField(patched, "state", nextState);
        await saveWorkspaceDocument({
          path: target.path,
          ...(targetSlug ? { slug: targetSlug } : {}),
          content: patched,
          expected_sha256: doc.sha256,
          commit: false,
          commit_message: `${nextDone ? "Complete" : "Reopen"} task ${target.title}`,
        });
        window.dispatchEvent(
          new CustomEvent("tina:tasks-changed", {
            detail: {
              source: "tasks-view",
              path: target.path,
              workspace: targetSlug || "personal",
              done: nextDone,
            },
          }),
        );
        if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return;
        loadVersion.current += 1;
        setTasks((cur) => cur.map((t) => (t.key === taskKey ? { ...t, state: nextState, done: nextDone } : t)));
        emitWebToast(nextDone ? `Completed “${target.title}”` : `Reopened “${target.title}”`);
      } catch (err) {
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          const msg = presentError(err).headline;
          setError(msg);
          emitWebToast({ message: msg, tone: "error" });
        }
      } finally {
        writeInProgress.current = false;
        if (mountedRef.current) setTogglingKey((cur) => (cur === taskKey ? null : cur));
      }
    },
    [tasks, workspace],
  );

  const handleQuickPatchTask = useCallback(
    async (
      task: WorkspaceTaskItem,
      transform: (content: string) => string,
      commitMessage: string,
      toastMessage?: string,
    ): Promise<boolean> => {
      if (!task.workspaceWritable || writeInProgress.current) return false;
      const reqWorkspace = workspace;
      const targetSlug = task.workspaceSlug;
      writeInProgress.current = true;
      setTogglingKey(task.key);
      setError(null);
      try {
        const doc = targetSlug
          ? await readWorkspaceDocument(task.path, { slug: targetSlug })
          : await readWorkspaceDocument(task.path);
        const patched = transform(doc.content);
        if (patched === doc.content) return true;
        await saveWorkspaceDocument({
          path: task.path,
          ...(targetSlug ? { slug: targetSlug } : {}),
          content: patched,
          expected_sha256: doc.sha256,
          commit: false,
          commit_message: commitMessage,
        });
        const updated = parseWorkspaceTaskFile(task.path, patched, meetingsByIdRef.current, {
          slug: task.workspaceSlug,
          label: task.workspaceLabel,
          kind: task.workspaceKind,
          writable: task.workspaceWritable,
        });
        window.dispatchEvent(
          new CustomEvent("tina:tasks-changed", {
            detail: {
              source: "tasks-view",
              path: task.path,
              workspace: targetSlug || "personal",
              done: updated.done,
            },
          }),
        );
        if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return true;
        loadVersion.current += 1;
        setTasks((cur) => cur.map((item) => (item.key === task.key ? updated : item)));
        if (toastMessage) emitWebToast(toastMessage);
        return true;
      } catch (err) {
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          const msg = presentError(err).headline;
          setError(msg);
          emitWebToast({ message: msg, tone: "error" });
        }
        return false;
      } finally {
        writeInProgress.current = false;
        if (mountedRef.current) setTogglingKey((cur) => (cur === task.key ? null : cur));
      }
    },
    [workspace],
  );

  const handleToggleSubtask = useCallback(
    async (task: WorkspaceTaskItem, subtaskIndex: number, nextDone: boolean) => {
      await handleQuickPatchTask(
        task,
        (content) => {
          let patched = toggleMarkdownSubtaskInContent(content, subtaskIndex, nextDone);
          const bodyOnly = patched.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
          const nextSubs = parseMarkdownSubtasks(bodyOnly);
          if (nextSubs.length > 0) {
            const allDoneNow = nextSubs.every((s) => s.done);
            const anyDoneNow = nextSubs.some((s) => s.done);
            if (allDoneNow) {
              patched = patchFrontmatterField(patched, "status", "done");
              patched = patchFrontmatterField(patched, "state", "done");
            } else if (isTaskDone(task.state)) {
              const reopened = anyDoneNow ? "in_progress" : "open";
              patched = patchFrontmatterField(patched, "status", reopened);
              patched = patchFrontmatterField(patched, "state", reopened);
            }
          }
          return patched;
        },
        `Update subtask on ${task.title.slice(0, 100)}`,
      );
    },
    [handleQuickPatchTask],
  );

  const handleBulkSubtasks = useCallback(
    async (task: WorkspaceTaskItem, nextDone: boolean) => {
      await handleQuickPatchTask(
        task,
        (content) => {
          let patched = setAllMarkdownSubtasksInContent(content, nextDone);
          if (nextDone) {
            patched = patchFrontmatterField(patched, "status", "done");
            patched = patchFrontmatterField(patched, "state", "done");
          } else if (isTaskDone(task.state)) {
            patched = patchFrontmatterField(patched, "status", "open");
            patched = patchFrontmatterField(patched, "state", "open");
          }
          return patched;
        },
        `${nextDone ? "Complete" : "Reset"} all subtasks on ${task.title.slice(0, 100)}`,
        nextDone ? `Marked all subtasks done on “${task.title}”` : `Reset subtasks on “${task.title}”`,
      );
    },
    [handleQuickPatchTask],
  );

  const handleAddSubtask = useCallback(
    async (e: FormEvent, task: WorkspaceTaskItem) => {
      e.preventDefault();
      const label = newSubtaskDraft.trim();
      if (!label || addingSubtask || !task.workspaceWritable || writeInProgress.current) return;
      setAddingSubtask(true);
      try {
        const ok = await handleQuickPatchTask(
          task,
          (content) => {
            let patched = appendMarkdownSubtaskInContent(content, label);
            if (isTaskDone(task.state)) {
              patched = patchFrontmatterField(patched, "status", "in_progress");
              patched = patchFrontmatterField(patched, "state", "in_progress");
            }
            return patched;
          },
          `Add subtask to ${task.title.slice(0, 100)}`,
        );
        if (ok && mountedRef.current) setNewSubtaskDraft("");
      } finally {
        if (mountedRef.current) setAddingSubtask(false);
      }
    },
    [addingSubtask, handleQuickPatchTask, newSubtaskDraft],
  );

  const handleInlinePriorityChange = useCallback(
    async (task: WorkspaceTaskItem, nextPriority: string) => {
      await handleQuickPatchTask(
        task,
        (content) => {
          let patched = patchFrontmatterField(content, "priority", nextPriority);
          patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
          return patched;
        },
        `Set priority ${nextPriority || "none"} on ${task.title.slice(0, 100)}`,
        `Priority updated to ${nextPriority ? nextPriority[0].toUpperCase() + nextPriority.slice(1) : "None"}`,
      );
    },
    [handleQuickPatchTask],
  );

  const handleInlineStatusChange = useCallback(
    async (task: WorkspaceTaskItem, nextStatus: string) => {
      const label = TASK_STATUS_OPTIONS.find((o) => o.value === nextStatus)?.label ?? nextStatus;
      await handleQuickPatchTask(
        task,
        (content) => {
          let patched = patchFrontmatterField(content, "status", nextStatus);
          patched = patchFrontmatterField(patched, "state", nextStatus);
          patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
          return patched;
        },
        `Set status ${nextStatus} on ${task.title.slice(0, 100)}`,
        `Status updated to ${label}`,
      );
    },
    [handleQuickPatchTask],
  );

  const handleBatchToggleGroup = useCallback(
    async (sectionKey: string, groupTasks: WorkspaceTaskItem[], nextDone: boolean) => {
      if (writeInProgress.current) return;
      const targets = groupTasks.filter((t) => t.workspaceWritable && isTaskDone(t.state) !== nextDone);
      if (targets.length === 0) return;
      const reqWorkspace = workspace;
      const nextState = nextDone ? "done" : "open";
      writeInProgress.current = true;
      setBatchBusyGroupKey(sectionKey);
      setError(null);
      let changedCount = 0;
      try {
        for (const task of targets) {
          if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) break;
          const targetSlug = task.workspaceSlug;
          const doc = targetSlug
            ? await readWorkspaceDocument(task.path, { slug: targetSlug })
            : await readWorkspaceDocument(task.path);
          let patched = patchFrontmatterField(doc.content, "status", nextState);
          patched = patchFrontmatterField(patched, "state", nextState);
          patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
          await saveWorkspaceDocument({
            path: task.path,
            ...(targetSlug ? { slug: targetSlug } : {}),
            content: patched,
            expected_sha256: doc.sha256,
            commit: false,
            commit_message: `${nextDone ? "Complete" : "Reopen"} task ${task.title}`,
          });
          changedCount += 1;
          if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
            setTasks((cur) => cur.map((t) => (t.key === task.key ? { ...t, state: nextState, done: nextDone } : t)));
          }
        }
        if (changedCount > 0) {
          loadVersion.current += 1;
          window.dispatchEvent(new CustomEvent("tina:tasks-changed", { detail: { source: "tasks-view" } }));
          if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
            emitWebToast(
              nextDone
                ? `Completed ${changedCount} ${changedCount === 1 ? "task" : "tasks"}`
                : `Reopened ${changedCount} ${changedCount === 1 ? "task" : "tasks"}`,
            );
          }
        }
      } catch (err) {
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          const msg = presentError(err).headline;
          setError(msg);
          emitWebToast({ message: msg, tone: "error" });
        }
      } finally {
        writeInProgress.current = false;
        if (mountedRef.current) setBatchBusyGroupKey((cur) => (cur === sectionKey ? null : cur));
      }
    },
    [workspace],
  );

  const handleConfirmDraft = useCallback(
    async (task: WorkspaceTaskItem) => {
      if (!task.workspaceWritable || writeInProgress.current) return;
      const reqWorkspace = workspace;
      const targetSlug = task.workspaceSlug;
      writeInProgress.current = true;
      setTogglingKey(task.key);
      setError(null);
      try {
        const doc = targetSlug
          ? await readWorkspaceDocument(task.path, { slug: targetSlug })
          : await readWorkspaceDocument(task.path);
        let patched = patchFrontmatterField(doc.content, "status", "open");
        patched = patchFrontmatterField(patched, "state", "open");
        patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
        await saveWorkspaceDocument({
          path: task.path,
          ...(targetSlug ? { slug: targetSlug } : {}),
          content: patched,
          expected_sha256: doc.sha256,
          commit: false,
          commit_message: `Confirm task ${task.title}`,
        });
        window.dispatchEvent(new CustomEvent("tina:tasks-changed", { detail: { source: "tasks-view" } }));
        if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return;
        loadVersion.current += 1;
        setTasks((cur) => cur.map((t) => (t.key === task.key ? { ...t, state: "open", done: false } : t)));
        emitWebToast({ message: `Confirmed “${task.title}”`, tone: "success" });
      } catch (err) {
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          const msg = presentError(err).headline;
          setError(msg);
          emitWebToast({ message: msg, tone: "error" });
        }
      } finally {
        writeInProgress.current = false;
        if (mountedRef.current) setTogglingKey((cur) => (cur === task.key ? null : cur));
      }
    },
    [workspace],
  );

  const handleCreateTask = async (e: FormEvent) => {
    e.preventDefault();
    const title = newTitle.trim();
    const targetEntry =
      workspace !== "all"
        ? activeTargets.find((entry) => entry.writable)
        : writableWorkspaces.find((entry) => entry.value === createTargetWs) ?? writableWorkspaces[0];
    if (!targetEntry || !title || creatingBusy || writeInProgress.current) return;
    const reqWorkspace = workspace;
    const targetSlug = targetEntry.slug;
    writeInProgress.current = true;
    setCreatingBusy(true);
    setError(null);
    try {
      const { path, content } = buildStandaloneTaskMarkdown({
        title,
        assignee: newAssignee,
        due: newDue,
        priority: newPriority,
        note: newNote,
      });
      await saveWorkspaceDocument({
        path,
        ...(targetSlug ? { slug: targetSlug } : {}),
        content,
        expected_sha256: null,
        commit: false,
        commit_message: `Create task: ${title.slice(0, 120)}`,
      });
      window.dispatchEvent(new CustomEvent("tina:tasks-changed", { detail: { source: "tasks-view" } }));
      if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return;
      loadVersion.current += 1;
      const created = parseWorkspaceTaskFile(path, content, meetingsByIdRef.current, {
        slug: targetEntry.slug,
        label: targetEntry.label,
        kind: targetEntry.kind,
        writable: targetEntry.writable,
      });
      setTasks((cur) => [created, ...cur.filter((item) => item.key !== created.key)]);
      setSelectedKey(created.key);
      setCreatingOpen(false);
      setNewTitle("");
      setNewAssignee("");
      setNewDue("");
      setNewPriority("");
      setNewNote("");
      emitWebToast({ message: `Created “${created.title}”`, tone: "success" });
    } catch (err) {
      if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
        const msg = presentError(err).headline;
        setError(msg);
        emitWebToast({ message: msg, tone: "error" });
      }
    } finally {
      writeInProgress.current = false;
      if (mountedRef.current) setCreatingBusy(false);
    }
  };

  const startEditing = (task: WorkspaceTaskItem) => {
    setConfirmDeleteKey(null);
    setEditingKey(task.key);
    setEditTitle(task.title);
    setEditAssignee(task.assignee ?? "");
    setEditDue(task.due ?? "");
    setEditPriority(task.priority ?? "");
    setEditState(task.state || "open");
    setEditBody(task.body ?? "");
  };

  const handleSaveEdit = async (e: FormEvent, task: WorkspaceTaskItem) => {
    e.preventDefault();
    const cleanTitle = editTitle.trim();
    if (!task.workspaceWritable || !cleanTitle || savingEdit || writeInProgress.current) return;
    const reqWorkspace = workspace;
    const targetSlug = task.workspaceSlug;
    writeInProgress.current = true;
    setSavingEdit(true);
    setError(null);
    try {
      const doc = targetSlug
        ? await readWorkspaceDocument(task.path, { slug: targetSlug })
        : await readWorkspaceDocument(task.path);
      const patched = applyTaskDocumentEdits(doc.content, {
        title: cleanTitle,
        state: editState,
        assignee: editAssignee,
        due: editDue,
        priority: editPriority,
        body: editBody,
      });
      await saveWorkspaceDocument({
        path: task.path,
        ...(targetSlug ? { slug: targetSlug } : {}),
        content: patched,
        expected_sha256: doc.sha256,
        commit: false,
        commit_message: `Update task ${cleanTitle.slice(0, 120)}`,
      });
      const updated = parseWorkspaceTaskFile(task.path, patched, meetingsByIdRef.current, {
        slug: task.workspaceSlug,
        label: task.workspaceLabel,
        kind: task.workspaceKind,
        writable: task.workspaceWritable,
      });
      window.dispatchEvent(
        new CustomEvent("tina:tasks-changed", {
          detail: {
            source: "tasks-view",
            path: task.path,
            workspace: targetSlug || "personal",
            done: updated.done,
          },
        }),
      );
      if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return;
      loadVersion.current += 1;
      setTasks((cur) => cur.map((item) => (item.key === task.key ? updated : item)));
      setEditingKey(null);
      emitWebToast({ message: `Saved “${updated.title}”`, tone: "success" });
    } catch (err) {
      if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
        const msg = presentError(err).headline;
        setError(msg);
        emitWebToast({ message: msg, tone: "error" });
      }
    } finally {
      writeInProgress.current = false;
      if (mountedRef.current) setSavingEdit(false);
    }
  };

  const handleDeleteTask = async (task: WorkspaceTaskItem) => {
    if (!task.workspaceWritable || deletingKey || writeInProgress.current) return;
    const reqWorkspace = workspace;
    const targetSlug = task.workspaceSlug;
    writeInProgress.current = true;
    setDeletingKey(task.key);
    setError(null);
    try {
      const doc = targetSlug
        ? await readWorkspaceDocument(task.path, { slug: targetSlug })
        : await readWorkspaceDocument(task.path);
      await deleteWorkspaceDocument({
        path: task.path,
        expected_sha256: doc.sha256,
        ...(targetSlug ? { slug: targetSlug } : {}),
      });
      window.dispatchEvent(
        new CustomEvent("tina:tasks-changed", {
          detail: {
            source: "tasks-view",
            path: task.path,
            workspace: targetSlug || "personal",
            deleted: true,
          },
        }),
      );
      if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return;
      loadVersion.current += 1;
      setTasks((cur) => {
        const next = cur.filter((item) => item.key !== task.key);
        setSelectedKey((sel) => (sel === task.key ? next[0]?.key ?? null : sel));
        return next;
      });
      setConfirmDeleteKey(null);
      setEditingKey((cur) => (cur === task.key ? null : cur));
      emitWebToast(
        task.meetingId
          ? `Deleted “${task.title}” (won't re-sync from meeting)`
          : `Deleted “${task.title}”`,
      );
    } catch (err) {
      if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
        const msg = presentError(err).headline;
        setError(msg);
        emitWebToast({ message: msg, tone: "error" });
      }
    } finally {
      writeInProgress.current = false;
      if (mountedRef.current) setDeletingKey(null);
    }
  };

  const openTaskMeeting = (meetingId: string, segmentId?: string) => {
    if (onOpenMeeting) {
      onOpenMeeting(meetingId, segmentId ? { segmentId } : undefined);
      return;
    }
    if (typeof window !== "undefined") {
      const href = segmentId
        ? `/meetings/${encodeURIComponent(meetingId)}?segment=${encodeURIComponent(segmentId)}`
        : `/meetings/${encodeURIComponent(meetingId)}`;
      window.location.assign(href);
    }
  };

  const meetingOptions = useMemo(() => {
    const byId = new Map<string, { id: string; title: string; count: number }>();
    for (const task of tasks) {
      if (!task.meetingId) continue;
      const cur = byId.get(task.meetingId);
      if (cur) cur.count += 1;
      else byId.set(task.meetingId, { id: task.meetingId, title: task.meetingTitle || `Meeting #${task.meetingId}`, count: 1 });
    }
    return [...byId.values()].sort((a, b) => Number(b.id) - Number(a.id) || a.title.localeCompare(b.title));
  }, [tasks]);

  // Reset orphaned single-meeting filter if its last task was deleted
  useEffect(() => {
    if (loading || !meetingFilter.startsWith("meeting:")) return;
    const targetId = meetingFilter.slice("meeting:".length);
    if (!meetingOptions.some((opt) => opt.id === targetId)) {
      setMeetingFilter("all");
    }
  }, [loading, meetingFilter, meetingOptions]);

  const assignedToMeCount = useMemo(
    () =>
      hasCurrentUser
        ? tasks.filter((t) => !isTaskDone(t.state) && matchesAssignedToMe(t.assignee, currentUserName, currentUserEmail)).length
        : 0,
    [currentUserEmail, currentUserName, hasCurrentUser, tasks],
  );

  const doneCount = useMemo(() => tasks.filter((t) => isTaskDone(t.state)).length, [tasks]);
  const openCount = tasks.length - doneCount;
  const countsAvailable = tasks.length > 0 || (!loading && !error);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return tasks.filter((t) => {
      const done = isTaskDone(t.state);
      if (filter === "open" && done) return false;
      if (filter === "done" && !done) return false;
      if (assignedToMe && !matchesAssignedToMe(t.assignee, currentUserName, currentUserEmail)) return false;
      if (meetingFilter === "from-meetings" && !t.meetingId) return false;
      if (meetingFilter === "standalone" && t.meetingId) return false;
      if (meetingFilter.startsWith("meeting:") && t.meetingId !== meetingFilter.slice("meeting:".length)) return false;
      if (!q) return true;
      return `${t.title} ${t.state} ${t.assignee ?? ""} ${t.workspaceLabel} ${t.meetingTitle ?? ""} ${t.due ?? ""} ${t.body}`
        .toLowerCase()
        .includes(q);
    });
  }, [assignedToMe, currentUserEmail, currentUserName, filter, meetingFilter, query, tasks]);

  const groupedSections = useMemo(() => groupWorkspaceTasks(visible, groupBy), [groupBy, visible]);

  const selected = visible.find((t) => t.key === selectedKey) ?? visible[0] ?? null;
  const isEditingSelected = Boolean(selected && editingKey === selected.key);
  const selectedSubtasks = useMemo(() => (selected ? parseMarkdownSubtasks(selected.body) : []), [selected]);
  const selectedRemainingBody = useMemo(
    () => (selected ? stripMarkdownSubtaskLines(selected.body) : ""),
    [selected],
  );
  const selectedPeople = useMemo<PinTaskPerson[]>(
    () => (selected ? extractTaskAssignees(selected.assignee).map((name) => ({ name })) : []),
    [selected],
  );
  const selectedExtraProperties = useMemo<PinTaskPropertyRow[]>(() => {
    if (!selected) return [];
    const rows: PinTaskPropertyRow[] = [
      {
        key: "workspace",
        label: "Workspace",
        icon: <WebIcon name="layers" size={14} />,
        value: selected.workspaceLabel,
      },
    ];
    if (selected.due) {
      rows.push({
        key: "due",
        label: "Due",
        icon: <WebIcon name="calendar" size={14} />,
        value: selected.due,
      });
    }
    if (selectedPeople.length === 0) {
      rows.push({
        key: "assignee",
        label: "Assignee",
        icon: <WebIcon name="user" size={14} />,
        value: "Unassigned",
      });
    }
    return rows;
  }, [selected, selectedPeople.length]);

  useEffect(() => {
    setNewSubtaskDraft("");
  }, [selected?.key]);
  const isFiltered =
    Boolean(query.trim()) || filter !== "all" || assignedToMe || meetingFilter !== "all" || workspace !== "all";

  const changeFilter = (next: typeof filter) => {
    setFilter(next);
    setShowTaskOnMobile(false);
    const url = new URL(window.location.href);
    if (next === "all") url.searchParams.delete("taskStatus");
    else url.searchParams.set("taskStatus", next);
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  };

  const changeWorkspace = (nextWs: string) => {
    loadVersion.current += 1;
    setTasks([]);
    setSelectedKey(null);
    setEditingKey(null);
    setConfirmDeleteKey(null);
    setMeetingFilter("all");
    setShowTaskOnMobile(false);
    setError(null);
    setPartialError(null);
    setLoading(true);
    setWorkspace(nextWs);
    if (nextWs !== "all" && groupBy === "workspace") {
      setGroupBy("list");
    }
    const url = new URL(window.location.href);
    if (nextWs === "all") url.searchParams.delete("ws");
    else if (nextWs === "") url.searchParams.set("ws", "personal");
    else url.searchParams.set("ws", nextWs);
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  };

  const selectedScopeEntry = workspace !== "all" ? activeTargets[0] : undefined;
  const draftPromptTarget =
    selectedScopeEntry?.slug
      ? `${selectedScopeEntry.kind === "shared" ? "shared " : ""}workspace "${selectedScopeEntry.slug}"`
      : "my primary workspace";

  const groupModes: Array<{ id: TaskGroupMode; label: string }> = [
    { id: "list", label: "List" },
    ...(showWorkspaceBadges ? [{ id: "workspace" as const, label: "By workspace" }] : []),
    { id: "meeting", label: "By meeting" },
    { id: "due", label: "By due" },
  ];

  const workspaceSelectOptions = useMemo<SelectOption[]>(
    () => [
      {
        value: "all",
        label: hasMultipleWorkspaces ? `All workspaces (${workspaceCatalog.length})` : "All workspaces",
      },
      ...workspaceCatalog.map((entry) => ({
        value: entry.value,
        label: entry.label,
      })),
    ],
    [hasMultipleWorkspaces, workspaceCatalog],
  );

  const sourceSelectOptions = useMemo<SelectOption[]>(
    () => [
      { value: "all", label: "All sources" },
      ...(meetingOptions.length > 0
        ? [
            {
              value: "from-meetings",
              label: `From meetings (${meetingOptions.reduce((sum, m) => sum + m.count, 0)})`,
            },
          ]
        : []),
      { value: "standalone", label: "Standalone tasks" },
    ],
    [meetingOptions],
  );

  const sourceSelectGroups = useMemo<SelectOptionGroup[] | undefined>(
    () =>
      meetingOptions.length > 0
        ? [
            {
              label: "Meetings",
              options: meetingOptions.map((opt) => ({
                value: `meeting:${opt.id}`,
                label: `${opt.title} (${opt.count})`,
              })),
            },
          ]
        : undefined,
    [meetingOptions],
  );

  const writableWorkspaceSelectOptions = useMemo<SelectOption[]>(
    () =>
      writableWorkspaces.map((entry) => ({
        value: entry.value,
        label: entry.label,
      })),
    [writableWorkspaces],
  );

  const rowCheckLabel = (task: WorkspaceTaskItem): string => {
    const verb = isTaskDone(task.state) ? "open" : "done";
    if (workspace === "all" && task.workspaceSlug) {
      return `Mark "${task.title}" in ${task.workspaceLabel} as ${verb}`;
    }
    return `Mark "${task.title}" as ${verb}`;
  };

  return (
    <div className={`tina-web-view-scroll ${styles.scroll}`}>
      <div className={styles.screen}>
        <header className={styles.header}>
          <div>
            <h1>Tasks &amp; Action Items</h1>
            <p>
              {workspace === "all" && hasMultipleWorkspaces
                ? `Showing tasks across all ${workspaceCatalog.length} workspaces.`
                : "Review follow-ups automatically synced from your meetings and track them in your workspace."}
            </p>
          </div>
          <div className={styles.headerActions}>
            <button
              type="button"
              className="tina-web-btn-primary"
              disabled={!canCreateInScope || creatingBusy}
              aria-expanded={creatingOpen}
              onClick={() => {
                setCreatingOpen((open) => !open);
                setError(null);
              }}
            >
              <WebIcon name="plus" size={16} />
              <span>New task</span>
            </button>
            <button
              type="button"
              className={styles.tinaAiDraftBtn}
              disabled={!canCreateInScope}
              onClick={() => onAskTina(
                `Draft action items from my latest meeting for ${draftPromptTarget}. ` +
                "Show the drafts for review before saving. After approval, create a Markdown file per item at " +
                "kg/entities/task/<slug>.md with YAML frontmatter id: task/<slug>, type: task, title, and status: open. " +
                "Only include an assignee or due date if the meeting states it. Report the workspace and path returned by the write operation.",
              )}
            >
              <TinaPetAvatar
                size={18}
                state="idle"
                animated={false}
                interactive={false}
                className={styles.tinaAiAvatar}
              />
              <span>Draft tasks with Tina</span>
            </button>
          </div>
        </header>

        <div className={styles.toolbar}>
          <div className={styles.scope}>
            <Select
              label="Workspace"
              size="md"
              fieldClassName={`tina-web-field ${styles.workspaceField}`}
              className={styles.workspaceTrigger}
              value={workspace}
              disabled={!!togglingKey || creatingBusy || savingEdit || !!deletingKey}
              onValueChange={changeWorkspace}
              options={workspaceSelectOptions}
            />
            {scopeReadOnly && <span className={styles.readOnly}><WebIcon name="eye" size={14} />Read only</span>}
          </div>
          <div className={styles.filters}>
            <LucianSlidingTabs
              ariaLabel="Task status filter"
              value={filter}
              onChange={changeFilter}
              tabs={[
                { id: "all", label: "All", count: countsAvailable ? tasks.length : undefined },
                { id: "open", label: "Open / Draft", count: countsAvailable ? openCount : undefined },
                { id: "done", label: "Completed", count: countsAvailable ? doneCount : undefined },
              ]}
            />
            <div className={styles.search}>
              <WebIcon name="search" size={16} />
              <input
                type="search"
                className="tina-web-filter-input"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setShowTaskOnMobile(false);
                }}
                placeholder="Search tasks…"
                aria-label="Search tasks"
              />
            </div>
            <button
              type="button"
              className={`tina-web-btn-ghost ${styles.refresh}`}
              aria-label="Refresh"
              title="Sync meeting action items and refresh tasks"
              disabled={loading || syncingMeetings || !!togglingKey}
              onClick={() => void runMeetingTaskBackfill({ manual: true })}
            >
              <WebIcon name="refresh" size={16} />
            </button>
          </div>
        </div>

        {(tasks.length > 0 || isFiltered) && (
          <div className={styles.subToolbar} aria-label="Task organization controls">
            <div className={styles.subFilters}>
              {hasCurrentUser && (
                <button
                  type="button"
                  className={`${styles.filterChip} ${assignedToMe ? styles.filterChipActive : ""}`}
                  aria-pressed={assignedToMe}
                  onClick={() => {
                    setAssignedToMe((v) => !v);
                    setShowTaskOnMobile(false);
                  }}
                >
                  <span>Assigned to me</span>
                  {assignedToMeCount > 0 && <b className={styles.chipCount}>{assignedToMeCount}</b>}
                </button>
              )}

              <div className={styles.inlineSelect}>
                <span className={styles.inlineSelectLabel} aria-hidden="true">Source</span>
                <Select
                  ariaLabel="Filter by meeting"
                  size="sm"
                  fieldClassName={styles.sourceSelectField}
                  className={styles.sourceSelectTrigger}
                  value={meetingFilter}
                  onValueChange={(next) => {
                    setMeetingFilter(next);
                    setShowTaskOnMobile(false);
                  }}
                  options={sourceSelectOptions}
                  groups={sourceSelectGroups}
                />
              </div>
            </div>

            <div className={styles.groupSwitch} role="group" aria-label="Group tasks">
              {groupModes.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className={`${styles.groupBtn} ${groupBy === opt.id ? styles.groupBtnActive : ""}`}
                  aria-pressed={groupBy === opt.id}
                  onClick={() => setGroupBy(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
        )}

        {creatingOpen && canCreateInScope && (
          <form className={styles.createCard} aria-label="Create new task" onSubmit={(e) => void handleCreateTask(e)}>
            <div className={styles.createRow}>
              <input
                type="text"
                className={styles.textInput}
                placeholder="Task title (e.g. Gửi đề xuất kỹ thuật trước thứ Sáu)"
                aria-label="New task title"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setCreatingOpen(false);
                  }
                }}
                autoFocus
                required
              />
            </div>
            <div className={styles.createMetaRow}>
              <input
                type="text"
                className={styles.textInput}
                placeholder="Assignee"
                aria-label="New task assignee"
                value={newAssignee}
                onChange={(e) => setNewAssignee(e.target.value)}
              />
              <input
                type="text"
                className={styles.textInput}
                placeholder="Due (YYYY-MM-DD or text)"
                aria-label="New task due date"
                value={newDue}
                onChange={(e) => setNewDue(e.target.value)}
              />
              <Select
                ariaLabel="New task priority"
                size="md"
                fieldClassName={styles.formSelectField}
                className={styles.formSelectTrigger}
                value={newPriority}
                onValueChange={setNewPriority}
                options={CREATE_PRIORITY_SELECT_OPTIONS}
              />
            </div>
            {workspace === "all" && writableWorkspaces.length > 1 && (
              <div className={styles.inlineSelect}>
                <span className={styles.inlineSelectLabel} aria-hidden="true">Save to workspace</span>
                <Select
                  ariaLabel="Save new task to workspace"
                  size="sm"
                  fieldClassName={styles.sourceSelectField}
                  className={styles.sourceSelectTrigger}
                  value={createTargetWs}
                  onValueChange={setCreateTargetWs}
                  options={writableWorkspaceSelectOptions}
                />
              </div>
            )}
            <textarea
              className={styles.noteInput}
              rows={2}
              placeholder="Optional note or context…"
              aria-label="New task note"
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
            />
            <div className={styles.formActions}>
              <button type="submit" className="tina-web-btn-primary" disabled={!newTitle.trim() || creatingBusy}>
                {creatingBusy ? "Saving…" : "Save task"}
              </button>
              <button
                type="button"
                className="tina-web-btn-ghost"
                disabled={creatingBusy}
                onClick={() => setCreatingOpen(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {workspaceError && <p className={styles.alert} role="alert">Shared workspaces are unavailable. {workspaceError}</p>}
        {partialError && <p className={styles.alert} role="status">{partialError}</p>}
        {error && (
          <div className={styles.alert} role="alert">
            <span>{error}</span>
            <button type="button" className="tina-web-btn-ghost" disabled={loading || !!togglingKey} onClick={() => void load()}>
              Reload tasks
            </button>
          </div>
        )}

        <div className={styles.grid} data-mobile-detail={showTaskOnMobile && !!selected}>
          <section className={styles.queue} aria-label="Task list" aria-busy={loading}>
            {loading && tasks.length === 0 ? (
              <LucianSkeletonList count={4} variant="row" label="Loading tasks…" />
            ) : visible.length === 0 ? (
              <div className={styles.empty}>
                <WebIcon name="listChecks" size={24} />
                <h2>{error ? "Tasks unavailable" : isFiltered ? "No matching tasks" : "No tasks yet"}</h2>
                {!error && (
                  isFiltered ? (
                    <button type="button" className="tina-web-btn-ghost" onClick={() => {
                      setQuery("");
                      setAssignedToMe(false);
                      setMeetingFilter("all");
                      changeFilter("all");
                      if (workspace !== "all") changeWorkspace("all");
                    }}>
                      Clear filters
                    </button>
                  ) : (
                    <p>Action items from completed meetings sync here automatically, or click New task to add one.</p>
                  )
                )}
              </div>
            ) : groupBy === "list" ? (
              <LucianTaskChecklist
                tasks={visible.map((task) => ({
                  path: task.key,
                  title: task.title,
                  state: task.state,
                  done: isTaskDone(task.state),
                  priority: task.priority,
                  readOnly: !task.workspaceWritable,
                  checkLabel: rowCheckLabel(task),
                  meta: [
                    showWorkspaceBadges ? task.workspaceLabel : "",
                    task.meetingTitle ?? "",
                    task.assignee ?? "",
                    task.due ? `Due ${task.due}` : "",
                    task.priority,
                  ].filter(Boolean),
                }))}
                totalCount={tasks.length}
                doneCount={doneCount}
                selectedPath={selected?.key ?? null}
                togglingPath={togglingKey}
                readOnly={false}
                onSelect={(key, button) => {
                  selectedButtonRef.current = button;
                  setSelectedKey(key);
                  setEditingKey(null);
                  setConfirmDeleteKey(null);
                  setShowTaskOnMobile(true);
                }}
                onToggleDone={(key, nextDone) => void handleToggleDone(key, nextDone)}
              />
            ) : (
              <div className={styles.groupedWrap}>
                {groupedSections.map((section) => {
                  const sectionDoneCount = section.tasks.filter((t) => isTaskDone(t.state)).length;
                  const sectionWritableCount = section.tasks.filter((t) => t.workspaceWritable).length;
                  const sectionPendingWritable = section.tasks.filter(
                    (t) => t.workspaceWritable && !isTaskDone(t.state),
                  ).length;
                  const sectionDoneWritable = section.tasks.filter(
                    (t) => t.workspaceWritable && isTaskDone(t.state),
                  ).length;
                  const sectionBusy = batchBusyGroupKey === section.key;
                  const sectionStatus =
                    section.tasks.length > 0 && sectionDoneCount === section.tasks.length
                      ? "done"
                      : sectionDoneCount > 0
                        ? "in_progress"
                        : "todo";

                  const seenPeople = new Set<string>();
                  const sectionPeople: PinTaskPerson[] = [];
                  for (const task of section.tasks) {
                    for (const name of extractTaskAssignees(task.assignee)) {
                      const lower = name.toLowerCase();
                      if (seenPeople.has(lower)) continue;
                      seenPeople.add(lower);
                      sectionPeople.push({ name });
                    }
                  }

                  const sectionMenuItems: PinTaskMenuItem[] | undefined =
                    sectionWritableCount > 0
                      ? [
                          {
                            id: "mark-all-complete",
                            label: "Mark all complete",
                            icon: <WebIcon name="check" size={14} />,
                            disabled: sectionBusy || !!togglingKey || sectionPendingWritable === 0,
                            onSelect: () => void handleBatchToggleGroup(section.key, section.tasks, true),
                          },
                          {
                            id: "reopen-all",
                            label: "Reset all to open",
                            icon: <WebIcon name="rotateCcw" size={14} />,
                            disabled: sectionBusy || !!togglingKey || sectionDoneWritable === 0,
                            onSelect: () => void handleBatchToggleGroup(section.key, section.tasks, false),
                          },
                        ]
                      : undefined;

                  const sectionItems: PinTaskItem[] = section.tasks.map((task) => {
                    const done = isTaskDone(task.state);
                    const isSel = selected?.key === task.key;
                    const busy = togglingKey === task.key || sectionBusy;
                    const metaParts = [
                      showWorkspaceBadges && groupBy !== "workspace" ? task.workspaceLabel : "",
                      groupBy !== "meeting" ? (task.meetingTitle ?? "") : "",
                      task.assignee ?? "",
                      task.due ? `Due ${task.due}` : "",
                      task.priority,
                    ].filter(Boolean);
                    return {
                      id: task.key,
                      label: task.title,
                      done,
                      selected: isSel,
                      busy,
                      disabled: !task.workspaceWritable || !!togglingKey || !!batchBusyGroupKey,
                      checkAriaLabel: rowCheckLabel(task),
                      onToggle: () => void handleToggleDone(task.key, !done),
                      onSelect: (button) => {
                        selectedButtonRef.current = button;
                        setSelectedKey(task.key);
                        setEditingKey(null);
                        setConfirmDeleteKey(null);
                        setShowTaskOnMobile(true);
                      },
                      meta:
                        metaParts.length > 0 ? (
                          <span className={styles.groupRowMeta}>
                            {metaParts.map((part, idx) => (
                              <span key={idx}>{part}</span>
                            ))}
                          </span>
                        ) : undefined,
                    };
                  });

                  const groupIcon =
                    groupBy === "meeting" ? (
                      <WebIcon name="video" size={15} />
                    ) : groupBy === "workspace" ? (
                      <WebIcon name="layers" size={15} />
                    ) : (
                      <WebIcon name="clock" size={15} />
                    );

                  return (
                    <PinTaskCard
                      key={section.key}
                      variant="compact"
                      testId={`task-group-card-${section.key}`}
                      headingLevel={3}
                      icon={groupIcon}
                      title={section.label}
                      headerBadge={
                        <>
                          <span className={styles.groupCount}>{section.tasks.length}</span>
                          {section.readOnly && <span className={styles.groupReadOnly}>Read only</span>}
                        </>
                      }
                      headerActions={
                        <>
                          {section.meetingId && (
                            <button
                              type="button"
                              className={styles.groupLinkBtn}
                              onClick={() => openTaskMeeting(section.meetingId!)}
                            >
                              <span>Open meeting</span>
                              <WebIcon name="chevronRight" size={13} />
                            </button>
                          )}
                          {section.workspaceValue !== undefined && (
                            <button
                              type="button"
                              className={styles.groupLinkBtn}
                              onClick={() => changeWorkspace(section.workspaceValue!)}
                            >
                              <span>Focus workspace</span>
                              <WebIcon name="chevronRight" size={13} />
                            </button>
                          )}
                        </>
                      }
                      menuItems={sectionMenuItems}
                      items={sectionItems}
                      itemsAriaLabel={`${section.label} tasks`}
                      progressLabel={`${section.label} progress`}
                      status={{
                        value: sectionStatus,
                        options: GROUP_STATUS_OPTIONS,
                        readOnly: true,
                      }}
                      people={sectionPeople}
                      maxPeople={4}
                    />
                  );
                })}
              </div>
            )}
          </section>

          <section className={styles.detail} aria-label="Task details" ref={taskDetailRef} tabIndex={-1}>
            {selected ? (
              <>
                <button type="button" className={`tina-web-btn-ghost ${styles.back}`} onClick={() => {
                  setShowTaskOnMobile(false);
                  window.requestAnimationFrame(() => selectedButtonRef.current?.focus());
                }}>
                  <WebIcon name="arrowLeft" size={14} />
                  Back to tasks
                </button>

                {selected.meetingId && (
                  <div className={styles.sourceStrip} aria-label="Source meeting">
                    <div className={styles.sourceBannerInfo}>
                      <span className={styles.sourceBadge}>Meeting</span>
                      <span className={styles.sourceTitle}>{selected.meetingTitle || `Meeting #${selected.meetingId}`}</span>
                    </div>
                    <button
                      type="button"
                      className={styles.sourceJumpBtn}
                      onClick={() => openTaskMeeting(selected.meetingId!, selected.segmentId)}
                    >
                      <WebIcon name="play" size={11} />
                      <span>{selected.segmentId ? "Jump to transcript" : "Open meeting"}</span>
                    </button>
                  </div>
                )}

                {selected.state === "draft" && selected.workspaceWritable && !isEditingSelected && (
                  <div className={styles.draftStrip}>
                    <span>Draft task awaiting confirmation</span>
                    <div className={styles.draftActions}>
                      <button
                        type="button"
                        className="tina-web-btn-primary"
                        disabled={togglingKey === selected.key}
                        onClick={() => void handleConfirmDraft(selected)}
                      >
                        <WebIcon name="check" size={14} />
                        <span>Confirm task</span>
                      </button>
                      <button
                        type="button"
                        className="tina-web-btn-ghost"
                        disabled={deletingKey === selected.key}
                        onClick={() => void handleDeleteTask(selected)}
                      >
                        <WebIcon name="close" size={14} />
                        <span>Dismiss</span>
                      </button>
                    </div>
                  </div>
                )}

                {isEditingSelected ? (
                  <form className={styles.editForm} aria-label="Edit task" onSubmit={(e) => void handleSaveEdit(e, selected)}>
                    <label className={styles.editField}>
                      <span>Title</span>
                      <input
                        type="text"
                        className={styles.textInput}
                        aria-label="Edit task title"
                        value={editTitle}
                        onChange={(e) => setEditTitle(e.target.value)}
                        autoFocus
                        required
                      />
                    </label>
                    <div className={styles.editMetaGrid}>
                      <label className={styles.editField}>
                        <span>Status</span>
                        <select
                          className={styles.selectInput}
                          aria-label="Edit task status"
                          value={editState}
                          onChange={(e) => setEditState(e.target.value)}
                        >
                          <option value="open">Open</option>
                          <option value="in_progress">In Progress</option>
                          <option value="draft">Draft</option>
                          <option value="done">Done</option>
                        </select>
                      </label>
                      <label className={styles.editField}>
                        <span>Assignee</span>
                        <input
                          type="text"
                          className={styles.textInput}
                          aria-label="Edit task assignee"
                          placeholder="Unassigned"
                          value={editAssignee}
                          onChange={(e) => setEditAssignee(e.target.value)}
                        />
                      </label>
                      <label className={styles.editField}>
                        <span>Due</span>
                        <input
                          type="text"
                          className={styles.textInput}
                          aria-label="Edit task due date"
                          placeholder="YYYY-MM-DD or text"
                          value={editDue}
                          onChange={(e) => setEditDue(e.target.value)}
                        />
                      </label>
                      <label className={styles.editField}>
                        <span>Priority</span>
                        <select
                          className={styles.selectInput}
                          aria-label="Edit task priority"
                          value={editPriority}
                          onChange={(e) => setEditPriority(e.target.value)}
                        >
                          <option value="">None</option>
                          <option value="low">Low</option>
                          <option value="medium">Medium</option>
                          <option value="high">High</option>
                          <option value="urgent">Urgent</option>
                        </select>
                      </label>
                    </div>
                    <label className={styles.editField}>
                      <span>Note</span>
                      <textarea
                        className={styles.noteInput}
                        aria-label="Edit task note"
                        rows={4}
                        value={editBody}
                        onChange={(e) => setEditBody(e.target.value)}
                      />
                    </label>
                    <div className={styles.formActions}>
                      <button type="submit" className="tina-web-btn-primary" disabled={!editTitle.trim() || savingEdit}>
                        {savingEdit ? "Saving…" : "Save changes"}
                      </button>
                      <button
                        type="button"
                        className="tina-web-btn-ghost"
                        disabled={savingEdit}
                        onClick={() => setEditingKey(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : (
                  <PinTaskCard
                    embedded
                    testId="task-detail-pin-card"
                    headingLevel={2}
                    icon={<WebIcon name={selected.meetingId ? "video" : "tasks"} size={18} />}
                    title={selected.title}
                    headerActions={
                      selected.workspaceWritable ? (
                        <div className={styles.detailTitleActions}>
                          <button
                            type="button"
                            className="tina-web-btn-ghost"
                            aria-label="Edit task"
                            onClick={() => startEditing(selected)}
                          >
                            <WebIcon name="edit" size={13} />
                            <span>Edit</span>
                          </button>
                          {confirmDeleteKey === selected.key ? (
                            <div className={styles.confirmDeleteRow}>
                              <button
                                type="button"
                                className={styles.dangerBtn}
                                disabled={deletingKey === selected.key}
                                onClick={() => void handleDeleteTask(selected)}
                              >
                                {deletingKey === selected.key ? "Deleting…" : "Confirm delete"}
                              </button>
                              <button
                                type="button"
                                className="tina-web-btn-ghost"
                                disabled={deletingKey === selected.key}
                                onClick={() => setConfirmDeleteKey(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="tina-web-btn-ghost"
                              aria-label="Delete task"
                              onClick={() => setConfirmDeleteKey(selected.key)}
                            >
                              <WebIcon name="trash" size={13} />
                              <span>Delete</span>
                            </button>
                          )}
                        </div>
                      ) : (
                        <span className={styles.readOnly}><WebIcon name="eye" size={14} />Read only</span>
                      )
                    }
                    menuItems={
                      selected.workspaceWritable
                        ? [
                            ...(selectedSubtasks.length > 0
                              ? [
                                  {
                                    id: "complete-all-subtasks",
                                    label: "Mark all complete",
                                    icon: <WebIcon name="check" size={14} />,
                                    disabled:
                                      togglingKey === selected.key ||
                                      selectedSubtasks.every((s) => s.done),
                                    onSelect: () => void handleBulkSubtasks(selected, true),
                                  },
                                  {
                                    id: "reset-subtasks",
                                    label: "Reset subtasks",
                                    icon: <WebIcon name="rotateCcw" size={14} />,
                                    disabled:
                                      togglingKey === selected.key ||
                                      selectedSubtasks.every((s) => !s.done),
                                    onSelect: () => void handleBulkSubtasks(selected, false),
                                  },
                                ]
                              : []),
                            {
                              id: "toggle-task-done",
                              label: isTaskDone(selected.state) ? "Reopen task" : "Mark task complete",
                              icon: <WebIcon name={isTaskDone(selected.state) ? "rotateCcw" : "check"} size={14} />,
                              disabled: togglingKey === selected.key,
                              onSelect: () => void handleToggleDone(selected.key, !isTaskDone(selected.state)),
                            },
                          ]
                        : undefined
                    }
                    items={selectedSubtasks.map((sub) => ({
                      id: `${selected.key}-sub-${sub.index}`,
                      label: sub.label,
                      done: sub.done,
                      busy: togglingKey === selected.key,
                      disabled: !selected.workspaceWritable || !!togglingKey,
                      checkAriaLabel: sub.done
                        ? `Mark subtask "${sub.label}" as open`
                        : `Mark subtask "${sub.label}" as done`,
                      onToggle: () => void handleToggleSubtask(selected, sub.index, !sub.done),
                    }))}
                    itemsAriaLabel="Task subtasks"
                    progressLabel="Subtask progress"
                    addSlot={
                      selected.workspaceWritable ? (
                        <form
                          className={styles.subtaskAddForm}
                          onSubmit={(e) => void handleAddSubtask(e, selected)}
                        >
                          <input
                            type="text"
                            className={styles.subtaskInput}
                            aria-label="Add subtask"
                            placeholder="Add a subtask…"
                            value={newSubtaskDraft}
                            disabled={addingSubtask || togglingKey === selected.key}
                            onChange={(e) => setNewSubtaskDraft(e.target.value)}
                          />
                          <button
                            type="submit"
                            className={styles.subtaskAddBtn}
                            disabled={addingSubtask || togglingKey === selected.key || !newSubtaskDraft.trim()}
                          >
                            <WebIcon name="plus" size={13} />
                            <span>{addingSubtask ? "Adding…" : "Add"}</span>
                          </button>
                        </form>
                      ) : undefined
                    }
                    priority={{
                      value: normalizeTaskPriorityValue(selected.priority),
                      options: TASK_PRIORITY_OPTIONS,
                      readOnly: !selected.workspaceWritable,
                      disabled: togglingKey === selected.key,
                      onChange: (next) => void handleInlinePriorityChange(selected, next),
                    }}
                    status={{
                      value: normalizeTaskStatusValue(selected.state),
                      options: TASK_STATUS_OPTIONS,
                      readOnly: !selected.workspaceWritable,
                      disabled: togglingKey === selected.key,
                      onChange: (next) => void handleInlineStatusChange(selected, next),
                    }}
                    extraProperties={selectedExtraProperties}
                    people={selectedPeople}
                  >
                    {selectedRemainingBody ? (
                      <div className={styles.note}>
                        <Markdown>{selectedRemainingBody}</Markdown>
                      </div>
                    ) : selectedSubtasks.length === 0 ? (
                      <div className={styles.note}>
                        <p>No additional details in this task note.</p>
                      </div>
                    ) : null}
                  </PinTaskCard>
                )}

                <footer className={styles.detailFooter}>
                  <button
                    type="button"
                    className="tina-web-btn-ghost"
                    disabled={!selected.workspaceWritable}
                    onClick={() => onAskTina(
                      selected.workspaceSlug
                        ? `Update task in ${selected.workspaceKind === "shared" ? "shared " : ""}workspace "${selected.workspaceSlug}" at ${selected.path}: `
                        : `Update task @file:${selected.path}: `,
                      "draft",
                    )}
                  >
                    <WebIcon name="tinaAsk" size={15} />
                    Ask Tina to update
                  </button>
                  <details>
                    <summary>Workspace file</summary>
                    <code>{selected.workspaceSlug ? `${selected.workspaceSlug}/${selected.path}` : selected.path}</code>
                  </details>
                </footer>
              </>
            ) : (
              <div className={styles.empty}>
                <WebIcon name="fileText" size={24} />
                <h2>Task details</h2>
                <p>{loading ? "Loading workspace tasks…" : "Select a task to read its note."}</p>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
