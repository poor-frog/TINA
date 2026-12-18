/** chatMeta — Pure, mock-safe types & sanitizers for Chain of Thought tool steps,
 *  cited web sources (strict HTTP(S) allowlist), tool-arg compaction, and LLM context/token usage. */

export type ToolStepStatus = "running" | "done" | "error";

export interface UiTaskListItem {
  id: string;
  path: string;
  workspace: string;
  title: string;
  status: string;
  done: boolean;
  priority?: string;
  assignee?: string;
  due?: string;
  overdue?: boolean;
  meeting_id?: number;
}

export interface UiTaskListPayload {
  kind: "task_list";
  version: 1;
  workspace: string;
  total: number;
  truncated: boolean;
  items: UiTaskListItem[];
}

export interface UiTranscriptSegment {
  segment_id?: string;
  speaker?: string;
  start_ms: number;
  end_ms: number;
  text: string;
}

export interface UiTranscriptWindowPayload {
  kind: "transcript_window";
  version: 1;
  meeting_id: number;
  title: string;
  total: number;
  truncated: boolean;
  segments: UiTranscriptSegment[];
}

export interface UiTranscriptHit {
  meeting_id: number;
  meeting_title: string;
  segment_id?: string;
  speaker?: string;
  start_ms: number;
  text: string;
}

export interface UiTranscriptHitsPayload {
  kind: "transcript_hits";
  version: 1;
  query: string;
  total: number;
  truncated: boolean;
  hits: UiTranscriptHit[];
}

export interface UiMeetingActionCandidate {
  id: string;
  title: string;
  state: "new" | "exists" | "dismissed";
  owner?: string;
  due?: string;
  segment_id?: string;
  start_ms?: number;
}

export interface UiMeetingActionItemsPayload {
  kind: "meeting_action_items";
  version: 1;
  meeting_id: number;
  title: string;
  workspace_id?: string;
  shared: boolean;
  truncated: boolean;
  items: UiMeetingActionCandidate[];
}

export interface UiMeetingSyncCreated {
  id?: string;
  path: string;
  title?: string;
}

export interface UiMeetingSyncResultPayload {
  kind: "meeting_sync_result";
  version: 1;
  meeting_id: number;
  title: string;
  workspace: string;
  dry_run: boolean;
  created_count: number;
  skipped: number;
  truncated: boolean;
  created: UiMeetingSyncCreated[];
  candidates?: UiMeetingActionCandidate[];
}

export type UiNavigationView = "home" | "tasks" | "knowledge" | "ask" | "meetings";

export interface UiNavigationPayload {
  kind: "ui_navigation";
  version: 1;
  target: "meeting" | "entity" | "view";
  label: string;
  reason?: string;
  meeting_id?: number;
  segment_id?: string;
  seek_ms?: number;
  path?: string;
  slug?: string;
  view?: UiNavigationView;
}

export type ToolUiPayload =
  | UiTaskListPayload
  | UiTranscriptWindowPayload
  | UiTranscriptHitsPayload
  | UiMeetingActionItemsPayload
  | UiMeetingSyncResultPayload
  | UiNavigationPayload;

export type ToolStepRecord = {
  callId?: string;
  tool: string;
  args?: Record<string, unknown>;
  status: ToolStepStatus;
  summary?: string;
  data?: ToolUiPayload;
};

export type ToolCallEvent = {
  callId?: string;
  tool: string;
  args?: Record<string, unknown>;
};

export type ToolResultEvent = {
  callId?: string;
  ok: boolean;
  summary?: string;
  data?: ToolUiPayload;
};

export type ChatSource = {
  url: string;
  title?: string;
  host?: string;
  snippet?: string;
};

export type ChatUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  thinking_tokens?: number;
  context_tokens?: number;
};

export type ChatTurnMeta = {
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  sources?: ChatSource[];
};

const SENSITIVE_ARG_KEY_RE =
  /(?:^|[_\-\s])(password|passwd|pwd|secret|token|api[_\-]?key|access[_\-]?key|private[_\-]?key|authorization|auth[_\-]?header|bearer|cookie|credential|session[_\-]?key)(?:$|[_\-\s])/i;

export function compactToolArgs(
  raw: unknown,
  opts: { maxKeys?: number; maxStr?: number; maxList?: number; maxDepth?: number; maxTotalChars?: number } = {},
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const maxKeys = opts.maxKeys ?? 16;
  const maxStr = opts.maxStr ?? 360;
  const maxList = opts.maxList ?? 8;
  const maxDepth = opts.maxDepth ?? 3;
  const maxTotalChars = opts.maxTotalChars ?? 2400;

  const clip = (s: string, limit: number): string => (s.length <= limit ? s : `${s.slice(0, limit)}…`);

  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") return clip(node, maxStr);
    if (typeof node === "number" || typeof node === "boolean" || node === null) return node;
    if (depth <= 0) {
      try {
        return clip(JSON.stringify(node), maxStr);
      } catch {
        return clip(String(node), maxStr);
      }
    }
    if (Array.isArray(node)) {
      const items = node.slice(0, maxList).map((it) => walk(it, depth - 1));
      if (node.length > maxList) items.push(`…(+${node.length - maxList} more)`);
      return items;
    }
    if (typeof node === "object") {
      const obj = node as Record<string, unknown>;
      const entries = Object.entries(obj);
      const nested: Record<string, unknown> = {};
      for (let i = 0; i < entries.length; i += 1) {
        if (i >= maxKeys) {
          nested["…"] = `+${entries.length - maxKeys} more keys`;
          break;
        }
        const [k, v] = entries[i];
        const ks = clip(k, 80);
        nested[ks] = SENSITIVE_ARG_KEY_RE.test(ks) ? "[redacted]" : walk(v, depth - 1);
      }
      return nested;
    }
    return clip(String(node), maxStr);
  };

  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  let used = 2;
  for (let i = 0; i < entries.length; i += 1) {
    if (i >= maxKeys) {
      out["…"] = `+${entries.length - maxKeys} more`;
      break;
    }
    const [k, v] = entries[i];
    const ks = clip(k, 80);
    const val = SENSITIVE_ARG_KEY_RE.test(ks) ? "[redacted]" : walk(v, maxDepth - 1);
    let entryLen = ks.length + 8;
    try {
      entryLen = JSON.stringify({ [ks]: val }).length;
    } catch {
      entryLen = ks.length + 64;
    }
    if (used + entryLen > maxTotalChars) {
      if (typeof val === "string") {
        const room = Math.max(32, maxTotalChars - used - ks.length - 16);
        out[ks] = `${val.slice(0, room)}…`;
      } else {
        out["…"] = "truncated";
      }
      break;
    }
    out[ks] = val;
    used += entryLen;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeChatSources(raw: unknown): ChatSource[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatSource[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!rawUrl || seen.has(rawUrl)) continue;
    let host = "";
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (parsed.username || parsed.password) continue;
      host = parsed.hostname.replace(/^www\./i, "");
    } catch {
      continue;
    }
    if (!host) continue;
    seen.add(rawUrl);
    const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim().slice(0, 240) : undefined;
    const snippet = typeof rec.snippet === "string" && rec.snippet.trim() ? rec.snippet.trim().slice(0, 360) : undefined;
    out.push({ url: rawUrl, host, ...(title ? { title } : {}), ...(snippet ? { snippet } : {}) });
    if (out.length >= 32) break;
  }
  return out;
}

export function sanitizeChatUsage(raw: unknown): ChatUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: ChatUsage = {};
  for (const key of [
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "cache_write_tokens",
    "thinking_tokens",
    "context_tokens",
  ] as const) {
    const val = rec[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      out[key] = Math.round(val);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function usesSeparateCacheAccounting(model?: string, provider?: string): boolean {
  const p = (provider || "").toLowerCase();
  const m = (model || "").toLowerCase();
  return p.includes("anthropic") || p.includes("bedrock") || p.includes("claude") || m.includes("claude");
}

/** Total billed tokens for a single turn without double-counting cached_tokens on OpenAI/Gemini. */
export function computeTurnTotalTokens(usage: ChatUsage | undefined, model?: string, provider?: string): number {
  if (!usage) return 0;
  const inTok = usage.input_tokens ?? 0;
  const outTok = usage.output_tokens ?? 0;
  const cachedTok = usage.cached_tokens ?? 0;
  const cacheWriteTok = usage.cache_write_tokens ?? 0;
  const thinkingTok = usage.thinking_tokens ?? 0;
  const separateCache = usesSeparateCacheAccounting(model, provider);
  const isGemini = (provider || "").toLowerCase().includes("gemini") || (model || "").toLowerCase().includes("gemini");
  return (
    inTok +
    outTok +
    (separateCache ? cachedTok + cacheWriteTok : 0) +
    (isGemini ? thinkingTok : 0)
  );
}

const SAFE_TASK_PATH_RE = /^kg\/entities\/task\/(?!\.)(?!(?:index|log)\.md$)[^/\\]+\.md$/;
const SAFE_TASK_RESERVED_RE = /^kg\/entities\/task\/(?:index|log)\.md$/i;
const MCP_WS_PREFIX_RE = /^mcp__tina[_-]workspace__/;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0085\u2028\u2029]+/g;

export const TINA_TOOL_RESULT_SENTINEL = "__tina_tool_result" as const;

export const GENUI_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "list_tasks",
  "get_transcript_window",
  "search_transcript",
  "get_meeting_summary",
  "sync_meeting_tasks",
  "open_ui",
]);

export const GENUI_TOOL_EXPECTED_KIND: Readonly<Record<string, ToolUiPayload["kind"]>> = {
  list_tasks: "task_list",
  get_transcript_window: "transcript_window",
  search_transcript: "transcript_hits",
  get_meeting_summary: "meeting_action_items",
  sync_meeting_tasks: "meeting_sync_result",
  open_ui: "ui_navigation",
};

export function isAllowedToolUiPayload(
  toolName: string | undefined | null,
  data: ToolUiPayload | undefined,
): data is ToolUiPayload {
  if (!data) return false;
  const norm = normalizeUiToolName(toolName);
  return GENUI_ALLOWED_TOOLS.has(norm) && GENUI_TOOL_EXPECTED_KIND[norm] === data.kind;
}

const UI_NAV_VIEWS: ReadonlySet<string> = new Set(["home", "tasks", "knowledge", "ask", "meetings"]);
const UI_NAV_VIEW_LABELS: Readonly<Record<UiNavigationView, string>> = {
  home: "Home",
  tasks: "Tasks",
  knowledge: "Knowledge Hub",
  ask: "Ask Tina",
  meetings: "Meetings",
};
const UI_NAV_RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "personal", "sys", "system", "global", "seed", "seed-prev",
  "meetings", "tasks", "shared", "new", "tree", "file", "search",
  "document", "git", "git-token", "git-remote-status", "init",
  "active", "attached", "purpose", "upload", "activate", "deactivate",
  "rename", "swap", "publish", "push", "pull", "members", "invites",
  "meeting-knowledge",
]);
const UI_NAV_ALLOWED_ROOT_FILES: ReadonlySet<string> = new Set(["README.md", "onboarding.md", "CLAUDE.md"]);
const UI_NAV_ALLOWED_ROOT_DIRS: ReadonlySet<string> = new Set([
  "kg", "wiki", "notes", "sources", "concepts", "docs", "mail",
]);
const UI_NAV_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$/;
const UI_NAV_MAX_SEEK_MS = 86_400_000;

function isSafeNavEntityPath(raw: string): boolean {
  if (
    !raw ||
    raw.length > 240 ||
    raw.startsWith("/") ||
    raw.endsWith("/") ||
    raw.includes("\\") ||
    CTRL_RE.test(raw) ||
    /[\r\n\t]/.test(raw)
  ) {
    return false;
  }
  const parts = raw.split("/");
  if (parts.length > 10) return false;
  if (parts.some((p) => !p || p !== p.trim() || p === "." || p === ".." || p.startsWith("."))) return false;
  const firstLower = parts[0].toLowerCase();
  if (firstLower === "_system" || firstLower === "_attached") return false;
  const lastLower = parts[parts.length - 1].toLowerCase();
  if (!lastLower.endsWith(".md") || lastLower === ".md") return false;
  return UI_NAV_ALLOWED_ROOT_FILES.has(raw) || (parts.length >= 2 && UI_NAV_ALLOWED_ROOT_DIRS.has(parts[0]));
}

/** Strip ONLY the built-in `mcp__tina[-_]workspace__` prefix so external MCP servers cannot spoof GenUI tools. */
export function normalizeUiToolName(raw: string | undefined | null): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "";
  return s.replace(MCP_WS_PREFIX_RE, "").trim();
}

function isSafeTaskPath(path: string): boolean {
  return SAFE_TASK_PATH_RE.test(path) && !SAFE_TASK_RESERVED_RE.test(path);
}

function cleanUiStr(raw: unknown, maxLen: number): string {
  if (typeof raw !== "string") return "";
  return raw.replace(CTRL_RE, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function cleanPosInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
  return undefined;
}

export function cleanNonNegInt(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return raw;
  return undefined;
}

function sanitizeCandidates(raw: unknown, limit = 12): UiMeetingActionCandidate[] {
  if (!Array.isArray(raw)) return [];
  const out: UiMeetingActionCandidate[] = [];
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const id = cleanUiStr(r.id, 160);
    const title = cleanUiStr(r.title, 200);
    const st = r.state === "exists" || r.state === "dismissed" ? r.state : "new";
    if (!id || !title) continue;
    const owner = cleanUiStr(r.owner, 80);
    const due = cleanUiStr(r.due, 40);
    const seg = cleanUiStr(r.segment_id, 120);
    const startMs = cleanNonNegInt(r.start_ms);
    out.push({
      id,
      title,
      state: st,
      ...(owner ? { owner } : {}),
      ...(due ? { due } : {}),
      ...(seg ? { segment_id: seg } : {}),
      ...(startMs !== undefined ? { start_ms: startMs } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

/** Validate and strip unknown fields from a tool-result GenUI payload before rendering. */
export function sanitizeToolUiPayload(raw: unknown): ToolUiPayload | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.version !== 1) return undefined;

  if (r.kind === "task_list") {
    if (!Array.isArray(r.items)) return undefined;
    const items: UiTaskListItem[] = [];
    for (const row of r.items) {
      if (!row || typeof row !== "object") continue;
      const it = row as Record<string, unknown>;
      const path = cleanUiStr(it.path, 240);
      if (!isSafeTaskPath(path)) continue;
      const title = cleanUiStr(it.title, 200);
      if (!title) continue;
      const id = cleanUiStr(it.id, 160) || path;
      const workspace = cleanUiStr(it.workspace, 120) || "personal";
      const status = cleanUiStr(it.status, 32).toLowerCase() || "open";
      const done = it.done === true || status === "done" || status === "completed" || status === "accepted";
      const priority = cleanUiStr(it.priority, 24).toLowerCase();
      const assignee = cleanUiStr(it.assignee, 80);
      const due = cleanUiStr(it.due, 40);
      const mid = cleanPosInt(it.meeting_id);
      items.push({
        id,
        path,
        workspace,
        title,
        status: done ? "done" : status,
        done,
        ...(priority ? { priority } : {}),
        ...(assignee ? { assignee } : {}),
        ...(due ? { due } : {}),
        ...(it.overdue === true && !done ? { overdue: true } : {}),
        ...(mid !== undefined ? { meeting_id: mid } : {}),
      });
      if (items.length >= 25) break;
    }
    return {
      kind: "task_list",
      version: 1,
      workspace: cleanUiStr(r.workspace, 120) || "*",
      total: cleanNonNegInt(r.total) ?? items.length,
      truncated: Boolean(r.truncated),
      items,
    };
  }

  if (r.kind === "transcript_window") {
    const mid = cleanPosInt(r.meeting_id);
    if (!mid || !Array.isArray(r.segments)) return undefined;
    const segments: UiTranscriptSegment[] = [];
    for (const row of r.segments) {
      if (!row || typeof row !== "object") continue;
      const s = row as Record<string, unknown>;
      const text = cleanUiStr(s.text, 360);
      if (!text) continue;
      const startMs = cleanNonNegInt(s.start_ms) ?? 0;
      const rawEnd = cleanNonNegInt(s.end_ms);
      const endMs = rawEnd !== undefined && rawEnd >= startMs ? rawEnd : startMs;
      const seg = cleanUiStr(s.segment_id, 120);
      const speaker = cleanUiStr(s.speaker, 100);
      segments.push({
        start_ms: startMs,
        end_ms: endMs,
        text,
        ...(seg ? { segment_id: seg } : {}),
        ...(speaker ? { speaker } : {}),
      });
      if (segments.length >= 20) break;
    }
    if (segments.length === 0) return undefined;
    return {
      kind: "transcript_window",
      version: 1,
      meeting_id: mid,
      title: cleanUiStr(r.title, 200) || `Meeting #${mid}`,
      total: cleanNonNegInt(r.total) ?? segments.length,
      truncated: Boolean(r.truncated),
      segments,
    };
  }

  if (r.kind === "transcript_hits") {
    if (!Array.isArray(r.hits)) return undefined;
    const hits: UiTranscriptHit[] = [];
    for (const row of r.hits) {
      if (!row || typeof row !== "object") continue;
      const h = row as Record<string, unknown>;
      const mid = cleanPosInt(h.meeting_id);
      const text = cleanUiStr(h.text, 360);
      if (!mid || !text) continue;
      const seg = cleanUiStr(h.segment_id, 120);
      const speaker = cleanUiStr(h.speaker, 100);
      hits.push({
        meeting_id: mid,
        meeting_title: cleanUiStr(h.meeting_title, 200) || `Meeting #${mid}`,
        start_ms: cleanNonNegInt(h.start_ms) ?? 0,
        text,
        ...(seg ? { segment_id: seg } : {}),
        ...(speaker ? { speaker } : {}),
      });
      if (hits.length >= 15) break;
    }
    if (hits.length === 0) return undefined;
    return {
      kind: "transcript_hits",
      version: 1,
      query: cleanUiStr(r.query, 200),
      total: cleanNonNegInt(r.total) ?? hits.length,
      truncated: Boolean(r.truncated),
      hits,
    };
  }

  if (r.kind === "meeting_action_items") {
    const mid = cleanPosInt(r.meeting_id);
    if (!mid) return undefined;
    const items = sanitizeCandidates(r.items, 12);
    if (items.length === 0) return undefined;
    const wsId = cleanUiStr(r.workspace_id, 120);
    return {
      kind: "meeting_action_items",
      version: 1,
      meeting_id: mid,
      title: cleanUiStr(r.title, 200) || `Meeting #${mid}`,
      ...(wsId ? { workspace_id: wsId } : {}),
      shared: Boolean(r.shared),
      truncated: Boolean(r.truncated),
      items,
    };
  }

  if (r.kind === "meeting_sync_result") {
    const mid = cleanPosInt(r.meeting_id);
    if (!mid) return undefined;
    const createdCount = cleanNonNegInt(r.created_count);
    if (createdCount === undefined) return undefined;
    const created: UiMeetingSyncCreated[] = [];
    if (Array.isArray(r.created)) {
      for (const row of r.created) {
        if (!row || typeof row !== "object") continue;
        const c = row as Record<string, unknown>;
        const path = cleanUiStr(c.path, 240);
        if (!isSafeTaskPath(path)) continue;
        const title = cleanUiStr(c.title, 200);
        const id = cleanUiStr(c.id, 160);
        created.push({ path, ...(title ? { title } : {}), ...(id ? { id } : {}) });
        if (created.length >= 12) break;
      }
    }
    const candidates = Array.isArray(r.candidates) ? sanitizeCandidates(r.candidates, 12) : undefined;
    return {
      kind: "meeting_sync_result",
      version: 1,
      meeting_id: mid,
      title: cleanUiStr(r.title, 200) || `Meeting #${mid}`,
      workspace: cleanUiStr(r.workspace, 120) || "personal",
      dry_run: Boolean(r.dry_run),
      created_count: createdCount,
      skipped: cleanNonNegInt(r.skipped) ?? 0,
      truncated: Boolean(r.truncated),
      created,
      ...(candidates !== undefined ? { candidates } : {}),
    };
  }

  if (r.kind === "ui_navigation") {
    const target = cleanUiStr(r.target, 16).toLowerCase();
    if (target !== "meeting" && target !== "entity" && target !== "view") return undefined;
    const label = cleanUiStr(r.label, 80);
    const reason = cleanUiStr(r.reason, 160);
    if (target === "meeting") {
      const mid = cleanPosInt(r.meeting_id);
      if (!mid) return undefined;
      const seg = cleanUiStr(r.segment_id, 120);
      const rawSeek = cleanNonNegInt(r.seek_ms);
      const seekMs = rawSeek !== undefined && rawSeek <= UI_NAV_MAX_SEEK_MS ? rawSeek : undefined;
      return {
        kind: "ui_navigation",
        version: 1,
        target: "meeting",
        meeting_id: mid,
        ...(seg ? { segment_id: seg } : {}),
        ...(seekMs !== undefined ? { seek_ms: seekMs } : {}),
        label: label || `Open Meeting #${mid}`,
        ...(reason ? { reason } : {}),
      };
    }
    if (target === "entity") {
      if (typeof r.path !== "string") return undefined;
      const path = r.path;
      if (!isSafeNavEntityPath(path)) return undefined;
      const rawSlug = cleanUiStr(r.slug, 120);
      let slug: string | undefined;
      if (rawSlug && rawSlug.toLowerCase() !== "personal") {
        if (!UI_NAV_SLUG_RE.test(rawSlug) || UI_NAV_RESERVED_SLUGS.has(rawSlug.toLowerCase()) || /^\d+$/.test(rawSlug)) {
          return undefined;
        }
        slug = rawSlug;
      }
      const stem = path.split("/").pop()?.slice(0, -3).replace(/-/g, " ").trim() || path;
      return {
        kind: "ui_navigation",
        version: 1,
        target: "entity",
        path,
        ...(slug ? { slug } : {}),
        label: label || `Open ${stem.slice(0, 60)}`,
        ...(reason ? { reason } : {}),
      };
    }
    const view = cleanUiStr(r.view, 24).toLowerCase();
    if (!UI_NAV_VIEWS.has(view)) return undefined;
    const navView = view as UiNavigationView;
    return {
      kind: "ui_navigation",
      version: 1,
      target: "view",
      view: navView,
      label: label || `Open ${UI_NAV_VIEW_LABELS[navView]}`,
      ...(reason ? { reason } : {}),
    };
  }

  return undefined;
}

/** Decode an AG-UI TOOL_CALL_RESULT content string. Only unpacks JSON envelopes tagged with
 *  `__tina_tool_result: 1` so raw `{...}` summaries from untrusted tools cannot spoof GenUI cards. */
export function parseToolResultEnvelope(raw: unknown): { summary?: string; ok?: boolean; data?: ToolUiPayload } {
  if (typeof raw !== "string") return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        parsed[TINA_TOOL_RESULT_SENTINEL] === 1
      ) {
        const data = sanitizeToolUiPayload(parsed.data);
        const summary = typeof parsed.summary === "string" && parsed.summary.trim() ? parsed.summary.slice(0, 600) : undefined;
        const ok = typeof parsed.ok === "boolean" ? parsed.ok : undefined;
        return { ...(summary ? { summary } : {}), ...(ok !== undefined ? { ok } : {}), ...(data ? { data } : {}) };
      }
    } catch {
      /* fall through to plain text */
    }
  }
  return { summary: trimmed.slice(0, 600) };
}
