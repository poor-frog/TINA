/** Shared task frontmatter mutation helpers used by both CopilotKit GenUI (`ToolResultCards`)
 *  and OpenUI Stage 2B (`TaskChecklist`, `TaskDraftForm`) — single source of truth for YAML
 *  patching, path safety, optimistic SHA concurrency, and `tina:tasks-changed` synchronization. */
import { isSafeNavEntityPath } from "../surfaces/chatMeta";
import { readWorkspaceDocument, saveWorkspaceDocument } from "../surfaces/workspaceApi";
import { patchFrontmatterField } from "./knowledgeFriendly";
import { buildStandaloneTaskMarkdown, TASK_FILE_RE } from "./tasksViewHelpers";

export const TASKS_CHANGED_EVENT = "tina:tasks-changed";

export interface TasksChangedEventDetail {
  source?: string;
  path?: string;
  workspace?: string;
  done?: boolean;
  deleted?: boolean;
  meetingId?: number;
}

const VALID_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const FRONTMATTER_BLOCK_RE = /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/;
export const VALID_TASK_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);

export type TaskWorkspaceResolution =
  | { ok: true; workspace: string; slug?: string }
  | { ok: false; reason: string };

/** Fail-closed task workspace target validator matching backend 120-char slug contract.
 *  - Omitted / `*` / `"personal"` (case-insensitive) -> primary personal workspace (`slug: undefined`)
 *  - `_global`, `_system`, leading `_`, `..`, or invalid slug -> rejected fail-closed (never coerced to personal)
 *  - `"seed"` (case-insensitive) -> preserved as `slug: "seed"` so secondary-mounted `seed` and primary `seed`
 *    both resolve to the exact `"seed"` mount on the backend (`m.slug == "seed"`). */
export function resolveTaskWorkspaceTarget(ws?: string | null): TaskWorkspaceResolution {
  const s = (ws ?? "").trim();
  if (!s || s === "*") return { ok: true, workspace: "personal" };
  const lower = s.toLowerCase();
  if (lower === "personal") return { ok: true, workspace: "personal" };
  if (lower === "_global" || lower === "_system" || s.startsWith("_") || s.includes("..")) {
    return { ok: false, reason: "System and global workspaces cannot be modified." };
  }
  if (!VALID_SLUG_RE.test(s)) {
    return { ok: false, reason: "Invalid workspace slug." };
  }
  const normalized = lower === "seed" ? "seed" : s;
  return { ok: true, workspace: normalized, slug: normalized };
}

/** Fail-closed normalized task workspace key (`null` when blocked/invalid — never coerced to `"personal"`). */
export function normTaskWorkspace(ws?: string | null): string | null {
  const res = resolveTaskWorkspaceTarget(ws);
  return res.ok ? res.workspace : null;
}

/** Validate that a task path points strictly to an individual Markdown task under `kg/entities/task/*.md`. */
export function isSafeTaskPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !isSafeNavEntityPath(trimmed) || !TASK_FILE_RE.test(trimmed)) return null;
  if (/^kg\/entities\/task\/(?:index|log)\.md$/i.test(trimmed)) return null;
  return trimmed;
}

/** Validate a real Gregorian `YYYY-MM-DD` date string (rejects invalid dates like `2026-02-31`). */
export function isValidIsoDate(raw: string): boolean {
  const m = ISO_DATE_RE.exec(raw.trim());
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < 1970 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export async function saveTaskDoneToggle(opts: {
  path: string;
  workspace?: string | null;
  title: string;
  nextDone: boolean;
  source?: string;
}): Promise<void> {
  const safePath = isSafeTaskPath(opts.path);
  if (!safePath) {
    throw new Error("Invalid task file path.");
  }
  const wsTarget = resolveTaskWorkspaceTarget(opts.workspace);
  if (!wsTarget.ok) {
    throw new Error(wsTarget.reason);
  }
  const nextStatus = opts.nextDone ? "done" : "open";
  const slug = wsTarget.slug;
  const doc = await readWorkspaceDocument(safePath, slug ? { slug } : undefined);
  if (doc.writable === false) {
    throw new Error("This workspace is read-only.");
  }
  if (!FRONTMATTER_BLOCK_RE.test(doc.content)) {
    throw new Error("Task file is missing valid frontmatter.");
  }
  const safeTitle =
    opts.title
      .replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 60) || "task";
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  let updated = patchFrontmatterField(doc.content, "status", nextStatus);
  updated = patchFrontmatterField(updated, "state", nextStatus);
  updated = patchFrontmatterField(updated, "updated", nowIso);
  if (updated !== doc.content) {
    await saveWorkspaceDocument({
      path: safePath,
      content: updated,
      expected_sha256: doc.sha256 ?? null,
      ...(slug ? { slug } : {}),
      commit: true,
      commit_message: `${opts.nextDone ? "Complete" : "Reopen"} task: ${safeTitle}`,
    });
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<TasksChangedEventDetail>(TASKS_CHANGED_EVENT, {
        detail: {
          source: opts.source ?? "copilot-card",
          path: safePath,
          workspace: wsTarget.workspace,
          done: opts.nextDone,
        },
      }),
    );
  }
}

export async function createStandaloneTask(opts: {
  title: string;
  due?: string;
  priority?: string;
  workspace?: string | null;
  notes?: string;
  source?: string;
}): Promise<{ path: string; workspace: string }> {
  const cleanTitle = opts.title
    .replace(/[\x00-\x1f\x7f\u0085\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  if (!cleanTitle) {
    throw new Error("Task title is required.");
  }
  const cleanDue = (opts.due || "").trim();
  if (cleanDue && !isValidIsoDate(cleanDue)) {
    throw new Error("Due date must be a valid YYYY-MM-DD date.");
  }
  const wsTarget = resolveTaskWorkspaceTarget(opts.workspace);
  if (!wsTarget.ok) {
    throw new Error(wsTarget.reason);
  }
  const cleanPriority = (opts.priority || "").trim().toLowerCase();
  const priority = VALID_TASK_PRIORITIES.has(cleanPriority) ? cleanPriority : undefined;
  const slug = wsTarget.slug;

  const built = buildStandaloneTaskMarkdown({
    title: cleanTitle,
    ...(cleanDue ? { due: cleanDue } : {}),
    ...(priority ? { priority } : {}),
    ...(opts.notes?.trim() ? { note: opts.notes.trim().slice(0, 4_000) } : {}),
  });

  await saveWorkspaceDocument({
    path: built.path,
    content: built.content,
    expected_sha256: null,
    ...(slug ? { slug } : {}),
    commit: true,
    commit_message: `Create task: ${cleanTitle.slice(0, 60)}`,
  });

  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent<TasksChangedEventDetail>(TASKS_CHANGED_EVENT, {
        detail: {
          source: opts.source ?? "openui-form",
          path: built.path,
          workspace: wsTarget.workspace,
          done: false,
        },
      }),
    );
  }
  return { path: built.path, workspace: wsTarget.workspace };
}
