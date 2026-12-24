"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowDownWideNarrow, Check, Rows3, SlidersHorizontal, Star, X } from "lucide-react";
import { usePublishTinaUiState } from "./TinaCopilotProvider";
import { WebIcon } from "./Icons";
import { LucianSkeletonList } from "./lucian/LucianSkeletonCard";
import {
  taskBoardColumn,
  TasksBoardView,
  type BoardColumnId,
  type BoardSwimlaneMode,
  type WipLimitsMap,
} from "./TasksBoardView";
import { TaskDetailDrawer } from "./TaskDetailDrawer";
import { CreateTaskModal } from "./CreateTaskModal";
import { emitWebToast } from "./lucian/webToast";
import { patchFrontmatterField } from "./knowledgeFriendly";
import { Select, type SelectOption } from "../ui-kit/Select";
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
import { ApiError, presentError } from "../surfaces/apiClient";
import {
  appendMarkdownCommentInContent,
  appendMarkdownSubtaskInContent,
  applyTaskDocumentEdits,
  buildStandaloneTaskMarkdown,
  buildWorkspaceCatalog,
  classifyTaskDueBucket,
  deleteMarkdownCommentInContent,
  extractCommentsSection,
  isTaskDone,
  isTaskHighPriority,
  matchesAssignedToMe,
  parseMarkdownSubtasks,
  parseWorkspaceTaskFile,
  PERSONAL_WORKSPACE_KEY,
  sortWorkspaceTasks,
  stripMarkdownCommentsSection,
  TASK_FILE_RE,
  toggleMarkdownSubtaskInContent,
  updateMarkdownCommentInContent,
  type TaskSortMode,
  type WorkspaceCatalogEntry,
  type WorkspaceTaskItem,
} from "./tasksViewHelpers";
import styles from "./tasksView.module.css";

const MAX_READ_CONCURRENCY = 6;

const BOARD_STATUS_LABELS: Record<string, string> = {
  draft: "Draft",
  open: "Open",
  in_progress: "In Progress",
  done: "Done",
};

const TASK_SWIMLANE_STORAGE_KEY = "tina.tasks.boardSwimlane";
const TASK_WIP_STORAGE_KEY = "tina.tasks.wipLimits";
const DEFAULT_WIP_LIMITS: WipLimitsMap = { in_progress: 8 };

type TaskPriorityFilter = "all" | "high+" | "urgent" | "high" | "medium" | "low";
type ToolbarMenuId = "lanes" | "sort" | "filter" | null;

const SORT_MENU_OPTIONS: ReadonlyArray<{ value: TaskSortMode; label: string }> = [
  { value: "default", label: "Manual order" },
  { value: "priority", label: "Priority" },
  { value: "due", label: "Due date" },
  { value: "title", label: "Title" },
];

const PRIORITY_FILTER_OPTIONS: ReadonlyArray<{ value: TaskPriorityFilter; label: string }> = [
  { value: "all", label: "All priorities" },
  { value: "high+", label: "High & Urgent" },
  { value: "urgent", label: "Urgent" },
  { value: "high", label: "High" },
  { value: "medium", label: "Medium" },
  { value: "low", label: "Low" },
];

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
  const [selectedKey, setSelectedKey] = useState<string | null>(() => {
    if (typeof window === "undefined") return null;
    return new URLSearchParams(window.location.search).get("task");
  });
  const prefersReduced = useReducedMotion();
  const [assignedToMe, setAssignedToMe] = useState(false);
  const [overdueOnly, setOverdueOnly] = useState(false);
  const [priorityFilter, setPriorityFilter] = useState<TaskPriorityFilter>("all");
  const [starredOnly, setStarredOnly] = useState(false);
  const [sortBy, setSortBy] = useState<TaskSortMode>("default");
  const [openMenu, setOpenMenu] = useState<ToolbarMenuId>(null);
  const menuGroupRef = useRef<HTMLDivElement>(null);
  const lanesBtnRef = useRef<HTMLButtonElement>(null);
  const sortBtnRef = useRef<HTMLButtonElement>(null);
  const filterBtnRef = useRef<HTMLButtonElement>(null);
  const [boardSwimlane, setBoardSwimlane] = useState<BoardSwimlaneMode>(() => {
    if (typeof window === "undefined") return "none";
    const fromUrl = new URLSearchParams(window.location.search).get("swimlane");
    if (fromUrl === "workspace" || fromUrl === "meeting" || fromUrl === "none") return fromUrl;
    try {
      const saved = window.localStorage.getItem(TASK_SWIMLANE_STORAGE_KEY);
      if (saved === "workspace" || saved === "meeting") return saved;
    } catch {
      /* ignore storage errors */
    }
    return "none";
  });
  const [wipLimits, setWipLimits] = useState<WipLimitsMap>(() => {
    if (typeof window === "undefined") return DEFAULT_WIP_LIMITS;
    try {
      const raw = window.localStorage.getItem(TASK_WIP_STORAGE_KEY);
      if (!raw) return DEFAULT_WIP_LIMITS;
      const parsed = JSON.parse(raw) as WipLimitsMap;
      return parsed && typeof parsed === "object" ? parsed : DEFAULT_WIP_LIMITS;
    } catch {
      return DEFAULT_WIP_LIMITS;
    }
  });
  const [meetingFilter, setMeetingFilter] = useState<string>("all");
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return Boolean(new URLSearchParams(window.location.search).get("task"));
  });
  const searchInputRef = useRef<HTMLInputElement>(null);
  const selectedButtonRef = useRef<HTMLButtonElement | null>(null);
  const writeInProgress = useRef(false);
  const [query, setQuery] = useState("");
  const tasksUiState = useMemo(
    () => ({
      tasks_filter: {
        status: "all" as const,
        workspace: workspace === "" ? "personal" : workspace,
        ...(query.trim() ? { search: query.trim() } : {}),
      },
    }),
    [query, workspace],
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
  const [newState, setNewState] = useState<BoardColumnId>("open");
  const [newNote, setNewNote] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [commentBusy, setCommentBusy] = useState(false);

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
      const taskParam = params.get("task");
      if (taskParam) {
        setSelectedKey(taskParam);
        setDrawerOpen(true);
      } else {
        setDrawerOpen(false);
      }
      const wsParam = params.get("ws");
      if (wsParam === "personal") setWorkspace("");
      else if (wsParam && wsParam.trim()) setWorkspace(wsParam.trim());
      else setWorkspace("all");
    };
    syncFromUrl();
    window.addEventListener("popstate", syncFromUrl);
    return () => window.removeEventListener("popstate", syncFromUrl);
  }, []);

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
      setSelectedKey((cur) => (cur && merged.some((i) => i.key === cur) ? cur : null));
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
      if (!task.workspaceWritable || writeInProgress.current) return;
      const reqWorkspace = workspace;
      const targetSlug = task.workspaceSlug;
      const prevState = task.state;
      const prevDone = task.done;
      const nextDone = isTaskDone(nextStatus);
      const label = BOARD_STATUS_LABELS[nextStatus] ?? nextStatus;

      writeInProgress.current = true;
      setTogglingKey(task.key);
      setError(null);
      // Optimistically move card / update status right away; roll back on error.
      setTasks((cur) => cur.map((item) => (item.key === task.key ? { ...item, state: nextStatus, done: nextDone } : item)));

      try {
        const doc = targetSlug
          ? await readWorkspaceDocument(task.path, { slug: targetSlug })
          : await readWorkspaceDocument(task.path);
        let patched = patchFrontmatterField(doc.content, "status", nextStatus);
        patched = patchFrontmatterField(patched, "state", nextStatus);
        patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
        await saveWorkspaceDocument({
          path: task.path,
          ...(targetSlug ? { slug: targetSlug } : {}),
          content: patched,
          expected_sha256: doc.sha256,
          commit: false,
          commit_message: `Set status ${nextStatus} on ${task.title.slice(0, 100)}`,
        });
        window.dispatchEvent(
          new CustomEvent("tina:tasks-changed", {
            detail: {
              source: "tasks-view",
              path: task.path,
              workspace: targetSlug || "personal",
              done: nextDone,
            },
          }),
        );
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          loadVersion.current += 1;
          emitWebToast(`Moved to ${label}`);
        }
      } catch (err) {
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          setTasks((cur) => cur.map((item) => (item.key === task.key ? { ...item, state: prevState, done: prevDone } : item)));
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

  const handleToggleStar = useCallback(
    async (task: WorkspaceTaskItem) => {
      if (!task.workspaceWritable || writeInProgress.current) return;
      const reqWorkspace = workspace;
      const targetSlug = task.workspaceSlug;
      const prevStarred = Boolean(task.starred);
      const nextStarred = !prevStarred;
      writeInProgress.current = true;
      setTogglingKey(task.key);
      setError(null);
      setTasks((cur) => cur.map((item) => (item.key === task.key ? { ...item, starred: nextStarred } : item)));
      try {
        const doc = targetSlug
          ? await readWorkspaceDocument(task.path, { slug: targetSlug })
          : await readWorkspaceDocument(task.path);
        let patched = patchFrontmatterField(doc.content, "starred", nextStarred ? "true" : "");
        patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
        await saveWorkspaceDocument({
          path: task.path,
          ...(targetSlug ? { slug: targetSlug } : {}),
          content: patched,
          expected_sha256: doc.sha256,
          commit: false,
          commit_message: `${nextStarred ? "Star" : "Unstar"} task ${task.title.slice(0, 100)}`,
        });
        window.dispatchEvent(new CustomEvent("tina:tasks-changed", { detail: { source: "tasks-view" } }));
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          loadVersion.current += 1;
          emitWebToast(nextStarred ? "Added to favorites" : "Removed from favorites");
        }
      } catch (err) {
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          setTasks((cur) => cur.map((item) => (item.key === task.key ? { ...item, starred: prevStarred } : item)));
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

  const handleSetWipLimit = useCallback((colId: BoardColumnId, limit: number | null) => {
    setWipLimits((cur) => {
      const next = { ...cur, [colId]: limit };
      try {
        window.localStorage.setItem(TASK_WIP_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore storage errors */
      }
      return next;
    });
  }, []);

  const changeBoardSwimlane = useCallback((next: BoardSwimlaneMode) => {
    setBoardSwimlane(next);
    try {
      window.localStorage.setItem(TASK_SWIMLANE_STORAGE_KEY, next);
    } catch {
      /* ignore storage errors */
    }
    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (next === "none") url.searchParams.delete("swimlane");
      else url.searchParams.set("swimlane", next);
      if (url.href !== window.location.href) {
        window.history.replaceState(window.history.state, "", url);
      }
    }
  }, []);

  const handleInlineDueChange = useCallback(
    async (task: WorkspaceTaskItem, nextDue: string): Promise<boolean> => {
      return handleQuickPatchTask(
        task,
        (content) => {
          let patched = patchFrontmatterField(content, "due", nextDue);
          patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
          return patched;
        },
        `Set due date on ${task.title.slice(0, 100)}`,
        nextDue ? `Due date set to ${nextDue}` : "Due date cleared",
      );
    },
    [handleQuickPatchTask],
  );

  const handleInlineAssigneeChange = useCallback(
    async (task: WorkspaceTaskItem, nextAssignee: string): Promise<boolean> => {
      return handleQuickPatchTask(
        task,
        (content) => {
          let patched = patchFrontmatterField(content, "assignee", nextAssignee);
          patched = patchFrontmatterField(patched, "assignee_label", "");
          patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
          return patched;
        },
        `Set assignee on ${task.title.slice(0, 100)}`,
        nextAssignee ? `Assigned to ${nextAssignee}` : "Assignee cleared",
      );
    },
    [handleQuickPatchTask],
  );

  const handleConfirmDraft = useCallback(
    async (task: WorkspaceTaskItem) => {
      if (!task.workspaceWritable || writeInProgress.current) return;
      const reqWorkspace = workspace;
      const targetSlug = task.workspaceSlug;
      const prevState = task.state;
      const prevDone = task.done;
      writeInProgress.current = true;
      setTogglingKey(task.key);
      setError(null);
      setTasks((cur) => cur.map((t) => (t.key === task.key ? { ...t, state: "open", done: false } : t)));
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
        emitWebToast({ message: `Confirmed “${task.title}”`, tone: "success" });
      } catch (err) {
        if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
          setTasks((cur) => cur.map((t) => (t.key === task.key ? { ...t, state: prevState, done: prevDone } : t)));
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
        state: newState,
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
      setNewState("open");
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
    setEditBody(stripMarkdownCommentsSection(task.body ?? ""));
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
      const docBody = doc.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
      const preservedComments = extractCommentsSection(docBody);
      const cleanNoteBody = stripMarkdownCommentsSection(editBody);
      const mergedBody = preservedComments
        ? (cleanNoteBody ? `${cleanNoteBody}\n\n${preservedComments}` : preservedComments)
        : cleanNoteBody;
      const patched = applyTaskDocumentEdits(doc.content, {
        title: cleanTitle,
        state: editState,
        assignee: editAssignee,
        due: editDue,
        priority: editPriority,
        body: mergedBody,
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
      setTasks((cur) => cur.filter((item) => item.key !== task.key));
      if (selectedKey === task.key) {
        setSelectedKey(null);
        setDrawerOpen(false);
        if (typeof window !== "undefined") {
          const url = new URL(window.location.href);
          url.searchParams.delete("task");
          if (url.href !== window.location.href) {
            window.history.replaceState(window.history.state, "", url);
          }
        }
      }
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

  const overdueCount = useMemo(
    () => tasks.filter((t) => !isTaskDone(t.state) && classifyTaskDueBucket(t.due) === "overdue").length,
    [tasks],
  );
  const highPriorityCount = useMemo(
    () => tasks.filter((t) => !isTaskDone(t.state) && isTaskHighPriority(t.priority)).length,
    [tasks],
  );
  const starredCount = useMemo(
    () => tasks.filter((t) => Boolean(t.starred)).length,
    [tasks],
  );

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = tasks.filter((t) => {
      const done = isTaskDone(t.state);
      if (assignedToMe && !matchesAssignedToMe(t.assignee, currentUserName, currentUserEmail)) return false;
      if (overdueOnly && (done || classifyTaskDueBucket(t.due) !== "overdue")) return false;
      if (priorityFilter === "high+" && !isTaskHighPriority(t.priority)) return false;
      if (
        priorityFilter !== "all"
        && priorityFilter !== "high+"
        && t.priority.trim().toLowerCase() !== priorityFilter
      ) {
        return false;
      }
      if (starredOnly && !t.starred) return false;
      if (meetingFilter === "from-meetings" && !t.meetingId) return false;
      if (meetingFilter === "standalone" && t.meetingId) return false;
      if (meetingFilter.startsWith("meeting:") && t.meetingId !== meetingFilter.slice("meeting:".length)) return false;
      if (!q) return true;
      return `${t.title} ${t.state} ${t.assignee ?? ""} ${t.workspaceLabel} ${t.meetingTitle ?? ""} ${t.due ?? ""} ${t.body}`
        .toLowerCase()
        .includes(q);
    });
    return sortWorkspaceTasks(filtered, sortBy);
  }, [assignedToMe, currentUserEmail, currentUserName, meetingFilter, overdueOnly, priorityFilter, query, sortBy, starredOnly, tasks]);

  const handleSubmitComment = useCallback(
    async (task: WorkspaceTaskItem, rawText: string): Promise<boolean> => {
      const text = rawText.trim();
      if (!text || !task.workspaceWritable || commentBusy || writeInProgress.current) return false;
      const author = (currentUserName || currentUserEmail || "You").trim();
      setCommentBusy(true);
      try {
        return await handleQuickPatchTask(
          task,
          (content) => appendMarkdownCommentInContent(content, { author, text }),
          `Add comment on ${task.title.slice(0, 100)}`,
          "Comment added",
        );
      } finally {
        if (mountedRef.current) setCommentBusy(false);
      }
    },
    [commentBusy, currentUserEmail, currentUserName, handleQuickPatchTask],
  );

  const handleUpdateComment = useCallback(
    async (task: WorkspaceTaskItem, commentIndex: number, rawText: string): Promise<boolean> => {
      const text = rawText.trim();
      if (!text || !task.workspaceWritable || commentBusy || writeInProgress.current) return false;
      setCommentBusy(true);
      try {
        return await handleQuickPatchTask(
          task,
          (content) => updateMarkdownCommentInContent(content, commentIndex, text),
          `Edit comment on ${task.title.slice(0, 100)}`,
          "Comment updated",
        );
      } finally {
        if (mountedRef.current) setCommentBusy(false);
      }
    },
    [commentBusy, handleQuickPatchTask],
  );

  const handleDeleteComment = useCallback(
    async (task: WorkspaceTaskItem, commentIndex: number): Promise<boolean> => {
      if (!task.workspaceWritable || commentBusy || writeInProgress.current) return false;
      setCommentBusy(true);
      try {
        return await handleQuickPatchTask(
          task,
          (content) => deleteMarkdownCommentInContent(content, commentIndex),
          `Delete comment on ${task.title.slice(0, 100)}`,
          "Comment deleted",
        );
      } finally {
        if (mountedRef.current) setCommentBusy(false);
      }
    },
    [commentBusy, handleQuickPatchTask],
  );

  const handleCopyTaskLink = useCallback(async (task: WorkspaceTaskItem): Promise<boolean> => {
    if (typeof window === "undefined") return false;
    const url = new URL(window.location.href);
    url.searchParams.set("nav", "tasks");
    url.searchParams.delete("view");
    url.searchParams.set("task", task.key);
    try {
      await navigator.clipboard.writeText(url.toString());
      emitWebToast("Task link copied");
      return true;
    } catch {
      emitWebToast({ message: "Could not copy link", tone: "error" });
      return false;
    }
  }, []);

  const setTaskInUrl = useCallback((taskKey: string | null) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (taskKey) url.searchParams.set("task", taskKey);
    else url.searchParams.delete("task");
    if (url.href !== window.location.href) {
      window.history.replaceState(window.history.state, "", url);
    }
  }, []);

  useEffect(() => {
    if (!openMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && menuGroupRef.current?.contains(target)) return;
      setOpenMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      const prev = openMenu;
      setOpenMenu(null);
      if (prev === "lanes") lanesBtnRef.current?.focus({ preventScroll: true });
      else if (prev === "sort") sortBtnRef.current?.focus({ preventScroll: true });
      else if (prev === "filter") filterBtnRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [openMenu]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || drawerOpen || editingKey || openMenu || creatingOpen) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) {
        return;
      }
      if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key.toLowerCase() === "n" && canCreateInScope) {
        e.preventDefault();
        setNewState("open");
        setCreatingOpen(true);
        setError(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canCreateInScope, creatingOpen, drawerOpen, editingKey, openMenu]);

  const openBoardDrawer = useCallback((task: WorkspaceTaskItem, trigger?: HTMLButtonElement | null) => {
    if (trigger) selectedButtonRef.current = trigger;
    setSelectedKey(task.key);
    setEditingKey(null);
    setConfirmDeleteKey(null);
    setDrawerOpen(true);
    setTaskInUrl(task.key);
  }, [setTaskInUrl]);

  const closeBoardDrawer = useCallback(() => {
    setDrawerOpen(false);
    setEditingKey(null);
    setConfirmDeleteKey(null);
    setTaskInUrl(null);
    window.requestAnimationFrame(() => selectedButtonRef.current?.focus({ preventScroll: true }));
  }, [setTaskInUrl]);

  const handleMoveTaskToWorkspace = useCallback(
    async (
      task: WorkspaceTaskItem,
      targetWorkspaceValue: string,
      nextStatus?: BoardColumnId,
    ): Promise<boolean> => {
      if (!task.workspaceWritable || writeInProgress.current) return false;
      const targetEntry = writableWorkspaces.find((entry) => entry.value === targetWorkspaceValue);
      if (!targetEntry || !targetEntry.writable) {
        emitWebToast({ message: "Choose a writable destination workspace.", tone: "error" });
        return false;
      }

      const sourceSlug = task.workspaceSlug;
      const sourceWsValue = sourceSlug ?? "";
      if (sourceWsValue === targetEntry.value) {
        if (nextStatus && taskBoardColumn(task.state) !== nextStatus) {
          await handleInlineStatusChange(task, nextStatus);
        }
        return true;
      }

      const reqWorkspace = workspace;
      writeInProgress.current = true;
      setTogglingKey(task.key);
      setError(null);

      try {
        const doc = sourceSlug
          ? await readWorkspaceDocument(task.path, { slug: sourceSlug })
          : await readWorkspaceDocument(task.path);

        let nextContent = doc.content;
        if (nextStatus && taskBoardColumn(task.state) !== nextStatus) {
          nextContent = patchFrontmatterField(nextContent, "status", nextStatus);
          nextContent = patchFrontmatterField(nextContent, "state", nextStatus);
        }
        nextContent = patchFrontmatterField(nextContent, "updated", new Date().toISOString());

        let saved: { sha256: string; commit: string | null; commit_error: string | null };
        try {
          saved = await saveWorkspaceDocument({
            path: task.path,
            ...(targetEntry.slug ? { slug: targetEntry.slug } : {}),
            content: nextContent,
            expected_sha256: null,
            commit: false,
            commit_message: `Move task ${task.title.slice(0, 100)} to ${targetEntry.label}`,
          });
        } catch (saveErr) {
          const msg =
            saveErr instanceof ApiError && saveErr.status === 409
              ? `A task with the same file already exists in ${targetEntry.label}.`
              : presentError(saveErr).headline;
          if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
            setError(msg);
            emitWebToast({ message: msg, tone: "error" });
          }
          return false;
        }

        try {
          await deleteWorkspaceDocument({
            path: task.path,
            expected_sha256: doc.sha256,
            ...(sourceSlug ? { slug: sourceSlug } : {}),
          });
        } catch (delErr) {
          let rolledBack = false;
          try {
            await deleteWorkspaceDocument({
              path: task.path,
              expected_sha256: saved.sha256,
              ...(targetEntry.slug ? { slug: targetEntry.slug } : {}),
            });
            rolledBack = true;
          } catch {
            rolledBack = false;
          }
          const baseMsg = presentError(delErr).headline;
          const msg = rolledBack
            ? `Could not move task from ${task.workspaceLabel}: ${baseMsg}`
            : `Copied to ${targetEntry.label}, but failed to remove original from ${task.workspaceLabel}. Reload and delete the duplicate. (${baseMsg})`;
          if (mountedRef.current && activeWorkspaceRef.current === reqWorkspace) {
            setError(msg);
            emitWebToast({ message: msg, tone: "error" });
          }
          return false;
        }

        const movedTask = parseWorkspaceTaskFile(task.path, nextContent, meetingsByIdRef.current, {
          slug: targetEntry.slug,
          label: targetEntry.label,
          kind: targetEntry.kind,
          writable: targetEntry.writable,
        });

        window.dispatchEvent(
          new CustomEvent("tina:tasks-changed", {
            detail: {
              source: "tasks-view",
              path: task.path,
              workspace: targetEntry.slug || "personal",
              movedFrom: sourceSlug || "personal",
              done: movedTask.done,
            },
          }),
        );

        if (!mountedRef.current || activeWorkspaceRef.current !== reqWorkspace) return true;
        loadVersion.current += 1;

        if (reqWorkspace === "all") {
          setTasks((cur) => cur.map((item) => (item.key === task.key ? movedTask : item)));
          if (selectedKey === task.key) {
            setSelectedKey(movedTask.key);
            if (drawerOpen) setTaskInUrl(movedTask.key);
          }
        } else {
          setTasks((cur) => {
            const next = cur.filter((item) => item.key !== task.key);
            setSelectedKey((sel) => (sel === task.key ? next[0]?.key ?? null : sel));
            return next;
          });
          if (drawerOpen && selectedKey === task.key) {
            setDrawerOpen(false);
            setTaskInUrl(null);
          }
        }

        setEditingKey((cur) => (cur === task.key ? null : cur));
        setConfirmDeleteKey((cur) => (cur === task.key ? null : cur));
        emitWebToast({ message: `Moved “${task.title}” to ${targetEntry.label}`, tone: "success" });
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
    [drawerOpen, handleInlineStatusChange, selectedKey, setTaskInUrl, workspace, writableWorkspaces],
  );

  const selected = tasks.find((t) => t.key === selectedKey) ?? null;
  const isEditingSelected = Boolean(selected && editingKey === selected.key);
  const writableWorkspaceSelectOptions = useMemo<SelectOption[]>(
    () =>
      writableWorkspaces.map((entry) => ({
        value: entry.value,
        label: entry.label,
      })),
    [writableWorkspaces],
  );

  useEffect(() => {
    setNewSubtaskDraft("");
  }, [selected?.key]);

  const activeFilterCount =
    (assignedToMe ? 1 : 0) +
    (overdueOnly ? 1 : 0) +
    (starredOnly ? 1 : 0) +
    (priorityFilter !== "all" ? 1 : 0) +
    (meetingFilter !== "all" ? 1 : 0) +
    (workspace !== "all" ? 1 : 0);

  const isFiltered = Boolean(query.trim()) || activeFilterCount > 0;
  const hasActiveControls = activeFilterCount > 0 || sortBy !== "default" || boardSwimlane !== "none";

  const resetMenuFilters = () => {
    setAssignedToMe(false);
    setOverdueOnly(false);
    setPriorityFilter("all");
    setStarredOnly(false);
    setMeetingFilter("all");
    if (workspace !== "all") changeWorkspace("all");
  };

  const clearAllFilters = () => {
    setQuery("");
    resetMenuFilters();
    setSortBy("default");
    if (boardSwimlane !== "none") changeBoardSwimlane("none");
  };

  const changeWorkspace = (nextWs: string) => {
    loadVersion.current += 1;
    setTasks([]);
    setSelectedKey(null);
    setDrawerOpen(false);
    setTaskInUrl(null);
    setEditingKey(null);
    setConfirmDeleteKey(null);
    setMeetingFilter("all");
    setOpenMenu(null);
    setError(null);
    setPartialError(null);
    setLoading(true);
    setWorkspace(nextWs);
    if (nextWs !== "all" && boardSwimlane === "workspace") {
      changeBoardSwimlane("none");
    }
    const url = new URL(window.location.href);
    if (nextWs === "all") url.searchParams.delete("ws");
    else if (nextWs === "") url.searchParams.set("ws", "personal");
    else url.searchParams.set("ws", nextWs);
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, "", url);
  };

  const selectedScopeEntry = workspace !== "all" ? activeTargets[0] : undefined;
  const createTargetEntry =
    workspace !== "all"
      ? activeTargets.find((entry) => entry.writable)
      : writableWorkspaces.find((entry) => entry.value === createTargetWs) ?? writableWorkspaces[0];
  const createWorkspaceLabel = createTargetEntry?.label ?? "My workspace";
  const activeWorkspaceLabel = selectedScopeEntry?.label ?? workspace;
  const draftPromptTarget =
    selectedScopeEntry?.slug
      ? `${selectedScopeEntry.kind === "shared" ? "shared " : ""}workspace "${selectedScopeEntry.slug}"`
      : "my primary workspace";

  const meetingTasksTotal = useMemo(
    () => meetingOptions.reduce((sum, m) => sum + m.count, 0),
    [meetingOptions],
  );

  const activeSourceLabel = useMemo(() => {
    if (meetingFilter === "from-meetings") return "From meetings";
    if (meetingFilter === "standalone") return "Standalone";
    if (meetingFilter.startsWith("meeting:")) {
      const id = meetingFilter.slice("meeting:".length);
      return meetingOptions.find((m) => m.id === id)?.title ?? `Meeting #${id}`;
    }
    return "";
  }, [meetingFilter, meetingOptions]);

  const activePriorityLabel =
    PRIORITY_FILTER_OPTIONS.find((p) => p.value === priorityFilter)?.label ?? "";
  const activeSortLabel =
    SORT_MENU_OPTIONS.find((s) => s.value === sortBy)?.label ?? "";
  const laneOptions = useMemo<Array<{ id: BoardSwimlaneMode; label: string }>>(
    () => [
      { id: "none", label: "No lanes" },
      ...(showWorkspaceBadges ? [{ id: "workspace" as const, label: "By workspace" }] : []),
      { id: "meeting", label: "By meeting" },
    ],
    [showWorkspaceBadges],
  );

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
            <button
              type="button"
              className={`tina-web-btn-primary ${styles.newTicketBtn}`}
              disabled={!canCreateInScope || creatingBusy}
              aria-haspopup="dialog"
              aria-expanded={creatingOpen}
              onClick={() => {
                setNewState("open");
                setOpenMenu(null);
                setCreatingOpen(true);
                setError(null);
              }}
            >
              <WebIcon name="plus" size={16} />
              <span>New Ticket</span>
            </button>
            {scopeReadOnly && <span className={styles.readOnly}><WebIcon name="eye" size={14} />Read only</span>}
          </div>

          <div className={styles.filters}>
            <div className={styles.search}>
              <WebIcon name="search" size={15} />
              <input
                ref={searchInputRef}
                type="search"
                className="tina-web-filter-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search tasks… (/)"
                aria-label="Search tasks"
              />
            </div>

            <div
              ref={menuGroupRef}
              className={styles.iconActionGroup}
              role="group"
              aria-label="Task organization controls"
            >
              <div className={styles.popoverAnchor}>
                <button
                  ref={lanesBtnRef}
                  type="button"
                  className={styles.iconControlBtn}
                  aria-label="Board swimlanes"
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === "lanes"}
                  data-active={boardSwimlane !== "none" ? "true" : undefined}
                  title="Group by swimlanes"
                  onClick={() => setOpenMenu((cur) => (cur === "lanes" ? null : "lanes"))}
                >
                  <Rows3 size={16} strokeWidth={1.85} aria-hidden="true" />
                  {boardSwimlane !== "none" && <span className={styles.activeDot} aria-hidden="true" />}
                </button>

                <AnimatePresence>
                  {openMenu === "lanes" && (
                    <motion.section
                      role="dialog"
                      aria-label="Board swimlanes"
                      className={styles.popoverMenu}
                      initial={prefersReduced ? { opacity: 1 } : { opacity: 0, scale: 0.96, y: -4 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={prefersReduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -3 }}
                      transition={{ duration: prefersReduced ? 0 : 0.14, ease: [0.22, 1, 0.36, 1] }}
                    >
                      <p className={styles.popoverHeading}>Swimlanes</p>
                      {laneOptions.map((opt) => {
                        const active = boardSwimlane === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            aria-pressed={active}
                            className={styles.popoverItem}
                            data-active={active ? "true" : undefined}
                            onClick={() => {
                              changeBoardSwimlane(opt.id);
                              setOpenMenu(null);
                            }}
                          >
                            <span className={styles.popoverItemLabel}>{opt.label}</span>
                            {active && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </motion.section>
                  )}
                </AnimatePresence>
              </div>

              <div className={styles.popoverAnchor}>
                <button
                  ref={sortBtnRef}
                  type="button"
                  className={styles.iconControlBtn}
                  aria-label="Sort tasks"
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === "sort"}
                  data-active={sortBy !== "default" ? "true" : undefined}
                  title="Sort tasks"
                  onClick={() => setOpenMenu((cur) => (cur === "sort" ? null : "sort"))}
                >
                  <ArrowDownWideNarrow size={16} strokeWidth={1.85} aria-hidden="true" />
                  {sortBy !== "default" && <span className={styles.activeDot} aria-hidden="true" />}
                </button>

                <AnimatePresence>
                  {openMenu === "sort" && (
                    <motion.section
                      role="dialog"
                      aria-label="Sort tasks"
                      className={styles.popoverMenu}
                      initial={prefersReduced ? { opacity: 1 } : { opacity: 0, scale: 0.96, y: -4 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={prefersReduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -3 }}
                      transition={{ duration: prefersReduced ? 0 : 0.14, ease: [0.22, 1, 0.36, 1] }}
                    >
                      {SORT_MENU_OPTIONS.map((opt) => {
                        const active = sortBy === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            aria-pressed={active}
                            className={styles.popoverItem}
                            data-active={active ? "true" : undefined}
                            onClick={() => {
                              setSortBy(opt.value);
                              setOpenMenu(null);
                            }}
                          >
                            <span className={styles.popoverItemLabel}>{opt.label}</span>
                            {active && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                          </button>
                        );
                      })}
                    </motion.section>
                  )}
                </AnimatePresence>
              </div>

              <div className={styles.popoverAnchor}>
                <button
                  ref={filterBtnRef}
                  type="button"
                  className={styles.iconControlBtn}
                  aria-label="Filter tasks"
                  aria-haspopup="dialog"
                  aria-expanded={openMenu === "filter"}
                  data-active={activeFilterCount > 0 ? "true" : undefined}
                  title="Filter tasks"
                  onClick={() => setOpenMenu((cur) => (cur === "filter" ? null : "filter"))}
                >
                  <SlidersHorizontal size={16} strokeWidth={1.85} aria-hidden="true" />
                  {activeFilterCount > 0 && (
                    <span className={styles.activeBadge} aria-label={`${activeFilterCount} active filters`}>
                      {activeFilterCount}
                    </span>
                  )}
                </button>

                <AnimatePresence>
                  {openMenu === "filter" && (
                    <motion.section
                      role="dialog"
                      aria-label="Filter tasks"
                      className={`${styles.popoverMenu} ${styles.popoverMenuWide}`}
                      initial={prefersReduced ? { opacity: 1 } : { opacity: 0, scale: 0.96, y: -4 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={prefersReduced ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: -3 }}
                      transition={{ duration: prefersReduced ? 0 : 0.14, ease: [0.22, 1, 0.36, 1] }}
                    >
                      <p className={styles.popoverHeading}>Quick</p>
                      {hasCurrentUser && (
                        <button
                          type="button"
                          aria-pressed={assignedToMe}
                          className={styles.popoverItem}
                          data-active={assignedToMe ? "true" : undefined}
                          onClick={() => setAssignedToMe((v) => !v)}
                        >
                          <span className={styles.popoverItemLabel}>Assigned to me</span>
                          {assignedToMeCount > 0 && <span className={styles.popoverCount}>{assignedToMeCount}</span>}
                          {assignedToMe && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-pressed={overdueOnly}
                        className={styles.popoverItem}
                        data-active={overdueOnly ? "true" : undefined}
                        onClick={() => setOverdueOnly((v) => !v)}
                      >
                        <span className={styles.popoverItemLabel}>Overdue</span>
                        {overdueCount > 0 && <span className={styles.popoverCount}>{overdueCount}</span>}
                        {overdueOnly && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                      </button>
                      <button
                        type="button"
                        aria-pressed={starredOnly}
                        className={styles.popoverItem}
                        data-active={starredOnly ? "true" : undefined}
                        onClick={() => setStarredOnly((v) => !v)}
                      >
                        <Star size={13} strokeWidth={1.85} className={styles.popoverItemIcon} aria-hidden="true" />
                        <span className={styles.popoverItemLabel}>Starred</span>
                        {starredCount > 0 && <span className={styles.popoverCount}>{starredCount}</span>}
                        {starredOnly && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                      </button>

                      <p className={styles.popoverHeading}>Priority</p>
                      {PRIORITY_FILTER_OPTIONS.map((opt) => {
                        const active = priorityFilter === opt.value;
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            aria-pressed={active}
                            className={styles.popoverItem}
                            data-active={active ? "true" : undefined}
                            onClick={() => setPriorityFilter(opt.value)}
                          >
                            <span className={styles.popoverItemLabel}>{opt.label}</span>
                            {opt.value === "high+" && highPriorityCount > 0 && (
                              <span className={styles.popoverCount}>{highPriorityCount}</span>
                            )}
                            {active && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                          </button>
                        );
                      })}

                      {hasMultipleWorkspaces && (
                        <>
                          <p className={styles.popoverHeading}>Workspace</p>
                          <button
                            type="button"
                            aria-pressed={workspace === "all"}
                            className={styles.popoverItem}
                            data-active={workspace === "all" ? "true" : undefined}
                            disabled={!!togglingKey || creatingBusy || savingEdit || !!deletingKey}
                            onClick={() => changeWorkspace("all")}
                          >
                            <span className={styles.popoverItemLabel}>All workspaces</span>
                            <span className={styles.popoverCount}>{workspaceCatalog.length}</span>
                            {workspace === "all" && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                          </button>
                          {workspaceCatalog.map((entry) => {
                            const active = workspace === entry.value;
                            return (
                              <button
                                key={entry.value || "__personal__"}
                                type="button"
                                aria-pressed={active}
                                className={styles.popoverItem}
                                data-active={active ? "true" : undefined}
                                disabled={!!togglingKey || creatingBusy || savingEdit || !!deletingKey}
                                onClick={() => changeWorkspace(entry.value)}
                              >
                                <span className={styles.popoverItemLabel}>{entry.label}</span>
                                {active && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                              </button>
                            );
                          })}
                        </>
                      )}

                      <p className={styles.popoverHeading}>Source</p>
                      <button
                        type="button"
                        aria-pressed={meetingFilter === "all"}
                        className={styles.popoverItem}
                        data-active={meetingFilter === "all" ? "true" : undefined}
                        onClick={() => setMeetingFilter("all")}
                      >
                        <span className={styles.popoverItemLabel}>All sources</span>
                        {meetingFilter === "all" && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                      </button>
                      {meetingOptions.length > 0 && (
                        <button
                          type="button"
                          aria-pressed={meetingFilter === "from-meetings"}
                          className={styles.popoverItem}
                          data-active={meetingFilter === "from-meetings" ? "true" : undefined}
                          onClick={() => setMeetingFilter("from-meetings")}
                        >
                          <span className={styles.popoverItemLabel}>From meetings</span>
                          <span className={styles.popoverCount}>{meetingTasksTotal}</span>
                          {meetingFilter === "from-meetings" && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                        </button>
                      )}
                      <button
                        type="button"
                        aria-pressed={meetingFilter === "standalone"}
                        className={styles.popoverItem}
                        data-active={meetingFilter === "standalone" ? "true" : undefined}
                        onClick={() => setMeetingFilter("standalone")}
                      >
                        <span className={styles.popoverItemLabel}>Standalone tasks</span>
                        {meetingFilter === "standalone" && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                      </button>
                      {meetingOptions.map((opt) => {
                        const value = `meeting:${opt.id}`;
                        const active = meetingFilter === value;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            aria-pressed={active}
                            className={styles.popoverItem}
                            data-active={active ? "true" : undefined}
                            onClick={() => setMeetingFilter(value)}
                          >
                            <span className={styles.popoverItemLabel}>{opt.title}</span>
                            <span className={styles.popoverCount}>{opt.count}</span>
                            {active && <Check size={14} strokeWidth={2.2} className={styles.popoverCheck} aria-hidden="true" />}
                          </button>
                        );
                      })}

                      {activeFilterCount > 0 && (
                        <div className={styles.popoverFoot}>
                          <button
                            type="button"
                            className={styles.popoverResetBtn}
                            onClick={() => {
                              resetMenuFilters();
                              setOpenMenu(null);
                            }}
                          >
                            Reset filters
                          </button>
                        </div>
                      )}
                    </motion.section>
                  )}
                </AnimatePresence>
              </div>
            </div>

            <button
              type="button"
              className={styles.iconControlBtn}
              aria-label="Refresh"
              title="Sync meeting action items and refresh tasks"
              disabled={loading || syncingMeetings || !!togglingKey}
              onClick={() => void runMeetingTaskBackfill({ manual: true })}
            >
              <WebIcon name="refresh" size={16} />
            </button>
          </div>
        </div>

        {hasActiveControls && (
          <div className={styles.activeFiltersBar} aria-label="Active filters">
            <div className={styles.activeFiltersList}>
              {assignedToMe && (
                <button type="button" className={styles.activePill} onClick={() => setAssignedToMe(false)}>
                  <span>Assigned to me</span>
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              {overdueOnly && (
                <button type="button" className={styles.activePill} onClick={() => setOverdueOnly(false)}>
                  <span>Overdue</span>
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              {starredOnly && (
                <button type="button" className={styles.activePill} onClick={() => setStarredOnly(false)}>
                  <Star size={11} strokeWidth={2} aria-hidden="true" />
                  <span>Starred</span>
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              {priorityFilter !== "all" && (
                <button type="button" className={styles.activePill} onClick={() => setPriorityFilter("all")}>
                  <span>Priority: {activePriorityLabel}</span>
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              {workspace !== "all" && (
                <button type="button" className={styles.activePill} onClick={() => changeWorkspace("all")}>
                  <span>Workspace: {activeWorkspaceLabel}</span>
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              {meetingFilter !== "all" && (
                <button type="button" className={styles.activePill} onClick={() => setMeetingFilter("all")}>
                  <span>Source: {activeSourceLabel}</span>
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              {sortBy !== "default" && (
                <button type="button" className={styles.activePill} onClick={() => setSortBy("default")}>
                  <span>Sort: {activeSortLabel}</span>
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
              {boardSwimlane !== "none" && (
                <button type="button" className={styles.activePill} onClick={() => changeBoardSwimlane("none")}>
                  <span>{boardSwimlane === "workspace" ? "By workspace" : "By meeting"}</span>
                  <X size={12} strokeWidth={2} aria-hidden="true" />
                </button>
              )}
            </div>
            <button type="button" className={styles.clearInlineBtn} onClick={clearAllFilters}>
              Clear all
            </button>
          </div>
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

        {loading && tasks.length === 0 ? (
          <div className={styles.boardLoading}>
            <LucianSkeletonList count={4} variant="row" label="Loading tasks…" />
          </div>
        ) : (
          <div className={styles.boardContainer}>
            {isFiltered && visible.length === 0 && !error && (
              <div className={styles.emptyFilterBar} role="status">
                <span>No matching tasks for current filters.</span>
                <button type="button" className="tina-web-btn-ghost" onClick={clearAllFilters}>
                  Clear filters
                </button>
              </div>
            )}
            <TasksBoardView
              tasks={visible}
              allTasks={tasks}
              swimlane={boardSwimlane}
              wipLimits={wipLimits}
              selectedKey={drawerOpen ? (selected?.key ?? null) : null}
              busyKey={togglingKey}
              showWorkspaceBadges={showWorkspaceBadges}
              canCreateInScope={canCreateInScope}
              onSetWipLimit={handleSetWipLimit}
              onSelectTask={openBoardDrawer}
              onMoveStatus={(task, nextCol) => void handleInlineStatusChange(task, nextCol)}
              onMoveToWorkspace={(task, targetWs, nextCol) => void handleMoveTaskToWorkspace(task, targetWs, nextCol)}
              onConfirmDraft={(task) => void handleConfirmDraft(task)}
              onToggleStar={(task) => void handleToggleStar(task)}
              onAddInColumn={(colId) => {
                setNewState(colId);
                setCreatingOpen(true);
                setError(null);
              }}
              onOpenMeeting={(mid) => openTaskMeeting(mid)}
              onFocusWorkspace={(wsVal) => changeWorkspace(wsVal)}
            />
          </div>
        )}

        <CreateTaskModal
          isOpen={creatingOpen && canCreateInScope}
          workspaceLabel={createWorkspaceLabel}
          showWorkspacePicker={workspace === "all" && writableWorkspaces.length > 1}
          workspaceValue={createTargetWs}
          workspaceOptions={writableWorkspaceSelectOptions}
          title={newTitle}
          note={newNote}
          status={newState}
          priority={newPriority}
          assignee={newAssignee}
          due={newDue}
          busy={creatingBusy}
          onChangeTitle={setNewTitle}
          onChangeNote={setNewNote}
          onChangeStatus={setNewState}
          onChangePriority={setNewPriority}
          onChangeWorkspace={setCreateTargetWs}
          onChangeAssignee={setNewAssignee}
          onChangeDue={setNewDue}
          onClose={() => setCreatingOpen(false)}
          onSubmit={(e) => void handleCreateTask(e)}
        />

        <TaskDetailDrawer
          task={selected}
          isOpen={drawerOpen && Boolean(selected)}
          isEditing={isEditingSelected}
          editTitle={editTitle}
          editState={editState}
          editAssignee={editAssignee}
          editDue={editDue}
          editPriority={editPriority}
          editBody={editBody}
          savingEdit={savingEdit}
          togglingBusy={Boolean(selected && togglingKey === selected.key)}
          deletingBusy={Boolean(selected && deletingKey === selected.key)}
          confirmDelete={Boolean(selected && confirmDeleteKey === selected.key)}
          newSubtaskDraft={newSubtaskDraft}
          addingSubtask={addingSubtask}
          commentBusy={commentBusy}
          onClose={closeBoardDrawer}
          onCopyLink={handleCopyTaskLink}
          onToggleStar={(task) => void handleToggleStar(task)}
          onStartEdit={startEditing}
          onCancelEdit={() => setEditingKey(null)}
          onChangeEdit={(patch) => {
            if (patch.title !== undefined) setEditTitle(patch.title);
            if (patch.state !== undefined) setEditState(patch.state);
            if (patch.assignee !== undefined) setEditAssignee(patch.assignee);
            if (patch.due !== undefined) setEditDue(patch.due);
            if (patch.priority !== undefined) setEditPriority(patch.priority);
            if (patch.body !== undefined) setEditBody(patch.body);
          }}
          onSaveEdit={(e, task) => void handleSaveEdit(e, task)}
          onRequestDelete={(key) => setConfirmDeleteKey(key)}
          onCancelDelete={() => setConfirmDeleteKey(null)}
          onConfirmDelete={(task) => void handleDeleteTask(task)}
          onConfirmDraft={(task) => void handleConfirmDraft(task)}
          onChangeStatus={(task, next) => void handleInlineStatusChange(task, next)}
          onChangePriority={(task, next) => void handleInlinePriorityChange(task, next)}
          workspaces={writableWorkspaces}
          onMoveWorkspace={handleMoveTaskToWorkspace}
          onChangeDue={handleInlineDueChange}
          onChangeAssignee={handleInlineAssigneeChange}
          onToggleSubtask={(task, idx, nextDone) => void handleToggleSubtask(task, idx, nextDone)}
          onChangeNewSubtask={setNewSubtaskDraft}
          onAddSubtask={(e, task) => void handleAddSubtask(e, task)}
          onSubmitComment={handleSubmitComment}
          onUpdateComment={handleUpdateComment}
          onDeleteComment={handleDeleteComment}
          onOpenMeeting={openTaskMeeting}
          onAskTina={(task) => onAskTina(
            task.workspaceSlug
              ? `Update task in ${task.workspaceKind === "shared" ? "shared " : ""}workspace "${task.workspaceSlug}" at ${task.path}: `
              : `Update task @file:${task.path}: `,
            "draft",
          )}
        />
      </div>
    </div>
  );
}
