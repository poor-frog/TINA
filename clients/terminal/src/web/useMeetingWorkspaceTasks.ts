"use client";
/** Hook connecting Meeting Detail Action Items directly to TINA's backend Workspace task store
 *  (`kg/entities/task/*.md` via `workspaceApi`), keeping `/meetings/[id]` and `/tasks` in sync
 *  across devices via `tina:tasks-changed`. */
import { useCallback, useEffect, useRef, useState } from "react";
import { presentError } from "../surfaces/apiClient";
import {
  deleteWorkspaceDocument,
  listWorkspaceTree,
  readActiveSet,
  readWorkspaceDocument,
  readWorkspaceFile,
  saveWorkspaceDocument,
} from "../surfaces/workspaceApi";
import { formatYamlScalar, patchFrontmatterField } from "./knowledgeFriendly";
import { emitWebToast } from "./lucian/webToast";

export interface MeetingWorkspaceTask {
  id: string;
  path: string;
  title: string;
  status: string;
  done: boolean;
  assignee?: string;
  due?: string;
  meetingId: string;
  sourceActionId?: string;
}

const TASK_FILE_RE = /^kg\/entities\/task\/(?!index\.md$|log\.md$)[^/]+\.md$/;
const OTHER_MEETING_FILE_RE = /^kg\/entities\/task\/meeting-(\d+)-/;
const MAX_TASK_FILES_TO_SCAN = 120;
const MAX_READ_CONCURRENCY = 6;

function isDoneStatus(raw: string): boolean {
  const s = raw.trim().toLowerCase();
  return s === "done" || s === "completed" || s === "accepted";
}

function sanitizeTaskText(raw: string): string {
  return raw
    .replace(/[\r\n\t\u0085\u2028\u2029]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
}

function decodeYamlDoubleQuoted(inner: string): string {
  return inner.replace(
    /\\(?:([\\"\/bfnrt0 ])|x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/g,
    (match, simple, hex2, hex4, hex8) => {
      if (simple) {
        switch (simple) {
          case "\\":
            return "\\";
          case '"':
            return '"';
          case "/":
            return "/";
          case "b":
            return "\b";
          case "f":
            return "\f";
          case "n":
            return "\n";
          case "r":
            return "\r";
          case "t":
            return "\t";
          case "0":
            return "\0";
          case " ":
            return " ";
          default:
            return simple;
        }
      }
      if (hex2) return String.fromCodePoint(parseInt(hex2, 16));
      if (hex4) return String.fromCodePoint(parseInt(hex4, 16));
      if (hex8) return String.fromCodePoint(parseInt(hex8, 16));
      return match;
    },
  );
}

function hasOddTrailingBackslashes(value: string): boolean {
  let count = 0;
  for (let i = value.length - 1; i >= 0 && value[i] === "\\"; i -= 1) {
    count += 1;
  }
  return count % 2 === 1;
}

function joinYamlContinuation(lines: string[]): string {
  if (lines.length === 0) return "";
  let acc = lines[0].trim();
  const isDoubleQuoted = acc.startsWith('"');
  for (let i = 1; i < lines.length; i += 1) {
    const next = lines[i].trim();
    if (!next) continue;
    if (isDoubleQuoted && hasOddTrailingBackslashes(acc)) {
      acc = `${acc.slice(0, -1)}${next}`;
    } else {
      acc = `${acc.trimEnd()} ${next}`;
    }
  }
  return acc;
}

function unquoteScalar(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return decodeYamlDoubleQuoted(s.slice(1, -1));
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

export function parseMeetingTaskFrontmatter(
  path: string,
  content: string,
): {
  title: string;
  status: string;
  done: boolean;
  priority: string;
  assignee?: string;
  due?: string;
  source?: string;
  meetingId?: string;
  meetingTitle?: string;
  sourceActionId?: string;
  segmentId?: string;
  startMs?: number;
  body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta: Record<string, string> = {};
  let body = content;
  if (match) {
    const entries: Array<{ key: string; lines: string[] }> = [];
    for (const line of match[1].split(/\r?\n/)) {
      if (!line || line.trim().startsWith("#")) continue;
      if (/^\s/.test(line)) {
        const current = entries[entries.length - 1];
        if (current) current.lines.push(line);
        continue;
      }
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).trim().toLowerCase();
        entries.push({ key, lines: [line.slice(idx + 1)] });
      }
    }
    for (const entry of entries) {
      meta[entry.key] = unquoteScalar(joinYamlContinuation(entry.lines));
    }
    body = match[2].trim();
  }
  const fallbackTitle = path.split("/").pop()?.replace(/\.md$/i, "") || path;
  const status = (meta.status || meta.state || "open").toLowerCase();
  const ownerCandidate = meta.owner?.trim();
  const nonNumericOwner = ownerCandidate && !/^\d+$/.test(ownerCandidate) ? ownerCandidate : undefined;
  const parsedStartMs = meta.start_ms !== undefined && /^\d+$/.test(meta.start_ms.trim())
    ? Number(meta.start_ms.trim())
    : undefined;
  return {
    title: meta.title || fallbackTitle,
    status,
    done: isDoneStatus(status),
    priority: (meta.priority || "").toLowerCase(),
    assignee: meta.assignee || meta.assignee_label || nonNumericOwner || undefined,
    due: meta.due || undefined,
    source: meta.source || undefined,
    meetingId: meta.meeting_id || undefined,
    meetingTitle: meta.meeting_title || undefined,
    sourceActionId: meta.source_action_id || undefined,
    segmentId: meta.segment_id || undefined,
    startMs: parsedStartMs,
    body,
  };
}

function slugifyTaskTitle(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  return ascii || "action";
}

function shortUniqueSuffix(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(-8);
}

export function buildMeetingTaskMarkdown(opts: {
  slug: string;
  title: string;
  meetingId: string;
  meetingTitle?: string;
  status: "open" | "done";
  assignee?: string;
  due?: string;
  sourceActionId?: string;
  segmentId?: string;
}): string {
  const nowIso = new Date().toISOString();
  const cleanTitle = sanitizeTaskText(opts.title);
  const label = sanitizeTaskText(opts.meetingTitle || "") || `Meeting ${opts.meetingId}`;
  const lines = [
    "---",
    `id: ${formatYamlScalar(`task/${opts.slug}`)}`,
    "type: task",
    `title: ${formatYamlScalar(cleanTitle)}`,
    `status: ${opts.status}`,
    `state: ${opts.status}`,
    "source: meeting",
    `meeting_id: ${/^[1-9]\d*$/.test(opts.meetingId) ? opts.meetingId : formatYamlScalar(opts.meetingId)}`,
    `meeting_title: ${formatYamlScalar(label)}`,
  ];
  const cleanSourceId = opts.sourceActionId ? sanitizeTaskText(opts.sourceActionId) : "";
  if (cleanSourceId) {
    lines.push(`source_action_id: ${formatYamlScalar(cleanSourceId)}`);
  }
  const cleanSegmentId = opts.segmentId ? sanitizeTaskText(opts.segmentId) : "";
  if (cleanSegmentId) {
    lines.push(`segment_id: ${formatYamlScalar(cleanSegmentId)}`);
  }
  const cleanAssignee = opts.assignee ? sanitizeTaskText(opts.assignee) : "";
  if (cleanAssignee) {
    lines.push(`assignee: ${formatYamlScalar(cleanAssignee)}`);
  }
  const cleanDue = opts.due ? sanitizeTaskText(opts.due) : "";
  if (cleanDue) {
    lines.push(`due: ${formatYamlScalar(cleanDue)}`);
  }
  lines.push(`created: ${formatYamlScalar(nowIso)}`);
  lines.push(`updated: ${formatYamlScalar(nowIso)}`);
  lines.push("---");
  const href = cleanSegmentId
    ? `/meetings/${opts.meetingId}?segment=${encodeURIComponent(cleanSegmentId)}`
    : `/meetings/${opts.meetingId}`;
  lines.push(`Source: [${label}](${href}).`);
  lines.push("");
  return lines.join("\n");
}

function emitTasksChanged(meetingId: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent("tina:tasks-changed", {
      detail: { source: "meeting-detail", meetingId },
    }),
  );
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
  shouldContinue?: () => boolean,
): Promise<Array<R | undefined>> {
  const results: Array<R | undefined> = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      if (shouldContinue && !shouldContinue()) return;
      const idx = cursor++;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

type WorkspaceAccess = "pending" | "read-write" | "read-only" | "unavailable";

export function useMeetingWorkspaceTasks({
  meetingId,
  meetingTitle,
  workspaceId,
  meetingsOnly,
  meetingResolved = true,
  shared = false,
}: {
  meetingId: string;
  meetingTitle: string;
  workspaceId?: string;
  meetingsOnly: boolean;
  meetingResolved?: boolean;
  shared?: boolean;
}) {
  const validNumericId = /^[1-9]\d*$/.test(meetingId);
  const workspaceSlug = workspaceId?.trim() || undefined;
  const baseEligible = !meetingsOnly && meetingResolved && validNumericId;

  const [sharedAccess, setSharedAccess] = useState<{ slug: string; access: WorkspaceAccess } | null>(null);

  useEffect(() => {
    if (!baseEligible || !workspaceSlug) {
      setSharedAccess(null);
      return;
    }
    let alive = true;
    setSharedAccess({ slug: workspaceSlug, access: "pending" });
    void readActiveSet()
      .then((res) => {
        if (!alive) return;
        const mount = (res?.active ?? []).find((entry) => entry.slug === workspaceSlug);
        if (!mount) {
          setSharedAccess({ slug: workspaceSlug, access: "unavailable" });
        } else {
          setSharedAccess({
            slug: workspaceSlug,
            access: mount.write ? "read-write" : "read-only",
          });
        }
      })
      .catch(() => {
        if (alive) {
          setSharedAccess({ slug: workspaceSlug, access: "unavailable" });
        }
      });
    return () => {
      alive = false;
    };
  }, [baseEligible, workspaceSlug]);

  const effectiveAccess: WorkspaceAccess = !baseEligible
    ? "unavailable"
    : workspaceSlug
      ? sharedAccess?.slug === workspaceSlug
        ? sharedAccess.access
        : "pending"
      : shared
        ? "unavailable"
        : "read-write";

  const canReadBackend = effectiveAccess === "read-write" || effectiveAccess === "read-only";
  const canWriteBackend = effectiveAccess === "read-write";
  const readOnly = Boolean(
    baseEligible && (effectiveAccess === "read-only" || (shared && effectiveAccess === "unavailable")),
  );

  const [tasks, setTasks] = useState<MeetingWorkspaceTask[]>([]);
  const [loading, setLoading] = useState(false);
  const [adding, setAdding] = useState(false);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());

  const mountedRef = useRef(true);
  const activeKeyRef = useRef(`${meetingId}:${workspaceSlug ?? ""}`);
  activeKeyRef.current = `${meetingId}:${workspaceSlug ?? ""}`;
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const loadSerialRef = useRef(0);
  const loadPromiseRef = useRef<{ key: string; serial: number; promise: Promise<void> } | null>(null);
  const busyRef = useRef<Set<string>>(new Set());
  const manualAddInFlightRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncBusyIds = useCallback(() => {
    if (!mountedRef.current) return;
    const prefix = `${activeKeyRef.current}::`;
    const visible = new Set<string>();
    for (const token of busyRef.current) {
      if (token.startsWith(prefix)) {
        visible.add(token.slice(prefix.length));
      }
    }
    setBusyIds(visible);
  }, []);

  const markBusy = useCallback(
    (targetKey: string, ids: string | string[], busy: boolean) => {
      const list = Array.isArray(ids) ? ids : [ids];
      for (const id of list) {
        const token = `${targetKey}::${id}`;
        if (busy) busyRef.current.add(token);
        else busyRef.current.delete(token);
      }
      syncBusyIds();
    },
    [syncBusyIds],
  );

  const hasBusy = useCallback((targetKey: string, ids: string | string[]) => {
    const list = Array.isArray(ids) ? ids : [ids];
    return list.some((id) => busyRef.current.has(`${targetKey}::${id}`));
  }, []);

  const loadTasks = useCallback(async () => {
    if (!canReadBackend) {
      setTasks([]);
      setLoading(false);
      return;
    }
    const targetKey = `${meetingId}:${workspaceSlug ?? ""}`;
    const serial = ++loadSerialRef.current;
    setLoading(true);
    const run = (async () => {
      try {
        const scope = workspaceSlug ? { slug: workspaceSlug } : undefined;
        const tree = scope ? await listWorkspaceTree(scope) : await listWorkspaceTree();
        if (!mountedRef.current || activeKeyRef.current !== targetKey || serial !== loadSerialRef.current) {
          return;
        }
        const taskFiles = tree.filter((file) => {
          if (!TASK_FILE_RE.test(file)) return false;
          const otherMatch = file.match(OTHER_MEETING_FILE_RE);
          return !otherMatch || otherMatch[1] === meetingId;
        });
        const meetingPrefix = `kg/entities/task/meeting-${meetingId}-`;
        const prioritized = [
          ...taskFiles.filter((f) => f.startsWith(meetingPrefix)),
          ...taskFiles.filter((f) => !f.startsWith(meetingPrefix) && f.startsWith("kg/entities/task/voice-")),
          ...taskFiles.filter((f) => !f.startsWith(meetingPrefix) && !f.startsWith("kg/entities/task/voice-")),
        ].slice(0, MAX_TASK_FILES_TO_SCAN);

        const rawLoaded = await mapWithConcurrency(
          prioritized,
          MAX_READ_CONCURRENCY,
          async (path): Promise<MeetingWorkspaceTask | null> => {
            try {
              const content = scope ? await readWorkspaceFile(path, scope) : await readWorkspaceFile(path);
              if (content === null) return null;
              const parsed = parseMeetingTaskFrontmatter(path, content);
              const matchesMeeting =
                parsed.meetingId === meetingId || path.startsWith(meetingPrefix);
              if (!matchesMeeting) return null;
              return {
                id: `ws-task:${path}`,
                path,
                title: parsed.title,
                status: parsed.status,
                done: parsed.done,
                assignee: parsed.assignee,
                due: parsed.due,
                meetingId,
                sourceActionId: parsed.sourceActionId,
              };
            } catch {
              return null;
            }
          },
          () => mountedRef.current && activeKeyRef.current === targetKey && serial === loadSerialRef.current,
        );

        const loaded = rawLoaded.filter(
          (item): item is MeetingWorkspaceTask => item !== null && item !== undefined,
        );

        if (!mountedRef.current || activeKeyRef.current !== targetKey || serial !== loadSerialRef.current) {
          return;
        }
        tasksRef.current = loaded;
        setTasks(loaded);
      } catch {
        // Best-effort initial hydration; individual mutations surface loud error toasts.
      } finally {
        if (loadPromiseRef.current?.serial === serial) {
          loadPromiseRef.current = null;
        }
        if (mountedRef.current && activeKeyRef.current === targetKey && serial === loadSerialRef.current) {
          setLoading(false);
        }
      }
    })();
    loadPromiseRef.current = { key: targetKey, serial, promise: run };
    await run;
  }, [canReadBackend, meetingId, workspaceSlug]);

  useEffect(() => {
    setTasks([]);
    tasksRef.current = [];
    setAdding(false);
    manualAddInFlightRef.current = false;
    syncBusyIds();
    void loadTasks();
    if (!canReadBackend || typeof window === "undefined") return;
    const onChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string; meetingId?: string }>).detail;
      if (detail?.source === "meeting-detail" && detail?.meetingId === meetingId) return;
      void loadTasks();
    };
    window.addEventListener("tina:tasks-changed", onChanged);
    return () => {
      loadSerialRef.current += 1;
      window.removeEventListener("tina:tasks-changed", onChanged);
    };
  }, [canReadBackend, loadTasks, meetingId, syncBusyIds]);

  const createTaskInternal = useCallback(
    async (
      rawTitle: string,
      opts?: {
        assignee?: string;
        due?: string;
        status?: "open" | "done";
        sourceActionId?: string;
        segmentId?: string;
      },
    ): Promise<MeetingWorkspaceTask | null> => {
      const title = sanitizeTaskText(rawTitle);
      if (!canWriteBackend || !title) return null;
      const targetKey = `${meetingId}:${workspaceSlug ?? ""}`;
      const status = opts?.status ?? "open";
      const slug = `meeting-${meetingId}-${slugifyTaskTitle(title)}-${shortUniqueSuffix()}`;
      const path = `kg/entities/task/${slug}.md`;
      const content = buildMeetingTaskMarkdown({
        slug,
        title,
        meetingId,
        meetingTitle,
        status,
        assignee: opts?.assignee,
        due: opts?.due,
        sourceActionId: opts?.sourceActionId,
        segmentId: opts?.segmentId,
      });

      try {
        await saveWorkspaceDocument({
          path,
          ...(workspaceSlug ? { slug: workspaceSlug } : {}),
          content,
          expected_sha256: null,
          commit: false,
          commit_message: `Create meeting action item: ${title.slice(0, 120)}`,
        });
        // Notify `/tasks` even if this view switched meetings or unmounted mid-write.
        emitTasksChanged(meetingId);
        if (!mountedRef.current || activeKeyRef.current !== targetKey) return null;
        // Invalidate any stale in-flight loadTasks() so it cannot revert this write.
        loadSerialRef.current += 1;
        const created: MeetingWorkspaceTask = {
          id: `ws-task:${path}`,
          path,
          title,
          status,
          done: status === "done",
          assignee: opts?.assignee ? sanitizeTaskText(opts.assignee) || undefined : undefined,
          due: opts?.due ? sanitizeTaskText(opts.due) || undefined : undefined,
          meetingId,
          sourceActionId: opts?.sourceActionId,
        };
        setTasks((cur) => {
          const next = [...cur.filter((item) => item.path !== path), created];
          tasksRef.current = next;
          return next;
        });
        return created;
      } catch (err) {
        if (mountedRef.current && activeKeyRef.current === targetKey) {
          emitWebToast({
            message: presentError(err).headline || "Could not save task to workspace.",
            tone: "error",
          });
        }
        return null;
      }
    },
    [canWriteBackend, meetingId, meetingTitle, workspaceSlug],
  );

  const createTask = useCallback(
    async (
      rawTitle: string,
      opts?: {
        assignee?: string;
        due?: string;
        status?: "open" | "done";
        sourceActionId?: string;
        segmentId?: string;
      },
    ): Promise<MeetingWorkspaceTask | null> => {
      if (!canWriteBackend || manualAddInFlightRef.current) return null;
      const targetKey = `${meetingId}:${workspaceSlug ?? ""}`;
      manualAddInFlightRef.current = true;
      setAdding(true);
      try {
        return await createTaskInternal(rawTitle, opts);
      } finally {
        manualAddInFlightRef.current = false;
        if (mountedRef.current && activeKeyRef.current === targetKey) {
          setAdding(false);
        }
      }
    },
    [canWriteBackend, createTaskInternal, meetingId, workspaceSlug],
  );

  const toggleWorkspaceTask = useCallback(
    async (task: MeetingWorkspaceTask, nextDone: boolean): Promise<boolean> => {
      const targetKey = `${meetingId}:${workspaceSlug ?? ""}`;
      if (!canWriteBackend || hasBusy(targetKey, task.path)) return false;
      const nextStatus = nextDone ? "done" : "open";
      markBusy(targetKey, task.path, true);
      try {
        const scope = workspaceSlug ? { slug: workspaceSlug } : undefined;
        const doc = scope
          ? await readWorkspaceDocument(task.path, scope)
          : await readWorkspaceDocument(task.path);
        let patched = patchFrontmatterField(doc.content, "status", nextStatus);
        patched = patchFrontmatterField(patched, "state", nextStatus);
        patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
        await saveWorkspaceDocument({
          path: task.path,
          ...(workspaceSlug ? { slug: workspaceSlug } : {}),
          content: patched,
          expected_sha256: doc.sha256,
          commit: false,
          commit_message: `${nextDone ? "Complete" : "Reopen"} task ${task.title.slice(0, 120)}`,
        });
        emitTasksChanged(meetingId);
        if (!mountedRef.current || activeKeyRef.current !== targetKey) return false;
        loadSerialRef.current += 1;
        setTasks((cur) => {
          const next = cur.map((item) =>
            item.path === task.path ? { ...item, status: nextStatus, done: nextDone } : item,
          );
          tasksRef.current = next;
          return next;
        });
        return true;
      } catch (err) {
        if (mountedRef.current && activeKeyRef.current === targetKey) {
          emitWebToast({
            message: presentError(err).headline || "Could not update task status.",
            tone: "error",
          });
        }
        return false;
      } finally {
        markBusy(targetKey, task.path, false);
      }
    },
    [canWriteBackend, hasBusy, markBusy, meetingId, workspaceSlug],
  );

  const promoteAndToggleActionItem = useCallback(
    async (
      item: {
        id: string;
        aliasIds?: string[];
        text: string;
        assignee?: string;
        due?: string;
        taskPath?: string;
        segmentId?: string;
      },
      nextDone: boolean,
    ): Promise<boolean> => {
      if (!canWriteBackend) return false;
      const targetKey = `${meetingId}:${workspaceSlug ?? ""}`;
      const relatedIds = [item.id, ...(item.aliasIds ?? [])];
      const lockKeys = relatedIds.map((id) => `promote:${id}`);
      if (hasBusy(targetKey, lockKeys)) return false;

      markBusy(targetKey, lockKeys, true);
      try {
        // Wait for any in-flight initial hydration so we never create a duplicate file for an existing task.
        const inflight = loadPromiseRef.current;
        if (inflight && inflight.key === targetKey) {
          await inflight.promise;
          if (!mountedRef.current || activeKeyRef.current !== targetKey) return false;
        }
        const relatedSet = new Set(relatedIds);
        const normText = item.text.trim().toLowerCase();
        const existing = tasksRef.current.find(
          (t) =>
            (item.taskPath && t.path === item.taskPath) ||
            (t.sourceActionId && relatedSet.has(t.sourceActionId)) ||
            t.title.trim().toLowerCase() === normText,
        );
        if (existing) {
          return await toggleWorkspaceTask(existing, nextDone);
        }
        const created = await createTaskInternal(item.text, {
          assignee: item.assignee,
          due: item.due,
          status: nextDone ? "done" : "open",
          sourceActionId: item.id,
          segmentId: item.segmentId,
        });
        return Boolean(created);
      } finally {
        markBusy(targetKey, lockKeys, false);
      }
    },
    [canWriteBackend, createTaskInternal, hasBusy, markBusy, meetingId, toggleWorkspaceTask, workspaceSlug],
  );

  const updateWorkspaceTask = useCallback(
    async (
      taskPath: string,
      patch: { title: string; assignee?: string | null; due?: string | null },
    ): Promise<boolean> => {
      const clean = sanitizeTaskText(patch.title);
      const targetKey = `${meetingId}:${workspaceSlug ?? ""}`;
      if (!canWriteBackend || !clean || hasBusy(targetKey, taskPath)) return false;
      const hasAssignee = patch.assignee !== undefined;
      const cleanAssignee = hasAssignee ? sanitizeTaskText(patch.assignee || "") : undefined;
      const hasDue = patch.due !== undefined;
      const cleanDue = hasDue ? sanitizeTaskText(patch.due || "") : undefined;
      markBusy(targetKey, taskPath, true);
      try {
        const scope = workspaceSlug ? { slug: workspaceSlug } : undefined;
        const doc = scope
          ? await readWorkspaceDocument(taskPath, scope)
          : await readWorkspaceDocument(taskPath);
        let patched = patchFrontmatterField(doc.content, "title", clean);
        if (hasAssignee) {
          patched = patchFrontmatterField(patched, "assignee", cleanAssignee || "");
        }
        if (hasDue) {
          patched = patchFrontmatterField(patched, "due", cleanDue || "");
        }
        patched = patchFrontmatterField(patched, "updated", new Date().toISOString());
        await saveWorkspaceDocument({
          path: taskPath,
          ...(workspaceSlug ? { slug: workspaceSlug } : {}),
          content: patched,
          expected_sha256: doc.sha256,
          commit: false,
          commit_message: `Update task ${clean.slice(0, 120)}`,
        });
        emitTasksChanged(meetingId);
        if (!mountedRef.current || activeKeyRef.current !== targetKey) return false;
        loadSerialRef.current += 1;
        setTasks((cur) => {
          const next = cur.map((item) =>
            item.path === taskPath
              ? {
                  ...item,
                  title: clean,
                  ...(hasAssignee ? { assignee: cleanAssignee || undefined } : {}),
                  ...(hasDue ? { due: cleanDue || undefined } : {}),
                }
              : item,
          );
          tasksRef.current = next;
          return next;
        });
        return true;
      } catch (err) {
        if (mountedRef.current && activeKeyRef.current === targetKey) {
          emitWebToast({
            message: presentError(err).headline || "Could not update task.",
            tone: "error",
          });
        }
        return false;
      } finally {
        markBusy(targetKey, taskPath, false);
      }
    },
    [canWriteBackend, hasBusy, markBusy, meetingId, workspaceSlug],
  );

  const renameWorkspaceTask = useCallback(
    async (taskPath: string, nextTitle: string): Promise<boolean> =>
      updateWorkspaceTask(taskPath, { title: nextTitle }),
    [updateWorkspaceTask],
  );

  const deleteWorkspaceTask = useCallback(
    async (taskPath: string): Promise<boolean> => {
      const targetKey = `${meetingId}:${workspaceSlug ?? ""}`;
      if (!canWriteBackend || hasBusy(targetKey, taskPath)) return false;
      markBusy(targetKey, taskPath, true);
      try {
        const scope = workspaceSlug ? { slug: workspaceSlug } : undefined;
        const doc = scope
          ? await readWorkspaceDocument(taskPath, scope)
          : await readWorkspaceDocument(taskPath);
        await deleteWorkspaceDocument({
          path: taskPath,
          expected_sha256: doc.sha256,
          ...(workspaceSlug ? { slug: workspaceSlug } : {}),
        });
        emitTasksChanged(meetingId);
        if (!mountedRef.current || activeKeyRef.current !== targetKey) return false;
        loadSerialRef.current += 1;
        setTasks((cur) => {
          const next = cur.filter((item) => item.path !== taskPath);
          tasksRef.current = next;
          return next;
        });
        return true;
      } catch (err) {
        if (mountedRef.current && activeKeyRef.current === targetKey) {
          emitWebToast({
            message: presentError(err).headline || "Could not delete task.",
            tone: "error",
          });
        }
        return false;
      } finally {
        markBusy(targetKey, taskPath, false);
      }
    },
    [canWriteBackend, hasBusy, markBusy, meetingId, workspaceSlug],
  );

  return {
    backendEnabled: canWriteBackend,
    canReadBackend,
    readOnly,
    tasks,
    loading,
    adding,
    busyIds,
    reload: loadTasks,
    createTask,
    toggleWorkspaceTask,
    promoteAndToggleActionItem,
    updateWorkspaceTask,
    renameWorkspaceTask,
    deleteWorkspaceTask,
  };
}
