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
export type TaskDueBucket = "overdue" | "today" | "upcoming" | "scheduled" | "none" | "completed";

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
  const hasExplicitStatus = /^---\r?\n[\s\S]*?(?:^|\r?\n)\s*(?:status|state)\s*:/i.test(content);
  const state = hasExplicitStatus ? parsed.status : "open";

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
  note?: string;
}): { path: string; content: string } {
  const cleanTitle = sanitizeLine(opts.title);
  const slug = `task-${slugifyStandaloneTitle(cleanTitle)}-${shortTaskSuffix()}`;
  const path = `kg/entities/task/${slug}.md`;
  const nowIso = new Date().toISOString();
  const lines = [
    "---",
    `id: ${formatYamlScalar(`task/${slug}`)}`,
    "type: task",
    `title: ${formatYamlScalar(cleanTitle)}`,
    "status: open",
    "state: open",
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

function splitTaskFrontmatter(content: string): { frontmatter: string; body: string } {
  const match = content.match(/^(---\r?\n[\s\S]*?\r?\n---)(\r?\n)?([\s\S]*)$/);
  if (!match) return { frontmatter: "", body: content };
  return { frontmatter: match[1], body: match[3] ?? "" };
}

/** Parse GFM checkbox lines (`- [ ]` / `- [x]`) from a task body while ignoring fenced code blocks. */
export function parseMarkdownSubtasks(body: string): MarkdownSubtask[] {
  if (!body) return [];
  const lines = body.split(/\r?\n/);
  const out: MarkdownSubtask[] = [];
  let inFence: string | null = null;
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

/** Return the non-subtask Markdown prose so task notes aren't duplicated beneath the subtask tree. */
export function stripMarkdownSubtaskLines(body: string): string {
  if (!body) return "";
  const subtasks = parseMarkdownSubtasks(body);
  if (subtasks.length === 0) return body.trim();
  const removeSet = new Set(subtasks.map((s) => s.lineIndex));
  const lines = body.split(/\r?\n/).filter((_, idx) => !removeSet.has(idx));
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

/** Append a new unchecked GFM subtask to a task document, placing it after existing subtasks if present. */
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
  } else if (trimmedBody.trim()) {
    nextBody = `${trimmedBody.trimEnd()}\n\n- [ ] ${label}`;
  } else {
    nextBody = `- [ ] ${label}`;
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
