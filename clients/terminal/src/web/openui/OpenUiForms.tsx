"use client";
/** OpenUiForms — Governed interactive forms & checklist for Intelligent UI Stage 2B:
 *  - `TaskChecklistView`: optimistic checkbox toggle with SHA concurrency + 2-way `tina:tasks-changed` sync
 *  - `TaskDraftFormView`: editable pre-filled task form with writable workspace selector & explicit Save
 *  - `RoutineDraftFormView`: editable scheduled routine form with 5-field cron validation, human preview & explicit Save
 *  - `createOpenUiFormStateStore`: reactive block-level state store syncing Inline <-> Expand Modal, isolating
 *    sibling Tabs, deduplicating `readActiveSet()`, and persisting Saved/Created locks in bounded `sessionStorage`.
 *  Zero hidden-mutation actions: users inspect/edit every field and confirm explicitly. */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { presentError } from "../../surfaces/apiClient";
import { ROUTINES_CHANGED_EVENT, createWorkspaceRoutine } from "../../surfaces/routinesApi";
import { readActiveSet, readWorkspaceDocument, type ActiveMount } from "../../surfaces/workspaceApi";
import { WebIcon } from "../Icons";
import { parseDocumentClean } from "../knowledgeFriendly";
import { emitWebToast } from "../lucian/webToast";
import {
  TASKS_CHANGED_EVENT,
  VALID_TASK_PRIORITIES,
  createStandaloneTask,
  isValidIsoDate,
  normTaskWorkspace,
  resolveTaskWorkspaceTarget,
  saveTaskDoneToggle,
  type TasksChangedEventDetail,
} from "../taskMutations";
import {
  canonicalizeIanaTimezone,
  describeCronSchedule,
  isValidIanaTimezone,
  normalizeRoutineTimezone,
  openuiToMarkdown,
  validateCronExpression,
} from "./openuiGuard";
import styles from "./openui.module.css";

export const OPENUI_SAVED_STORAGE_KEY = "tina:openui-saved-v1";
const MAX_SAVED_STORAGE_ENTRIES = 40;

export interface TaskChecklistItemModel {
  title: string;
  path: string;
  done: boolean;
  workspace: string;
  priority?: string;
  due?: string;
}

export interface WorkspaceOption {
  value: string;
  label: string;
}

export interface WorkspaceLoadState {
  status: "idle" | "loading" | "ready" | "error";
  options: WorkspaceOption[];
  error?: string;
}

export interface TaskDraftPersistedState {
  title: string;
  due: string;
  priority: string;
  workspace: string;
  notes: string;
  dirty: boolean;
  saved: { path: string; workspace: string } | null;
}

export interface RoutineDraftPersistedState {
  name: string;
  cron: string;
  timezone: string;
  prompt: string;
  dirty: boolean;
  created: { id: string; path: string; scheduled?: boolean } | null;
}

export interface ChecklistPersistedState {
  doneByKey: Record<string, boolean>;
  deletedByKey: Record<string, boolean>;
}

interface StoredSavedEntry {
  kind: "task" | "routine";
  title?: string;
  path?: string;
  workspace?: string;
  id?: string;
  cron?: string;
  timezone?: string;
  scheduled?: boolean;
}

function readSavedEntriesMap(): Record<string, StoredSavedEntry> {
  if (typeof window === "undefined" || !window.sessionStorage) return {};
  try {
    const raw = window.sessionStorage.getItem(OPENUI_SAVED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, StoredSavedEntry>;
  } catch {
    return {};
  }
}

function writeSavedEntry(storageKey: string, entry: StoredSavedEntry): void {
  if (typeof window === "undefined" || !window.sessionStorage) return;
  try {
    const map = readSavedEntriesMap();
    delete map[storageKey];
    map[storageKey] = entry;
    const keys = Object.keys(map);
    if (keys.length > MAX_SAVED_STORAGE_ENTRIES) {
      for (const oldKey of keys.slice(0, keys.length - MAX_SAVED_STORAGE_ENTRIES)) {
        delete map[oldKey];
      }
    }
    window.sessionStorage.setItem(OPENUI_SAVED_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private-mode access failures.
  }
}

export interface OpenUiFormStateStore {
  subscribe: (listener: () => void) => () => void;
  getWorkspacesState: () => WorkspaceLoadState;
  ensureWorkspacesLoaded: () => void;
  retryLoadWorkspaces: () => void;
  getTaskDraft: (slotKey: string) => TaskDraftPersistedState | undefined;
  setTaskDraft: (slotKey: string, next: TaskDraftPersistedState) => void;
  getRoutineDraft: (slotKey: string) => RoutineDraftPersistedState | undefined;
  setRoutineDraft: (slotKey: string, next: RoutineDraftPersistedState) => void;
  getChecklist: (slotKey: string) => ChecklistPersistedState | undefined;
  setChecklist: (slotKey: string, next: ChecklistPersistedState) => void;
}

export function createOpenUiFormStateStore(blockKey: string): OpenUiFormStateStore {
  const listeners = new Set<() => void>();
  const taskDrafts = new Map<string, TaskDraftPersistedState>();
  const routineDrafts = new Map<string, RoutineDraftPersistedState>();
  const checklists = new Map<string, ChecklistPersistedState>();
  let wsState: WorkspaceLoadState = { status: "idle", options: [] };
  let loadSeq = 0;

  const notify = () => {
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // Isolate subscriber exceptions.
      }
    }
  };

  const runLoadWorkspaces = () => {
    loadSeq += 1;
    const seq = loadSeq;
    wsState = { status: "loading", options: wsState.options };
    notify();
    void readActiveSet()
      .then((res) => {
        if (seq !== loadSeq) return;
        const active = Array.isArray(res?.active) ? res.active : [];
        const opts: WorkspaceOption[] = [];
        const seen = new Set<string>();
        const writableMounts = active.filter(
          (m: ActiveMount) =>
            m &&
            m.write !== false &&
            m.role !== "system" &&
            m.role !== "global" &&
            typeof m.slug === "string" &&
            !m.slug.startsWith("_"),
        );
        for (const m of writableMounts) {
          if (m.primary) {
            if (!seen.has("personal")) {
              seen.add("personal");
              opts.push({ value: "personal", label: "Personal workspace" });
            }
            continue;
          }
          const resolved = resolveTaskWorkspaceTarget(m.slug);
          if (!resolved.ok || seen.has(resolved.workspace)) continue;
          seen.add(resolved.workspace);
          opts.push({
            value: resolved.workspace,
            label: m.name?.trim() || m.slug,
          });
        }
        if (active.length === 0) {
          opts.push({ value: "personal", label: "Personal workspace" });
          wsState = { status: "ready", options: opts };
        } else if (opts.length === 0) {
          wsState = {
            status: "ready",
            options: [],
            error: "No writable workspace available.",
          };
        } else {
          wsState = { status: "ready", options: opts };
        }
        notify();
      })
      .catch((err) => {
        if (seq !== loadSeq) return;
        wsState = {
          status: "error",
          options: [],
          error: presentError(err).headline || "Could not load writable workspaces.",
        };
        notify();
      });
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getWorkspacesState() {
      return wsState;
    },
    ensureWorkspacesLoaded() {
      if (wsState.status === "loading" || wsState.status === "ready") return;
      runLoadWorkspaces();
    },
    retryLoadWorkspaces() {
      if (wsState.status === "loading") return;
      runLoadWorkspaces();
    },
    getTaskDraft(slotKey) {
      const mem = taskDrafts.get(slotKey);
      if (mem) return mem;
      const stored = readSavedEntriesMap()[`${blockKey}::${slotKey}`];
      if (stored && stored.kind === "task" && stored.path && stored.workspace) {
        const restored: TaskDraftPersistedState = {
          title: stored.title || "",
          due: "",
          priority: "medium",
          workspace: stored.workspace,
          notes: "",
          dirty: true,
          saved: { path: stored.path, workspace: stored.workspace },
        };
        taskDrafts.set(slotKey, restored);
        return restored;
      }
      return undefined;
    },
    setTaskDraft(slotKey, next) {
      taskDrafts.set(slotKey, next);
      if (next.saved) {
        writeSavedEntry(`${blockKey}::${slotKey}`, {
          kind: "task",
          title: next.title,
          path: next.saved.path,
          workspace: next.saved.workspace,
        });
      }
      notify();
    },
    getRoutineDraft(slotKey) {
      const mem = routineDrafts.get(slotKey);
      if (mem) return mem;
      const stored = readSavedEntriesMap()[`${blockKey}::${slotKey}`];
      if (stored && stored.kind === "routine" && stored.id && stored.path) {
        const restored: RoutineDraftPersistedState = {
          name: stored.title || "",
          cron: stored.cron || "",
          timezone: stored.timezone || "UTC",
          prompt: "",
          dirty: true,
          created: {
            id: stored.id,
            path: stored.path,
            ...(typeof stored.scheduled === "boolean" ? { scheduled: stored.scheduled } : {}),
          },
        };
        routineDrafts.set(slotKey, restored);
        return restored;
      }
      return undefined;
    },
    setRoutineDraft(slotKey, next) {
      routineDrafts.set(slotKey, next);
      if (next.created) {
        writeSavedEntry(`${blockKey}::${slotKey}`, {
          kind: "routine",
          title: next.name,
          id: next.created.id,
          path: next.created.path,
          cron: next.cron,
          timezone: next.timezone,
          scheduled: next.created.scheduled,
        });
      }
      notify();
    },
    getChecklist(slotKey) {
      return checklists.get(slotKey);
    },
    setChecklist(slotKey, next) {
      checklists.set(slotKey, next);
      notify();
    },
  };
}

function useStoreTick(store?: OpenUiFormStateStore): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!store) return;
    return store.subscribe(() => setTick((t) => t + 1));
  }, [store]);
  return tick;
}

export function TaskChecklistView({
  items,
  title,
  slotKey = "checklist:default",
  formStore,
  canMutate,
  tainted = false,
  onEntityClick,
  onMutated,
}: {
  items: ReadonlyArray<TaskChecklistItemModel>;
  title?: string;
  slotKey?: string;
  formStore?: OpenUiFormStateStore;
  canMutate: boolean;
  tainted?: boolean;
  onEntityClick?: (path: string, slug?: string) => void;
  onMutated?: () => void;
}) {
  const effectiveCanMutate = Boolean(canMutate && !tainted);
  const storeTick = useStoreTick(formStore);
  const itemsSig = useMemo(() => items.map((it) => `${it.workspace}:${it.path}`).join("\x00"), [items]);

  const initialChecklist = formStore?.getChecklist(slotKey);
  const [doneByKey, setDoneByKey] = useState<Record<string, boolean>>(() => ({
    ...(initialChecklist?.doneByKey ?? {}),
  }));
  const [busyByKey, setBusyByKey] = useState<Record<string, boolean>>({});
  const [deletedByKey, setDeletedByKey] = useState<Record<string, boolean>>(() => ({
    ...(initialChecklist?.deletedByKey ?? {}),
  }));

  const doneByKeyRef = useRef(doneByKey);
  doneByKeyRef.current = doneByKey;
  const deletedByKeyRef = useRef(deletedByKey);
  deletedByKeyRef.current = deletedByKey;
  const busyRef = useRef<Set<string>>(new Set());
  const keyVersionRef = useRef<Map<string, number>>(new Map());
  const mountedRef = useRef(true);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const canMutateRef = useRef(effectiveCanMutate);
  canMutateRef.current = effectiveCanMutate;
  const syncingAllRef = useRef(false);
  const prevItemsSigRef = useRef(itemsSig);

  const commitChecklistState = useCallback(
    (nextDone: Record<string, boolean>, nextDeleted: Record<string, boolean>) => {
      doneByKeyRef.current = nextDone;
      deletedByKeyRef.current = nextDeleted;
      setDoneByKey(nextDone);
      setDeletedByKey(nextDeleted);
      formStore?.setChecklist(slotKey, { doneByKey: nextDone, deletedByKey: nextDeleted });
    },
    [formStore, slotKey],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset local overrides cleanly if items signature changes (e.g. different checklist rendered in same slot)
  useEffect(() => {
    if (prevItemsSigRef.current === itemsSig) return;
    prevItemsSigRef.current = itemsSig;
    const saved = formStore?.getChecklist(slotKey);
    const nextDone = { ...(saved?.doneByKey ?? {}) };
    const nextDeleted = { ...(saved?.deletedByKey ?? {}) };
    doneByKeyRef.current = nextDone;
    deletedByKeyRef.current = nextDeleted;
    setDoneByKey(nextDone);
    setDeletedByKey(nextDeleted);
    keyVersionRef.current.clear();
  }, [formStore, itemsSig, slotKey]);

  // Mirror shared store updates (inline <-> expand modal sync)
  useEffect(() => {
    if (!formStore) return;
    const shared = formStore.getChecklist(slotKey);
    if (!shared) return;
    doneByKeyRef.current = shared.doneByKey;
    deletedByKeyRef.current = shared.deletedByKey;
    setDoneByKey(shared.doneByKey);
    setDeletedByKey(shared.deletedByKey);
  }, [formStore, slotKey, storeTick]);

  // Two-way live sync with TasksView, CopilotKit TaskListCard, and pathless commit refreshes
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onTasksChanged = (ev: Event) => {
      const detail = (ev as CustomEvent<TasksChangedEventDetail> | undefined)?.detail;
      if (detail?.path) {
        const evWs = normTaskWorkspace(detail.workspace);
        if (!evWs) return;
        const matchingKeys = itemsRef.current
          .filter((it) => it.path === detail.path && it.workspace === evWs)
          .map((it) => `${it.workspace}:${it.path}`);
        if (matchingKeys.length === 0) return;

        let nextDone = doneByKeyRef.current;
        let nextDeleted = deletedByKeyRef.current;
        let changed = false;

        if (typeof detail.done === "boolean") {
          for (const k of matchingKeys) {
            keyVersionRef.current.set(k, (keyVersionRef.current.get(k) ?? 0) + 1);
            if (nextDone[k] !== detail.done) {
              if (nextDone === doneByKeyRef.current) nextDone = { ...nextDone };
              nextDone[k] = detail.done;
              changed = true;
            }
          }
        }
        if (detail.deleted === true) {
          for (const k of matchingKeys) {
            keyVersionRef.current.set(k, (keyVersionRef.current.get(k) ?? 0) + 1);
            if (!nextDeleted[k]) {
              if (nextDeleted === deletedByKeyRef.current) nextDeleted = { ...nextDeleted };
              nextDeleted[k] = true;
              changed = true;
            }
          }
        }
        if (changed) commitChecklistState(nextDone, nextDeleted);
        return;
      }

      // Pathless refresh (e.g. TasksView bulk toggle or agent commit): softly re-sync visible items
      if (!canMutateRef.current || syncingAllRef.current || detail?.source === "openui-checklist") return;
      const snapshot = itemsRef.current.slice(0, 15);
      if (snapshot.length === 0) return;
      syncingAllRef.current = true;
      void Promise.all(
        snapshot.map(async (it) => {
          const key = `${it.workspace}:${it.path}`;
          if (busyRef.current.has(key)) return null;
          const wsRes = resolveTaskWorkspaceTarget(it.workspace);
          if (!wsRes.ok) return null;
          try {
            const doc = await readWorkspaceDocument(it.path, wsRes.slug ? { slug: wsRes.slug } : undefined);
            const parsed = parseDocumentClean(doc.content, it.path);
            const rawState = (parsed.fieldMap.status || parsed.fieldMap.state || "").trim().toLowerCase();
            if (!rawState) return null;
            const isDone = rawState === "done" || rawState === "completed" || rawState === "closed";
            return { key, done: isDone, deleted: false };
          } catch (err) {
            const status = (err as { status?: number } | null)?.status;
            if (status === 404) return { key, done: undefined, deleted: true };
            return null;
          }
        }),
      )
        .then((results) => {
          if (!mountedRef.current) return;
          let nextDone = doneByKeyRef.current;
          let nextDeleted = deletedByKeyRef.current;
          let changed = false;
          for (const r of results) {
            if (!r) continue;
            if (r.deleted && !nextDeleted[r.key]) {
              keyVersionRef.current.set(r.key, (keyVersionRef.current.get(r.key) ?? 0) + 1);
              if (nextDeleted === deletedByKeyRef.current) nextDeleted = { ...nextDeleted };
              nextDeleted[r.key] = true;
              changed = true;
            } else if (typeof r.done === "boolean" && nextDone[r.key] !== r.done) {
              keyVersionRef.current.set(r.key, (keyVersionRef.current.get(r.key) ?? 0) + 1);
              if (nextDone === doneByKeyRef.current) nextDone = { ...nextDone };
              nextDone[r.key] = r.done;
              changed = true;
            }
          }
          if (changed) commitChecklistState(nextDone, nextDeleted);
        })
        .finally(() => {
          syncingAllRef.current = false;
        });
    };
    window.addEventListener(TASKS_CHANGED_EVENT, onTasksChanged);
    return () => window.removeEventListener(TASKS_CHANGED_EVENT, onTasksChanged);
  }, [commitChecklistState]);

  const handleToggle = useCallback(
    async (item: TaskChecklistItemModel) => {
      if (!effectiveCanMutate) return;
      const key = `${item.workspace}:${item.path}`;
      if (busyRef.current.has(key) || deletedByKeyRef.current[key]) return;
      busyRef.current.add(key);

      const prevDone = doneByKeyRef.current[key] ?? item.done;
      const nextDone = !prevDone;
      const toggleVer = (keyVersionRef.current.get(key) ?? 0) + 1;
      keyVersionRef.current.set(key, toggleVer);

      setBusyByKey((prev) => ({ ...prev, [key]: true }));
      commitChecklistState({ ...doneByKeyRef.current, [key]: nextDone }, deletedByKeyRef.current);

      try {
        await saveTaskDoneToggle({
          path: item.path,
          workspace: item.workspace,
          title: item.title,
          nextDone,
          source: "openui-checklist",
        });
        onMutated?.();
      } catch (err) {
        if (!mountedRef.current) return;
        const status = (err as { status?: number } | null)?.status;
        // Only roll back if no newer external `tina:tasks-changed` event superseded this toggle
        const latestVer = keyVersionRef.current.get(key) ?? toggleVer;
        const rolledDone =
          latestVer === toggleVer
            ? { ...doneByKeyRef.current, [key]: prevDone }
            : doneByKeyRef.current;
        if (status === 404) {
          const nextDeleted = { ...deletedByKeyRef.current, [key]: true };
          commitChecklistState(rolledDone, nextDeleted);
          if (typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent<TasksChangedEventDetail>(TASKS_CHANGED_EVENT, {
                detail: {
                  source: "openui-checklist",
                  path: item.path,
                  workspace: item.workspace,
                  deleted: true,
                },
              }),
            );
          }
          emitWebToast({ message: "Task no longer exists.", tone: "info" });
        } else {
          if (latestVer === toggleVer) {
            commitChecklistState(rolledDone, deletedByKeyRef.current);
          }
          emitWebToast({
            message: presentError(err).headline || "Could not update task.",
            tone: "error",
          });
        }
      } finally {
        busyRef.current.delete(key);
        if (mountedRef.current) {
          setBusyByKey((prev) => ({ ...prev, [key]: false }));
        }
      }
    },
    [effectiveCanMutate, commitChecklistState, onMutated],
  );

  const doneCount = useMemo(() => {
    let n = 0;
    for (const it of items) {
      const k = `${it.workspace}:${it.path}`;
      if (doneByKey[k] ?? it.done) n += 1;
    }
    return n;
  }, [doneByKey, items]);

  return (
    <div className={styles.sectionWrap} data-testid="openui-task-checklist">
      <div className={styles.checklistHead}>
        <span className={styles.sectionLabel}>{title || "Task Checklist"}</span>
        <span className={styles.checklistCount}>
          {doneCount} / {items.length} done
        </span>
      </div>
      {tainted && (
        <div className={styles.taintBanner} role="note">
          <WebIcon name="alertTriangle" size={12} />
          <span>External context active — checklist toggles are disabled. Open a task to edit directly.</span>
        </div>
      )}
      <div className={styles.checklistCard}>
        {items.map((item) => {
          const key = `${item.workspace}:${item.path}`;
          const checked = doneByKey[key] ?? item.done;
          const isBusy = Boolean(busyByKey[key]);
          const isDeleted = Boolean(deletedByKey[key]);
          const slug = item.workspace !== "personal" ? item.workspace : undefined;
          const prioCls =
            item.priority === "urgent" || item.priority === "high"
              ? styles.prioHigh
              : item.priority === "medium"
                ? styles.prioMed
                : styles.prioLow;
          return (
            <div
              key={key}
              className={`${styles.checklistRow} ${checked ? styles.checklistRowDone : ""} ${isDeleted ? styles.checklistRowDeleted : ""}`}
            >
              <input
                type="checkbox"
                className={styles.checklistBox}
                checked={checked}
                disabled={!effectiveCanMutate || isBusy || isDeleted}
                aria-label={`Mark "${item.title}" as ${checked ? "open" : "done"}`}
                onChange={() => void handleToggle(item)}
              />
              <div className={styles.checklistMain}>
                <button
                  type="button"
                  className={styles.checklistTitleBtn}
                  disabled={isDeleted || !onEntityClick}
                  onClick={() => onEntityClick?.(item.path, slug)}
                >
                  {item.title}
                </button>
                {(item.priority || item.due || slug) && (
                  <div className={styles.checklistMeta}>
                    {item.priority && (
                      <span className={`${styles.prioChip} ${prioCls}`}>{item.priority}</span>
                    )}
                    {item.due && <span className={styles.checklistMetaItem}>Due {item.due}</span>}
                    {slug && <span className={styles.checklistMetaItem}>{slug}</span>}
                  </div>
                )}
              </div>
              {isDeleted && <span className={styles.checklistStatusTag}>Removed</span>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function TaskDraftFormView({
  initialTitle,
  initialDue,
  initialPriority,
  initialWorkspace,
  initialNotes,
  defaultSlug,
  slotKey = "task:default",
  formStore,
  canMutate,
  tainted,
  onEntityClick,
  onMutated,
}: {
  initialTitle: string;
  initialDue?: string;
  initialPriority?: string;
  initialWorkspace?: string;
  initialNotes?: string;
  defaultSlug?: string;
  slotKey?: string;
  formStore?: OpenUiFormStateStore;
  canMutate: boolean;
  tainted: boolean;
  onEntityClick?: (path: string, slug?: string) => void;
  onMutated?: () => void;
}) {
  const formId = useId();
  const storeTick = useStoreTick(formStore);
  const normInitialPrio =
    initialPriority && VALID_TASK_PRIORITIES.has(initialPriority.toLowerCase())
      ? initialPriority.toLowerCase()
      : "medium";
  const normInitialDue = initialDue && isValidIsoDate(initialDue) ? initialDue.trim() : "";
  const normInitialWs = normTaskWorkspace(initialWorkspace || defaultSlug) ?? "personal";

  const persisted = formStore?.getTaskDraft(slotKey);

  const [title, setTitle] = useState(persisted?.title ?? initialTitle);
  const [due, setDue] = useState(persisted?.due ?? normInitialDue);
  const [priority, setPriority] = useState(persisted?.priority ?? normInitialPrio);
  const [workspace, setWorkspace] = useState(persisted?.workspace ?? normInitialWs);
  const [notes, setNotes] = useState(persisted?.notes ?? (initialNotes || ""));
  const [localWsState, setLocalWsState] = useState<WorkspaceLoadState>(() =>
    canMutate
      ? { status: "loading", options: [] }
      : {
          status: "ready",
          options: [
            { value: "personal", label: "Personal workspace" },
            ...(normInitialWs !== "personal" ? [{ value: normInitialWs, label: normInitialWs }] : []),
          ],
        },
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<{ path: string; workspace: string } | null>(persisted?.saved ?? null);

  const dirtyRef = useRef(Boolean(persisted?.dirty));
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const openBtnRef = useRef<HTMLButtonElement | null>(null);
  const justSavedRef = useRef(false);

  const persistDraft = useCallback(
    (next: Partial<TaskDraftPersistedState>) => {
      if (!formStore) return;
      const merged: TaskDraftPersistedState = {
        title: next.title ?? title,
        due: next.due ?? due,
        priority: next.priority ?? priority,
        workspace: next.workspace ?? workspace,
        notes: next.notes ?? notes,
        dirty: next.dirty ?? dirtyRef.current,
        saved: next.saved !== undefined ? next.saved : saved,
      };
      formStore.setTaskDraft(slotKey, merged);
    },
    [due, formStore, notes, priority, saved, slotKey, title, workspace],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync from shared store (inline <-> expand modal live sync)
  useEffect(() => {
    if (!formStore) return;
    const shared = formStore.getTaskDraft(slotKey);
    if (!shared) return;
    dirtyRef.current = shared.dirty;
    setTitle(shared.title);
    setDue(shared.due);
    setPriority(shared.priority);
    setWorkspace(shared.workspace);
    setNotes(shared.notes);
    setSaved(shared.saved);
  }, [formStore, slotKey, storeTick]);

  // Sync streaming initial props only before the user starts editing
  useEffect(() => {
    if (dirtyRef.current || saved) return;
    const nextWs = normTaskWorkspace(initialWorkspace || defaultSlug) ?? "personal";
    setTitle(initialTitle);
    setDue(initialDue && isValidIsoDate(initialDue) ? initialDue.trim() : "");
    setPriority(
      initialPriority && VALID_TASK_PRIORITIES.has(initialPriority.toLowerCase())
        ? initialPriority.toLowerCase()
        : "medium",
    );
    setWorkspace(nextWs);
    setNotes(initialNotes || "");
  }, [defaultSlug, initialDue, initialNotes, initialPriority, initialTitle, initialWorkspace, saved]);

  // Load writable workspaces via shared store (or standalone fallback) when interactive mutation is enabled
  useEffect(() => {
    if (!canMutate) return;
    if (formStore) {
      formStore.ensureWorkspacesLoaded();
      return;
    }
    let alive = true;
    setLocalWsState({ status: "loading", options: [] });
    void readActiveSet()
      .then((res) => {
        if (!alive) return;
        const active = Array.isArray(res?.active) ? res.active : [];
        const opts: WorkspaceOption[] = [];
        const seen = new Set<string>();
        const writableMounts = active.filter(
          (m: ActiveMount) =>
            m &&
            m.write !== false &&
            m.role !== "system" &&
            m.role !== "global" &&
            typeof m.slug === "string" &&
            !m.slug.startsWith("_"),
        );
        for (const m of writableMounts) {
          if (m.primary) {
            if (!seen.has("personal")) {
              seen.add("personal");
              opts.push({ value: "personal", label: "Personal workspace" });
            }
            continue;
          }
          const resolved = resolveTaskWorkspaceTarget(m.slug);
          if (!resolved.ok || seen.has(resolved.workspace)) continue;
          seen.add(resolved.workspace);
          opts.push({ value: resolved.workspace, label: m.name?.trim() || m.slug });
        }
        if (active.length === 0) {
          opts.push({ value: "personal", label: "Personal workspace" });
          setLocalWsState({ status: "ready", options: opts });
        } else if (opts.length === 0) {
          setLocalWsState({ status: "ready", options: [], error: "No writable workspace available." });
        } else {
          setLocalWsState({ status: "ready", options: opts });
        }
      })
      .catch((err) => {
        if (!alive) return;
        setLocalWsState({
          status: "error",
          options: [],
          error: presentError(err).headline || "Could not load writable workspaces.",
        });
      });
    return () => {
      alive = false;
    };
  }, [canMutate, formStore]);

  // Move focus to "Open Task" after an interactive Save transition (P2-4)
  useEffect(() => {
    if (saved && justSavedRef.current) {
      justSavedRef.current = false;
      openBtnRef.current?.focus();
    }
  }, [saved]);

  const wsState: WorkspaceLoadState = useMemo(() => {
    if (!canMutate) {
      const opts: WorkspaceOption[] = [{ value: "personal", label: "Personal workspace" }];
      if (workspace && workspace !== "personal") {
        opts.push({ value: workspace, label: workspace });
      }
      return { status: "ready", options: opts };
    }
    if (formStore) {
      const st = formStore.getWorkspacesState();
      return st.status === "idle" ? { status: "loading", options: [] } : st;
    }
    return localWsState;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canMutate, formStore, localWsState, storeTick, workspace]);

  const workspaces = wsState.options;
  const effectiveWorkspace = useMemo(() => {
    if (workspaces.length === 0) return "";
    return workspaces.some((o) => o.value === workspace) ? workspace : workspaces[0].value;
  }, [workspace, workspaces]);

  const wsBlocked =
    canMutate && (wsState.status === "loading" || wsState.status === "error" || workspaces.length === 0);

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canMutate || savingRef.current || saved || wsBlocked || !effectiveWorkspace) return;
    const trimmedTitle = title
      .replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!trimmedTitle) {
      setError("Task title is required.");
      return;
    }
    const trimmedDue = due.trim();
    if (trimmedDue && !isValidIsoDate(trimmedDue)) {
      setError("Due date must be a valid YYYY-MM-DD date.");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      const safeNotes = notes.trim() ? openuiToMarkdown(notes.trim()) : "";
      const created = await createStandaloneTask({
        title: trimmedTitle,
        due: trimmedDue || undefined,
        priority,
        workspace: effectiveWorkspace,
        notes: safeNotes || undefined,
        source: "openui-form",
      });
      if (!mountedRef.current) return;
      justSavedRef.current = true;
      setSaved(created);
      persistDraft({ title: trimmedTitle, workspace: effectiveWorkspace, dirty: true, saved: created });
      emitWebToast({ message: `Created task in ${created.workspace}`, tone: "success" });
      onMutated?.();
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = presentError(err).headline || "Could not create task.";
      setError(msg);
      emitWebToast({ message: msg, tone: "error" });
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  if (saved) {
    const slug = saved.workspace !== "personal" ? saved.workspace : undefined;
    return (
      <div
        className={styles.formCard}
        data-testid="openui-task-draft-saved"
        role="status"
        aria-live="polite"
      >
        <div className={styles.formSavedRow}>
          <span className={styles.formSavedIcon} aria-hidden="true">
            <WebIcon name="check" size={13} />
          </span>
          <div className={styles.formSavedBody}>
            <span className={styles.formSavedTitle}>Task saved: {title.trim() || initialTitle}</span>
            <span className={styles.formSavedMeta}>
              {saved.workspace} · {saved.path}
            </span>
          </div>
          {onEntityClick && (
            <button
              ref={openBtnRef}
              type="button"
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              onClick={() => onEntityClick(saved.path, slug)}
            >
              Open Task
            </button>
          )}
        </div>
      </div>
    );
  }

  const disabled = !canMutate || saving;

  return (
    <form
      className={styles.formCard}
      data-testid="openui-task-draft-form"
      onSubmit={(e) => void handleSubmit(e)}
    >
      <div className={styles.formHeader}>
        <span className={styles.formHeaderTitle}>
          <WebIcon name="listChecks" size={13} />
          <span>Draft Task</span>
        </span>
        {!canMutate && <span className={`${styles.badge} ${styles.badgeMuted}`}>Read-only</span>}
      </div>

      {tainted && (
        <div className={styles.taintBanner} role="note">
          <WebIcon name="alertTriangle" size={12} />
          <span>Review details before saving (external context).</span>
        </div>
      )}

      <div className={styles.formGrid}>
        <label className={`${styles.formField} ${styles.formFieldFull}`} htmlFor={`${formId}-title`}>
          <span className={styles.formLabel}>Title</span>
          <input
            id={`${formId}-title`}
            type="text"
            className={styles.formInput}
            value={title}
            maxLength={200}
            disabled={disabled}
            placeholder="Task title"
            aria-invalid={!title.trim()}
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setTitle(nextVal);
              persistDraft({ title: nextVal, dirty: true });
              if (error) setError("");
            }}
          />
        </label>

        <label className={styles.formField} htmlFor={`${formId}-due`}>
          <span className={styles.formLabel}>Due date</span>
          <input
            id={`${formId}-due`}
            type="date"
            min="1970-01-01"
            max="2100-12-31"
            className={styles.formInput}
            value={due}
            disabled={disabled}
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setDue(nextVal);
              persistDraft({ due: nextVal, dirty: true });
              if (error) setError("");
            }}
          />
        </label>

        <label className={styles.formField} htmlFor={`${formId}-prio`}>
          <span className={styles.formLabel}>Priority</span>
          <select
            id={`${formId}-prio`}
            className={styles.formSelect}
            value={priority}
            disabled={disabled}
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setPriority(nextVal);
              persistDraft({ priority: nextVal, dirty: true });
            }}
          >
            <option value="low">Low</option>
            <option value="medium">Medium</option>
            <option value="high">High</option>
            <option value="urgent">Urgent</option>
          </select>
        </label>

        <div className={`${styles.formField} ${styles.formFieldFull}`}>
          <label className={styles.formLabel} htmlFor={`${formId}-ws`}>
            Workspace
          </label>
          <select
            id={`${formId}-ws`}
            className={styles.formSelect}
            value={effectiveWorkspace}
            disabled={disabled || wsBlocked}
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setWorkspace(nextVal);
              persistDraft({ workspace: nextVal, dirty: true });
            }}
          >
            {wsState.status === "loading" ? (
              <option value="">Loading workspaces…</option>
            ) : workspaces.length === 0 ? (
              <option value="">No writable workspace</option>
            ) : (
              workspaces.map((ws) => (
                <option key={ws.value} value={ws.value}>
                  {ws.label}
                </option>
              ))
            )}
          </select>
          {wsState.error && (
            <span className={styles.formFieldErr} role="alert">
              {wsState.error}
            </span>
          )}
        </div>

        <label className={`${styles.formField} ${styles.formFieldFull}`} htmlFor={`${formId}-notes`}>
          <span className={styles.formLabel}>Notes</span>
          <textarea
            id={`${formId}-notes`}
            className={styles.formTextarea}
            rows={2}
            maxLength={4000}
            value={notes}
            disabled={disabled}
            placeholder="Optional context or acceptance criteria…"
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setNotes(nextVal);
              persistDraft({ notes: nextVal, dirty: true });
            }}
          />
        </label>
      </div>

      {error && (
        <p className={styles.formError} role="alert">
          {error}
        </p>
      )}

      <div className={styles.formFooter}>
        <button
          type="submit"
          className={`${styles.actionBtn} ${styles.actionBtnPrimary} ${styles.formSubmitBtn}`}
          disabled={disabled || wsBlocked || !title.trim()}
        >
          {saving ? "Saving…" : wsState.status === "loading" && canMutate ? "Loading…" : "Save Task"}
        </button>
      </div>
    </form>
  );
}

const ROUTINE_PROMPT_MIN = 10;
const ROUTINE_PROMPT_MAX = 2000;

export function RoutineDraftFormView({
  initialName,
  initialCron,
  initialPrompt,
  initialTimezone,
  slotKey = "routine:default",
  formStore,
  canMutate,
  tainted,
  onOpenRoutines,
  onMutated,
}: {
  initialName: string;
  initialCron: string;
  initialPrompt: string;
  initialTimezone?: string;
  slotKey?: string;
  formStore?: OpenUiFormStateStore;
  canMutate: boolean;
  tainted: boolean;
  onOpenRoutines?: () => void;
  onMutated?: () => void;
}) {
  const formId = useId();
  const storeTick = useStoreTick(formStore);
  const persisted = formStore?.getRoutineDraft(slotKey);

  const [name, setName] = useState(persisted?.name ?? initialName);
  const [cron, setCron] = useState(persisted?.cron ?? initialCron);
  const [timezone, setTimezone] = useState(
    () => persisted?.timezone ?? normalizeRoutineTimezone(initialTimezone),
  );
  const [prompt, setPrompt] = useState(persisted?.prompt ?? initialPrompt);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState<{ id: string; path: string; scheduled?: boolean } | null>(
    persisted?.created ?? null,
  );

  const dirtyRef = useRef(Boolean(persisted?.dirty));
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const openBtnRef = useRef<HTMLButtonElement | null>(null);
  const justCreatedRef = useRef(false);

  const persistRoutine = useCallback(
    (next: Partial<RoutineDraftPersistedState>) => {
      if (!formStore) return;
      const merged: RoutineDraftPersistedState = {
        name: next.name ?? name,
        cron: next.cron ?? cron,
        timezone: next.timezone ?? timezone,
        prompt: next.prompt ?? prompt,
        dirty: next.dirty ?? dirtyRef.current,
        created: next.created !== undefined ? next.created : created,
      };
      formStore.setRoutineDraft(slotKey, merged);
    },
    [created, cron, formStore, name, prompt, slotKey, timezone],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Sync from shared store (inline <-> expand modal live sync)
  useEffect(() => {
    if (!formStore) return;
    const shared = formStore.getRoutineDraft(slotKey);
    if (!shared) return;
    dirtyRef.current = shared.dirty;
    setName(shared.name);
    setCron(shared.cron);
    setTimezone(shared.timezone);
    setPrompt(shared.prompt);
    setCreated(shared.created);
  }, [formStore, slotKey, storeTick]);

  useEffect(() => {
    if (dirtyRef.current || created) return;
    setName(initialName);
    setCron(initialCron);
    setPrompt(initialPrompt);
    setTimezone(normalizeRoutineTimezone(initialTimezone));
  }, [created, initialCron, initialName, initialPrompt, initialTimezone]);

  useEffect(() => {
    if (created && justCreatedRef.current) {
      justCreatedRef.current = false;
      openBtnRef.current?.focus();
    }
  }, [created]);

  const cleanName = useMemo(
    () =>
      name
        .replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    [name],
  );
  const nameValid = cleanName.length > 0;
  const cronCheck = useMemo(() => validateCronExpression(cron), [cron]);
  const cronSummary = useMemo(
    () => (cronCheck.ok ? describeCronSchedule(cronCheck.normalized) : ""),
    [cronCheck],
  );
  const trimmedTz = timezone.trim();
  const tzValid = useMemo(() => Boolean(trimmedTz && isValidIanaTimezone(trimmedTz)), [trimmedTz]);
  const canonicalTz = useMemo(
    () => (tzValid ? (canonicalizeIanaTimezone(trimmedTz) ?? trimmedTz) : trimmedTz),
    [trimmedTz, tzValid],
  );
  const trimmedPromptLen = prompt.trim().length;
  const promptValid = trimmedPromptLen >= ROUTINE_PROMPT_MIN && trimmedPromptLen <= ROUTINE_PROMPT_MAX;

  const canSubmit = Boolean(
    canMutate && !saving && !created && nameValid && cronCheck.ok && tzValid && promptValid,
  );

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!canMutate || savingRef.current || created) return;
    if (!nameValid) {
      setError("Routine name is required.");
      return;
    }
    if (!cronCheck.ok) {
      setError(cronCheck.error);
      return;
    }
    if (!tzValid) {
      setError("Enter a canonical IANA time zone (e.g. Asia/Ho_Chi_Minh or UTC).");
      return;
    }
    const cleanPrompt = prompt.trim();
    if (cleanPrompt.length < ROUTINE_PROMPT_MIN || cleanPrompt.length > ROUTINE_PROMPT_MAX) {
      setError(
        `Routine instructions must be between ${ROUTINE_PROMPT_MIN} and ${ROUTINE_PROMPT_MAX} characters.`,
      );
      return;
    }

    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      const result = await createWorkspaceRoutine({
        name: cleanName,
        cron: cronCheck.normalized,
        timezone: canonicalTz,
        prompt: cleanPrompt,
      });
      if (!result?.id || !result?.path) {
        throw new Error("Server did not confirm routine creation.");
      }
      if (!mountedRef.current) return;
      justCreatedRef.current = true;
      setCreated(result);
      persistRoutine({
        name: cleanName,
        cron: cronCheck.normalized,
        timezone: canonicalTz,
        dirty: true,
        created: result,
      });
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(ROUTINES_CHANGED_EVENT));
      }
      onMutated?.();
      if (result.scheduled === false) {
        emitWebToast({
          message: `Routine "${cleanName}" saved, but not scheduled — check schedule in Routines.`,
          tone: "info",
        });
      } else {
        emitWebToast({
          message: `Routine "${cleanName}" created and scheduled.`,
          tone: "success",
        });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = presentError(err).headline || "Could not create routine.";
      setError(msg);
      emitWebToast({ message: msg, tone: "error" });
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  if (created) {
    const unscheduled = created.scheduled === false;
    return (
      <div
        className={styles.formCard}
        data-testid="openui-routine-draft-saved"
        role="status"
        aria-live="polite"
      >
        <div className={styles.formSavedRow}>
          <span
            className={`${styles.formSavedIcon} ${unscheduled ? styles.formSavedIconWarn : ""}`}
            aria-hidden="true"
          >
            <WebIcon name={unscheduled ? "alertTriangle" : "check"} size={13} />
          </span>
          <div className={styles.formSavedBody}>
            <span className={styles.formSavedTitle}>
              {unscheduled
                ? `Routine saved (not scheduled): ${cleanName || initialName}`
                : `Routine created: ${cleanName || initialName}`}
            </span>
            <span className={styles.formSavedMeta}>
              {unscheduled
                ? `Check schedule in Routines · ${canonicalTz || timezone}`
                : `${cronSummary || cron.trim()} · ${canonicalTz || timezone}`}
            </span>
          </div>
          {onOpenRoutines && (
            <button
              ref={openBtnRef}
              type="button"
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
              onClick={onOpenRoutines}
            >
              Open Routines
            </button>
          )}
        </div>
      </div>
    );
  }

  const disabled = !canMutate || saving;

  return (
    <form
      className={styles.formCard}
      data-testid="openui-routine-draft-form"
      onSubmit={(e) => void handleSubmit(e)}
    >
      <div className={styles.formHeader}>
        <span className={styles.formHeaderTitle}>
          <WebIcon name="clock" size={13} />
          <span>Draft Routine</span>
        </span>
        {!canMutate && <span className={`${styles.badge} ${styles.badgeMuted}`}>Read-only</span>}
      </div>

      {tainted && (
        <div className={styles.taintBanner} role="note">
          <WebIcon name="alertTriangle" size={12} />
          <span>Review schedule and prompt carefully before saving (external context).</span>
        </div>
      )}

      <div className={styles.formGrid}>
        <div className={`${styles.formField} ${styles.formFieldFull}`}>
          <label className={styles.formLabel} htmlFor={`${formId}-name`}>
            Routine name
          </label>
          <input
            id={`${formId}-name`}
            type="text"
            className={styles.formInput}
            value={name}
            maxLength={120}
            disabled={disabled}
            placeholder="Morning standup digest"
            aria-invalid={!nameValid}
            aria-describedby={!nameValid ? `${formId}-name-err` : undefined}
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setName(nextVal);
              persistRoutine({ name: nextVal, dirty: true });
              if (error) setError("");
            }}
          />
          {!nameValid && (
            <span id={`${formId}-name-err`} className={styles.formFieldErr}>
              Routine name is required.
            </span>
          )}
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor={`${formId}-cron`}>
            Cron schedule (5-field)
          </label>
          <input
            id={`${formId}-cron`}
            type="text"
            className={`${styles.formInput} ${styles.formInputMono}`}
            value={cron}
            maxLength={100}
            disabled={disabled}
            placeholder="0 9 * * 1-5"
            aria-invalid={!cronCheck.ok}
            aria-describedby={`${formId}-cron-desc`}
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setCron(nextVal);
              persistRoutine({ cron: nextVal, dirty: true });
              if (error) setError("");
            }}
          />
          {cronCheck.ok ? (
            <span id={`${formId}-cron-desc`} className={styles.formHint} data-testid="openui-cron-preview">
              {cronSummary}
            </span>
          ) : (
            <span id={`${formId}-cron-desc`} className={styles.formFieldErr}>
              {cronCheck.error}
            </span>
          )}
        </div>

        <div className={styles.formField}>
          <label className={styles.formLabel} htmlFor={`${formId}-tz`}>
            IANA time zone
          </label>
          <input
            id={`${formId}-tz`}
            type="text"
            className={styles.formInput}
            value={timezone}
            maxLength={64}
            disabled={disabled}
            placeholder="Asia/Ho_Chi_Minh"
            aria-invalid={!tzValid}
            aria-describedby={!tzValid ? `${formId}-tz-err` : undefined}
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setTimezone(nextVal);
              persistRoutine({ timezone: nextVal, dirty: true });
              if (error) setError("");
            }}
          />
          {!tzValid && (
            <span id={`${formId}-tz-err`} className={styles.formFieldErr}>
              Use a canonical IANA time zone (e.g. Asia/Ho_Chi_Minh or UTC).
            </span>
          )}
        </div>

        <div className={`${styles.formField} ${styles.formFieldFull}`}>
          <label className={styles.formLabel} htmlFor={`${formId}-prompt`}>
            Instructions ({trimmedPromptLen} / {ROUTINE_PROMPT_MAX})
          </label>
          <textarea
            id={`${formId}-prompt`}
            className={styles.formTextarea}
            rows={3}
            maxLength={ROUTINE_PROMPT_MAX}
            value={prompt}
            disabled={disabled}
            placeholder="Describe what TINA should check or summarize on each run…"
            aria-invalid={!promptValid}
            aria-describedby={!promptValid ? `${formId}-prompt-err` : undefined}
            onChange={(e) => {
              dirtyRef.current = true;
              const nextVal = e.target.value;
              setPrompt(nextVal);
              persistRoutine({ prompt: nextVal, dirty: true });
              if (error) setError("");
            }}
          />
          {!promptValid && (
            <span id={`${formId}-prompt-err`} className={styles.formFieldErr}>
              Enter at least {ROUTINE_PROMPT_MIN} characters.
            </span>
          )}
        </div>
      </div>

      {error && (
        <p className={styles.formError} role="alert">
          {error}
        </p>
      )}

      <div className={styles.formFooter}>
        <span className={styles.formFootNote}>Saves enabled for future runs without running immediately.</span>
        <button
          type="submit"
          className={`${styles.actionBtn} ${styles.actionBtnPrimary} ${styles.formSubmitBtn}`}
          disabled={!canSubmit}
        >
          {saving ? "Saving…" : "Save Routine"}
        </button>
      </div>
    </form>
  );
}
