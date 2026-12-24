/** Pure helpers for TasksView: frontmatter parsing (via shared unquoting YAML parser),
 *  Assigned-to-me matching, due-date bucketing, grouping by meeting/due, and Markdown serialization. */
import { formatYamlScalar, patchFrontmatterField } from "./knowledgeFriendly";
import { parseMeetingTaskFrontmatter } from "./useMeetingWorkspaceTasks";
import type { MeetingMock } from "../surfaces/meetingModel";
import type { ActiveMount, AttachedWorkspaces, Membership } from "../surfaces/workspaceApi";

export const PERSONAL_WORKSPACE_KEY = "__personal__";
export const TASK_FILE_RE = /^kg\/entities\/task\/(?!(?:[iI][nN][dD][eE][xX]|[lL][oO][gG])\.[mM][dD]$)[^/]+\.md$/;

export interface WorkspaceCatalogEntry {
  /** Select value: "" for personal primary, or the workspace slug for extra private / shared workspaces. */
  value: string;
  /** API slug passed to workspaceApi (`undefined` for personal primary). */
  slug?: string;
  label: string;
  kind: "personal" | "private" | "shared";
  role?: string;
  writable: boolean;
}

export interface WorkspaceTaskItem {
  /** Composite key `${workspaceSlug || "__personal__"}::${path}` — unique across all workspaces. */
  key: string;
  path: string;
  workspaceSlug?: string;
  workspaceLabel: string;
  workspaceKind: "personal" | "private" | "shared";
  workspaceWritable: boolean;
  title: string;
  state: string;
  done: boolean;
  starred?: boolean;
  priority: string;
  due?: string;
  assignee?: string;
  source?: string;
  meetingId?: string;
  meetingTitle?: string;
  sourceActionId?: string;
  segmentId?: string;
  startMs?: number;
  body: string;
}

export type TaskGroupMode = "list" | "workspace" | "meeting" | "due";
export type TaskSortMode = "default" | "priority" | "due" | "title";
export type TaskDueBucket = "overdue" | "today" | "upcoming" | "scheduled" | "none" | "completed";

const PRIORITY_RANK: Record<string, number> = {
  urgent: 0,
  high: 1,
  medium: 2,
  low: 3,
};

function sortableDueRank(due: string | undefined, now: Date): number {
  const raw = (due || "").trim();
  if (!raw) return Number.MAX_SAFE_INTEGER;
  const iso = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    const t = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])).getTime();
    if (Number.isFinite(t)) return t;
  }
  const lower = raw.toLowerCase();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (lower === "today" || lower === "hôm nay" || lower === "hom nay") return todayStart;
  if (lower === "tomorrow" || lower === "ngày mai" || lower === "ngay mai") return todayStart + 86_400_000;
  return Number.MAX_SAFE_INTEGER - 1;
}

export function isTaskHighPriority(priority: string | undefined): boolean {
  const p = (priority || "").trim().toLowerCase();
  return p === "urgent" || p === "high";
}

export function sortWorkspaceTasks(
  tasks: WorkspaceTaskItem[],
  mode: TaskSortMode,
  now: Date = new Date(),
): WorkspaceTaskItem[] {
  if (mode === "default") return tasks;
  const copy = [...tasks];
  if (mode === "priority") {
    return copy.sort((a, b) => {
      const ra = PRIORITY_RANK[a.priority.trim().toLowerCase()] ?? 4;
      const rb = PRIORITY_RANK[b.priority.trim().toLowerCase()] ?? 4;
      return ra - rb || a.title.localeCompare(b.title);
    });
  }
  if (mode === "due") {
    return copy.sort((a, b) => {
      const da = sortableDueRank(a.due, now);
      const db = sortableDueRank(b.due, now);
      return da - db || a.title.localeCompare(b.title);
    });
  }
  return copy.sort((a, b) => a.title.localeCompare(b.title));
}

export function makeTaskKey(workspaceSlug: string | undefined, path: string): string {
  return `${workspaceSlug || PERSONAL_WORKSPACE_KEY}::${path}`;
}

export function buildWorkspaceCatalog(opts: {
  attached?: AttachedWorkspaces | null;
  activeSet?: ActiveMount[] | null;
  memberships?: Membership[] | null;
}): WorkspaceCatalogEntry[] {
  const attached = opts.attached ?? { active: null, slots: {} };
  const activeSet = opts.activeSet ?? [];
  const memberships = opts.memberships ?? [];
  const slots = attached.slots ?? {};
  const seedSlug = attached.active ?? "seed";
  const primaryMount = activeSet.find((m) => m.primary);
  const personalRaw = (slots[seedSlug]?.name || primaryMount?.name || "").trim();
  const personalLabel = personalRaw && personalRaw.toLowerCase() !== "personal" ? personalRaw : "My workspace";

  const entries: WorkspaceCatalogEntry[] = [
    {
      value: "",
      slug: undefined,
      label: personalLabel,
      kind: "personal",
      writable: true,
    },
  ];

  const seenSlugs = new Set<string>();
  const sharedIds = new Set(memberships.map((m) => m.workspace_id).filter(Boolean));

  for (const [slotSlug, meta] of Object.entries(slots)) {
    if (
      !slotSlug
      || meta?.archived
      || slotSlug === seedSlug
      || slotSlug === "seed-prev"
      || slotSlug.startsWith("_")
      || slotSlug.startsWith(".")
      || sharedIds.has(slotSlug)
      || seenSlugs.has(slotSlug)
    ) {
      continue;
    }
    seenSlugs.add(slotSlug);
    entries.push({
      value: slotSlug,
      slug: slotSlug,
      label: (meta?.name || meta?.repo || slotSlug).trim() || slotSlug,
      kind: "private",
      writable: true,
    });
  }

  for (const mount of activeSet) {
    const slug = (mount.slug || "").trim();
    if (
      !slug
      || mount.primary
      || mount.role === "shared"
      || mount.role === "system"
      || mount.role === "global"
      || slug === seedSlug
      || slug === "seed-prev"
      || slug.startsWith("_")
      || slug.startsWith(".")
      || sharedIds.has(slug)
      || seenSlugs.has(slug)
    ) {
      continue;
    }
    seenSlugs.add(slug);
    entries.push({
      value: slug,
      slug,
      label: (mount.name || mount.repo || slug).trim() || slug,
      kind: "private",
      writable: mount.write !== false,
    });
  }

  for (const mem of memberships) {
    const id = (mem.workspace_id || "").trim();
    if (!id || seenSlugs.has(id)) continue;
    seenSlugs.add(id);
    const activeMount = activeSet.find((m) => m.role === "shared" && m.slug === id);
    const label = (slots[id]?.name || activeMount?.name || id).trim() || id;
    entries.push({
      value: id,
      slug: id,
      label,
      kind: "shared",
      role: mem.role,
      writable: mem.role === "owner" || mem.role === "contributor",
    });
  }

  return entries;
}

export function isTaskDone(state: string): boolean {
  const s = state.trim().toLowerCase();
  return s === "done" || s === "accepted" || s === "completed";
}

function sanitizeLine(raw: string): string {
  return raw
    .replace(/[\r\n\t\u0085\u2028\u2029]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
}

export function parseWorkspaceTaskFile(
  path: string,
  content: string,
  meetingsById?: ReadonlyMap<string, MeetingMock>,
  workspace?: {
    slug?: string;
    label?: string;
    kind?: "personal" | "private" | "shared";
    writable?: boolean;
  },
): WorkspaceTaskItem {
  const parsed = parseMeetingTaskFrontmatter(path, content);
  let meetingId = parsed.meetingId;
  if (!meetingId) {
    const fileMatch = path.match(/^kg\/entities\/task\/meeting-(\d+)-/);
    if (fileMatch) meetingId = fileMatch[1];
  }
  if (!meetingId && parsed.body) {
    const linkMatch = parsed.body.match(/\/meetings\/([1-9]\d*)(?:[/?#)\s]|$)/);
    if (linkMatch) meetingId = linkMatch[1];
  }

  let segmentId = parsed.segmentId;
  if (!segmentId && parsed.body) {
    const segMatch = parsed.body.match(/\/meetings\/[1-9]\d*\?[^)\s]*\bsegment=([^&#)\s]+)/);
    if (segMatch) {
      try {
        segmentId = decodeURIComponent(segMatch[1]);
      } catch {
        segmentId = segMatch[1];
      }
    }
  }

  const liveMeeting = meetingId ? meetingsById?.get(meetingId) : undefined;
  const liveTitle = liveMeeting
    ? (liveMeeting.title_custom || liveMeeting.title || "").trim()
    : "";
  const meetingTitle = parsed.meetingTitle || liveTitle || (meetingId ? `Meeting #${meetingId}` : undefined);

  // Preserve explicit "draft" status if present; otherwise fallback to "open".
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const fmText = fmMatch ? fmMatch[1] : "";
  const hasExplicitStatus = /(?:^|\r?\n)\s*(?:status|state)\s*:/i.test(fmText);
  const state = hasExplicitStatus ? parsed.status : "open";
  const starred = /(?:^|\r?\n)\s*starred\s*:\s*["']?(?:true|yes|1)["']?\s*(?:\r?\n|$)/i.test(fmText);

  const workspaceSlug = workspace?.slug || undefined;
  const workspaceLabel = workspace?.label || (workspaceSlug ?? "My workspace");
  const workspaceKind = workspace?.kind ?? (workspaceSlug ? "shared" : "personal");
  const workspaceWritable = workspace?.writable ?? true;

  return {
    key: makeTaskKey(workspaceSlug, path),
    path,
    workspaceSlug,
    workspaceLabel,
    workspaceKind,
    workspaceWritable,
    title: parsed.title,
    state,
    done: isTaskDone(state),
    starred,
    priority: parsed.priority,
    due: parsed.due,
    assignee: parsed.assignee,
    source: parsed.source || (meetingId ? "meeting" : undefined),
    meetingId,
    meetingTitle,
    sourceActionId: parsed.sourceActionId,
    segmentId,
    startMs: parsed.startMs,
    body: parsed.body,
  };
}

const COMMON_VI_SURNAMES = new Set([
  "nguyễn", "nguyen", "trần", "tran", "lê", "le", "phạm", "pham",
  "hoàng", "hoang", "huỳnh", "huynh", "phan", "vũ", "vu", "võ", "vo",
  "đặng", "dang", "bùi", "bui", "đỗ", "do", "hồ", "ho", "ngô", "ngo",
  "dương", "duong", "lý", "ly",
]);

function hasWholeWordPhrase(haystack: string, phrase: string): boolean {
  if (!haystack || !phrase) return false;
  if (haystack === phrase) return true;
  const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, "u").test(haystack);
}

export function matchesAssignedToMe(
  assignee: string | undefined,
  currentUserName?: string,
  currentUserEmail?: string,
): boolean {
  const rawAssignee = (assignee || "").trim().toLowerCase();
  if (!rawAssignee) return false;
  const fullName = (currentUserName || "").replace(/\s+/g, " ").trim().toLowerCase();
  const fullTokens = fullName ? fullName.split(" ").filter(Boolean) : [];
  const email = (currentUserEmail || "").trim().toLowerCase();
  const emailLocal = email ? (email.split("@")[0]?.trim() || "") : "";
  if (!fullName && !email) return false;

  const singleWordTokens = fullTokens.filter((token, idx) => {
    if (token.length < 2) return false;
    if (fullTokens.length >= 2 && idx === 0 && COMMON_VI_SURNAMES.has(token)) return false;
    return true;
  });

  const parts = rawAssignee
    .split(/[,;&/]+/u)
    .map((p) => p.replace(/^@+/, "").replace(/\s+/g, " ").trim())
    .filter(Boolean);

  return parts.some((part) => {
    if (email && part === email) return true;
    if (emailLocal && emailLocal.length >= 3 && part === emailLocal) return true;
    if (!fullName) return false;
    const partWords = part.split(" ").filter(Boolean);
    if (partWords.length >= 2) {
      // Multi-word assignee: require whole-phrase containment (so "Nguyễn Lan" never matches "Nguyễn Quang Thanh").
      return hasWholeWordPhrase(fullName, part) || hasWholeWordPhrase(part, fullName);
    }
    // Single-word assignee (e.g. "Thanh" or "Jane"): match exact non-surname given-name token.
    return singleWordTokens.includes(part);
  });
}

export function classifyTaskDueBucket(due: string | undefined, now: Date = new Date()): TaskDueBucket {
  const raw = (due || "").trim();
  if (!raw) return "none";
  const lower = raw.toLowerCase();
  if (lower === "today" || lower === "hôm nay" || lower === "hom nay") return "today";
  if (lower === "tomorrow" || lower === "ngày mai" || lower === "ngay mai") return "upcoming";

  const isoMatch = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]) - 1;
    const d = Number(isoMatch[3]);
    const dueDate = new Date(y, m, d);
    if (Number.isFinite(dueDate.getTime())) {
      const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const target = dueDate.getTime();
      if (target < todayStart) return "overdue";
      if (target === todayStart) return "today";
      return "upcoming";
    }
  }
  return "scheduled";
}

export const DUE_BUCKET_LABELS: Record<TaskDueBucket, string> = {
  overdue: "Overdue",
  today: "Today",
  upcoming: "Upcoming",
  scheduled: "Scheduled",
  none: "No due date",
  completed: "Completed",
};

export interface TaskGroupSection {
  key: string;
  label: string;
  meetingId?: string;
  workspaceValue?: string;
  readOnly?: boolean;
  tasks: WorkspaceTaskItem[];
}

export function groupWorkspaceTasks(
  tasks: WorkspaceTaskItem[],
  mode: TaskGroupMode,
  now: Date = new Date(),
): TaskGroupSection[] {
  if (mode === "list") {
    return [{ key: "all", label: "All tasks", tasks }];
  }
  if (mode === "workspace") {
    const byWs = new Map<string, TaskGroupSection>();
    for (const task of tasks) {
      const wsKey = task.workspaceSlug || PERSONAL_WORKSPACE_KEY;
      const existing = byWs.get(wsKey);
      if (existing) {
        existing.tasks.push(task);
      } else {
        byWs.set(wsKey, {
          key: `ws:${wsKey}`,
          label: task.workspaceLabel,
          workspaceValue: task.workspaceSlug ?? "",
          readOnly: !task.workspaceWritable,
          tasks: [task],
        });
      }
    }
    return [...byWs.values()].sort((a, b) => {
      const aPersonal = a.workspaceValue === "" ? 0 : 1;
      const bPersonal = b.workspaceValue === "" ? 0 : 1;
      return aPersonal - bPersonal || a.label.localeCompare(b.label);
    });
  }
  if (mode === "meeting") {
    const byMeeting = new Map<string, TaskGroupSection>();
    const standalone: WorkspaceTaskItem[] = [];
    for (const task of tasks) {
      if (task.meetingId) {
        const key = `meeting:${task.meetingId}`;
        const existing = byMeeting.get(key);
        if (existing) {
          existing.tasks.push(task);
        } else {
          byMeeting.set(key, {
            key,
            label: task.meetingTitle || `Meeting #${task.meetingId}`,
            meetingId: task.meetingId,
            tasks: [task],
          });
        }
      } else {
        standalone.push(task);
      }
    }
    const sections = [...byMeeting.values()].sort((a, b) => {
      const na = Number(a.meetingId || 0);
      const nb = Number(b.meetingId || 0);
      return nb - na || a.label.localeCompare(b.label);
    });
    if (standalone.length > 0) {
      sections.push({ key: "standalone", label: "Standalone tasks", tasks: standalone });
    }
    return sections;
  }

  // mode === "due"
  const order: TaskDueBucket[] = ["overdue", "today", "upcoming", "scheduled", "none", "completed"];
  const buckets = new Map<TaskDueBucket, WorkspaceTaskItem[]>(order.map((k) => [k, []]));
  for (const task of tasks) {
    const bucket = task.done ? "completed" : classifyTaskDueBucket(task.due, now);
    buckets.get(bucket)!.push(task);
  }
  return order
    .map((bucket) => ({
      key: `due:${bucket}`,
      label: DUE_BUCKET_LABELS[bucket],
      tasks: buckets.get(bucket)!,
    }))
    .filter((sec) => sec.tasks.length > 0);
}

function slugifyStandaloneTitle(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 42);
  return ascii || "task";
}

function shortTaskSuffix(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`.slice(-8);
}

export function buildStandaloneTaskMarkdown(opts: {
  title: string;
  assignee?: string;
  due?: string;
  priority?: string;
  state?: string;
  note?: string;
}): { path: string; content: string } {
  const cleanTitle = sanitizeLine(opts.title);
  const slug = `task-${slugifyStandaloneTitle(cleanTitle)}-${shortTaskSuffix()}`;
  const path = `kg/entities/task/${slug}.md`;
  const nowIso = new Date().toISOString();
  const rawState = opts.state ? sanitizeLine(opts.state).toLowerCase() : "open";
  const initialState = ["draft", "open", "in_progress", "done"].includes(rawState) ? rawState : "open";
  const lines = [
    "---",
    `id: ${formatYamlScalar(`task/${slug}`)}`,
    "type: task",
    `title: ${formatYamlScalar(cleanTitle)}`,
    `status: ${initialState}`,
    `state: ${initialState}`,
    "source: manual",
  ];
  const cleanAssignee = opts.assignee ? sanitizeLine(opts.assignee) : "";
  if (cleanAssignee) lines.push(`assignee: ${formatYamlScalar(cleanAssignee)}`);
  const cleanDue = opts.due ? sanitizeLine(opts.due) : "";
  if (cleanDue) lines.push(`due: ${formatYamlScalar(cleanDue)}`);
  const cleanPriority = opts.priority ? sanitizeLine(opts.priority).toLowerCase() : "";
  if (cleanPriority && ["low", "medium", "high", "urgent"].includes(cleanPriority)) {
    lines.push(`priority: ${cleanPriority}`);
  }
  lines.push(`created: ${formatYamlScalar(nowIso)}`);
  lines.push(`updated: ${formatYamlScalar(nowIso)}`);
  lines.push("---");
  const cleanNote = (opts.note || "").trim();
  if (cleanNote) {
    lines.push(cleanNote);
  }
  lines.push("");
  return { path, content: lines.join("\n") };
}

export function applyTaskDocumentEdits(
  originalContent: string,
  patch: {
    title: string;
    state?: string;
    assignee?: string;
    due?: string;
    priority?: string;
    body?: string;
  },
): string {
  const cleanTitle = sanitizeLine(patch.title);
  let next = patchFrontmatterField(originalContent, "title", cleanTitle);
  if (patch.state !== undefined) {
    const cleanState = sanitizeLine(patch.state).toLowerCase() || "open";
    next = patchFrontmatterField(next, "status", cleanState);
    next = patchFrontmatterField(next, "state", cleanState);
  }
  if (patch.assignee !== undefined) {
    next = patchFrontmatterField(next, "assignee", sanitizeLine(patch.assignee));
    // Clear legacy voice-task `assignee_label` so editing/clearing Assignee stays single-source-of-truth
    // while preserving numeric `owner` subject IDs.
    next = patchFrontmatterField(next, "assignee_label", "");
  }
  if (patch.due !== undefined) {
    next = patchFrontmatterField(next, "due", sanitizeLine(patch.due));
  }
  if (patch.priority !== undefined) {
    const p = sanitizeLine(patch.priority).toLowerCase();
    next = patchFrontmatterField(next, "priority", ["low", "medium", "high", "urgent"].includes(p) ? p : "");
  }
  next = patchFrontmatterField(next, "updated", new Date().toISOString());

  if (patch.body !== undefined) {
    const fmMatch = next.match(/^(---\r?\n[\s\S]*?\r?\n---)\r?\n?[\s\S]*$/);
    const trimmedBody = patch.body.trim();
    if (fmMatch) {
      next = trimmedBody ? `${fmMatch[1]}\n${trimmedBody}\n` : `${fmMatch[1]}\n`;
    }
  }
  return next;
}

export interface MarkdownSubtask {
  index: number;
  lineIndex: number;
  label: string;
  done: boolean;
}

const SUBTASK_LINE_RE = /^([ \t]{0,3}[-*+]\s+\[)([ xX])(\]\s+)(.+)$/;
const FENCE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const COMMENTS_HEADING_RE = /^##\s+Comments\s*$/i;
const COMMENT_ENTRY_RE = /^###\s+(.+?)\s+—\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\s*$/;
const H2_HEADING_RE = /^##\s+/;

export interface MarkdownComment {
  id: string;
  author: string;
  createdAt: string;
  text: string;
}

/** Locate the line range [start, end) of a top-level `## Comments` section outside fenced code blocks. */
function findCommentsSectionRange(lines: string[]): { start: number; end: number } | null {
  let inFence: string | null = null;
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const fence = FENCE_LINE_RE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      continue;
    }
    if (inFence) continue;
    if (start === -1) {
      if (COMMENTS_HEADING_RE.test(line.trim())) start = i;
    } else if (H2_HEADING_RE.test(line.trim())) {
      return { start, end: i };
    }
  }
  return start === -1 ? null : { start, end: lines.length };
}

/** Parse structured Markdown comments stored under `## Comments` (`### Author — ISO-8601`). */
export function parseMarkdownComments(body: string): MarkdownComment[] {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  const range = findCommentsSectionRange(lines);
  if (!range) return [];

  const comments: MarkdownComment[] = [];
  let inFence: string | null = null;
  let current: { author: string; createdAt: string; lines: string[] } | null = null;

  const flush = () => {
    if (!current) return;
    const text = current.lines.join("\n").trim();
    if (text) {
      comments.push({
        id: `${current.createdAt}-${comments.length}`,
        author: current.author,
        createdAt: current.createdAt,
        text,
      });
    }
    current = null;
  };

  for (let i = range.start + 1; i < range.end; i += 1) {
    const line = lines[i];
    const fence = FENCE_LINE_RE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      if (current) current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const entry = COMMENT_ENTRY_RE.exec(line);
      if (entry) {
        flush();
        current = {
          author: entry[1].trim() || "Member",
          createdAt: entry[2],
          lines: [],
        };
        continue;
      }
    }
    if (current) current.lines.push(line);
  }
  flush();
  return comments;
}

/** Return the raw `## Comments` Markdown section (empty string if absent). */
export function extractCommentsSection(body: string): string {
  if (!body) return "";
  const lines = body.split(/\r?\n/);
  const range = findCommentsSectionRange(lines);
  if (!range) return "";
  return lines.slice(range.start, range.end).join("\n").trim();
}

/** Strip the `## Comments` section from a task body so notes and subtasks stay separate. */
export function stripMarkdownCommentsSection(body: string): string {
  if (!body) return "";
  const lines = body.split(/\r?\n/);
  const range = findCommentsSectionRange(lines);
  if (!range) return body.trim();
  const kept = [...lines.slice(0, range.start), ...lines.slice(range.end)];
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** Append a new timestamped comment under `## Comments` in a full task Markdown document. */
export function appendMarkdownCommentInContent(
  docContent: string,
  opts: { author: string; text: string; createdAt?: string },
): string {
  const cleanText = opts.text.replace(/\r\n?/g, "\n").trim().slice(0, 2000);
  if (!cleanText) return docContent;
  const cleanAuthor =
    sanitizeLine(opts.author).replace(/—/g, "-").slice(0, 80) || "Member";
  const createdAt = opts.createdAt || new Date().toISOString();
  const entry = `### ${cleanAuthor} — ${createdAt}\n${cleanText}`;

  const { frontmatter, body } = splitTaskFrontmatter(docContent);
  const lines = body.replace(/\r?\n$/, "").split(/\r?\n/);
  const range = findCommentsSectionRange(lines);
  let nextBody: string;
  if (range) {
    const before = lines.slice(0, range.end);
    while (before.length > range.start + 1 && before[before.length - 1].trim() === "") {
      before.pop();
    }
    const after = lines.slice(range.end);
    nextBody = [...before, "", entry, ...(after.length > 0 ? ["", ...after] : [])]
      .join("\n")
      .replace(/^\n+/, "");
  } else {
    const trimmed = body.trim();
    nextBody = trimmed ? `${trimmed}\n\n## Comments\n\n${entry}` : `## Comments\n\n${entry}`;
  }
  const rebuilt = frontmatter ? `${frontmatter}\n${nextBody}\n` : `${nextBody}\n`;
  return frontmatter ? patchFrontmatterField(rebuilt, "updated", createdAt) : rebuilt;
}

/** Locate each comment entry's line range [start, end) inside `## Comments` (outside fenced code blocks). */
function findCommentEntryRanges(lines: string[], section: { start: number; end: number }): Array<{ start: number; end: number }> {
  const entries: Array<{ start: number; end: number }> = [];
  let inFence: string | null = null;
  let currentStart = -1;
  for (let i = section.start + 1; i < section.end; i += 1) {
    const line = lines[i];
    const fence = FENCE_LINE_RE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      continue;
    }
    if (!inFence && COMMENT_ENTRY_RE.test(line)) {
      if (currentStart !== -1) entries.push({ start: currentStart, end: i });
      currentStart = i;
    }
  }
  if (currentStart !== -1) entries.push({ start: currentStart, end: section.end });
  return entries;
}

/** Update the text of the `commentIndex`-th comment under `## Comments`, preserving author & timestamp. */
export function updateMarkdownCommentInContent(
  docContent: string,
  commentIndex: number,
  rawText: string,
): string {
  const cleanText = rawText.replace(/\r\n?/g, "\n").trim().slice(0, 2000);
  if (!cleanText || commentIndex < 0) return docContent;
  const { frontmatter, body } = splitTaskFrontmatter(docContent);
  const lines = body.replace(/\r?\n$/, "").split(/\r?\n/);
  const section = findCommentsSectionRange(lines);
  if (!section) return docContent;
  const entries = findCommentEntryRanges(lines, section);
  const target = entries[commentIndex];
  if (!target) return docContent;
  const headerLine = lines[target.start];
  const isLast = commentIndex === entries.length - 1;
  const replacement = isLast ? [headerLine, cleanText] : [headerLine, cleanText, ""];
  lines.splice(target.start, target.end - target.start, ...replacement);
  const nextBody = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "");
  const rebuilt = frontmatter ? `${frontmatter}\n${nextBody}\n` : `${nextBody}\n`;
  return frontmatter ? patchFrontmatterField(rebuilt, "updated", new Date().toISOString()) : rebuilt;
}

/** Delete the `commentIndex`-th comment under `## Comments`; drops the heading if none remain. */
export function deleteMarkdownCommentInContent(
  docContent: string,
  commentIndex: number,
): string {
  if (commentIndex < 0) return docContent;
  const { frontmatter, body } = splitTaskFrontmatter(docContent);
  const lines = body.replace(/\r?\n$/, "").split(/\r?\n/);
  const section = findCommentsSectionRange(lines);
  if (!section) return docContent;
  const entries = findCommentEntryRanges(lines, section);
  const target = entries[commentIndex];
  if (!target) return docContent;

  let nextLines: string[];
  if (entries.length === 1) {
    nextLines = [...lines.slice(0, section.start), ...lines.slice(section.end)];
  } else {
    nextLines = [...lines.slice(0, target.start), ...lines.slice(target.end)];
  }
  const nextBody = nextLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const rebuilt = frontmatter
    ? (nextBody ? `${frontmatter}\n${nextBody}\n` : `${frontmatter}\n`)
    : (nextBody ? `${nextBody}\n` : "");
  return frontmatter ? patchFrontmatterField(rebuilt, "updated", new Date().toISOString()) : rebuilt;
}

/** Format an ISO comment timestamp into a concise relative or short calendar label. */
export function formatCommentTime(iso: string, now: Date = new Date()): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.floor((now.getTime() - ts) / 1000);
  if (diffSec < 60) return "Just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay === 1) return "Yesterday";
  if (diffDay < 7) return `${diffDay}d ago`;
  const d = new Date(ts);
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(d.getFullYear() !== now.getFullYear() ? { year: "numeric" } : {}),
  });
}

function splitTaskFrontmatter(content: string): { frontmatter: string; body: string } {
  const match = content.match(/^(---\r?\n[\s\S]*?\r?\n---)(\r?\n)?([\s\S]*)$/);
  if (!match) return { frontmatter: "", body: content };
  return { frontmatter: match[1], body: match[3] ?? "" };
}

/** Parse GFM checkbox lines (`- [ ]` / `- [x]`) from a task body while ignoring fenced code blocks and `## Comments`. */
export function parseMarkdownSubtasks(body: string): MarkdownSubtask[] {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  const commentsRange = findCommentsSectionRange(lines);
  const out: MarkdownSubtask[] = [];
  let inFence: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (commentsRange && i >= commentsRange.start && i < commentsRange.end) continue;
    const line = lines[i];
    const fence = FENCE_LINE_RE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      continue;
    }
    if (inFence) continue;
    const match = SUBTASK_LINE_RE.exec(line);
    if (!match) continue;
    const label = match[4].trim();
    if (!label) continue;
    out.push({
      index: out.length,
      lineIndex: i,
      label,
      done: match[2].toLowerCase() === "x",
    });
  }
  return out;
}

/** Return the non-subtask, non-comment Markdown prose so task notes aren't duplicated beneath subtasks or comments. */
export function stripMarkdownSubtaskLines(body: string): string {
  const withoutComments = stripMarkdownCommentsSection(body);
  if (!withoutComments) return "";
  const subtasks = parseMarkdownSubtasks(withoutComments);
  if (subtasks.length === 0) return withoutComments;
  const removeSet = new Set(subtasks.map((s) => s.lineIndex));
  const lines = withoutComments.split(/\r?\n/).filter((_, idx) => !removeSet.has(idx));
  // Drop an empty "Subtasks" / "Checklist" heading if all its items were extracted
  const cleaned: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^#{1,4}\s+(?:subtasks|checklist)\s*$/i.test(line.trim())) {
      const nextNonEmpty = lines.slice(i + 1).find((l) => l.trim().length > 0);
      if (!nextNonEmpty || /^#{1,4}\s+/.test(nextNonEmpty.trim())) continue;
    }
    cleaned.push(line);
  }
  return cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export interface ExtractedMarkdownSource {
  label: string;
  href: string;
  meetingId?: string;
  segmentId?: string;
}

const SOURCE_LINE_RE = /^Source:\s*\[([^\]]+)\]\(([^)\s]+)\)\.?\s*$/i;
const MEETING_HREF_RE = /^\/meetings\/([1-9]\d*)(?:\?([^#]*))?(?:#.*)?$/;

/** Pull a standalone `Source: [label](href).` line out of task description prose so UI drawers can display it in Properties. */
export function extractMarkdownSourceLine(body: string): {
  source: ExtractedMarkdownSource | null;
  cleanedBody: string;
} {
  if (!body) return { source: null, cleanedBody: "" };
  const lines = body.split(/\r?\n/);
  let inFence: string | null = null;
  let source: ExtractedMarkdownSource | null = null;
  const kept: string[] = [];

  for (const line of lines) {
    const fence = FENCE_LINE_RE.exec(line);
    if (fence) {
      const marker = fence[1][0];
      if (!inFence) inFence = marker;
      else if (inFence === marker) inFence = null;
      kept.push(line);
      continue;
    }
    if (!inFence && !source) {
      const match = SOURCE_LINE_RE.exec(line.trim());
      if (match) {
        const label = match[1].trim();
        const href = match[2].trim();
        let meetingId: string | undefined;
        let segmentId: string | undefined;
        const m = MEETING_HREF_RE.exec(href);
        if (m) {
          meetingId = m[1];
          if (m[2]) {
            const params = new URLSearchParams(m[2]);
            const seg = params.get("segment");
            if (seg) segmentId = seg;
          }
        }
        source = { label, href, meetingId, segmentId };
        continue;
      }
    }
    kept.push(line);
  }

  return {
    source,
    cleanedBody: source ? kept.join("\n").replace(/\n{3,}/g, "\n\n").trim() : body,
  };
}

/** Toggle a single GFM subtask checkbox inside full Markdown task document content. */
export function toggleMarkdownSubtaskInContent(
  docContent: string,
  subtaskIndex: number,
  nextDone: boolean,
): string {
  const { frontmatter, body } = splitTaskFrontmatter(docContent);
  const subtasks = parseMarkdownSubtasks(body);
  const target = subtasks[subtaskIndex];
  if (!target) return docContent;
  const lines = body.split(/\r?\n/);
  const match = SUBTASK_LINE_RE.exec(lines[target.lineIndex] ?? "");
  if (!match) return docContent;
  lines[target.lineIndex] = `${match[1]}${nextDone ? "x" : " "}${match[3]}${match[4]}`;
  const nextBody = lines.join("\n").replace(/\n+$/, "");
  const rebuilt = frontmatter ? `${frontmatter}\n${nextBody}\n` : `${nextBody}\n`;
  return frontmatter ? patchFrontmatterField(rebuilt, "updated", new Date().toISOString()) : rebuilt;
}

/** Set every GFM subtask checkbox in a task document to done or open. */
export function setAllMarkdownSubtasksInContent(docContent: string, nextDone: boolean): string {
  const { frontmatter, body } = splitTaskFrontmatter(docContent);
  const subtasks = parseMarkdownSubtasks(body);
  if (subtasks.length === 0) return docContent;
  const lines = body.split(/\r?\n/);
  for (const item of subtasks) {
    const match = SUBTASK_LINE_RE.exec(lines[item.lineIndex] ?? "");
    if (!match) continue;
    lines[item.lineIndex] = `${match[1]}${nextDone ? "x" : " "}${match[3]}${match[4]}`;
  }
  const nextBody = lines.join("\n").replace(/\n+$/, "");
  const rebuilt = frontmatter ? `${frontmatter}\n${nextBody}\n` : `${nextBody}\n`;
  return frontmatter ? patchFrontmatterField(rebuilt, "updated", new Date().toISOString()) : rebuilt;
}

/** Append a new unchecked GFM subtask to a task document, placing it before `## Comments` if no subtasks exist. */
export function appendMarkdownSubtaskInContent(docContent: string, rawLabel: string): string {
  const label = sanitizeLine(rawLabel);
  if (!label) return docContent;
  const { frontmatter, body } = splitTaskFrontmatter(docContent);
  const subtasks = parseMarkdownSubtasks(body);
  const trimmedBody = body.replace(/\r?\n$/, "");
  let nextBody: string;
  if (subtasks.length > 0) {
    const lines = trimmedBody.split(/\r?\n/);
    const insertAt = subtasks[subtasks.length - 1].lineIndex + 1;
    lines.splice(insertAt, 0, `- [ ] ${label}`);
    nextBody = lines.join("\n");
  } else {
    const lines = trimmedBody.split(/\r?\n/);
    const commentsRange = findCommentsSectionRange(lines);
    if (commentsRange) {
      const before = lines.slice(0, commentsRange.start).join("\n").trimEnd();
      const after = lines.slice(commentsRange.start).join("\n");
      nextBody = before ? `${before}\n\n- [ ] ${label}\n\n${after}` : `- [ ] ${label}\n\n${after}`;
    } else if (trimmedBody.trim()) {
      nextBody = `${trimmedBody.trimEnd()}\n\n- [ ] ${label}`;
    } else {
      nextBody = `- [ ] ${label}`;
    }
  }
  const rebuilt = frontmatter ? `${frontmatter}\n${nextBody}\n` : `${nextBody}\n`;
  return frontmatter ? patchFrontmatterField(rebuilt, "updated", new Date().toISOString()) : rebuilt;
}

/** Split an assignee string (e.g. "@Lan, Quang Thanh") into clean, deduplicated display names. */
export function extractTaskAssignees(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,;&/]+/u)) {
    const clean = part.replace(/^@+/, "").replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}
