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

export type UiNavigationView = "home" | "tasks" | "knowledge" | "ask" | "meetings" | "routines";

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

export type UiScheduleBucket = "live" | "today" | "upcoming" | "ended_today";

export interface UiMeetingListItem {
  meeting_id: number;
  title: string;
  status: string;
  platform: string;
  shared: boolean;
  has_summary: boolean;
  action_item_count: number;
  decision_count: number;
  scheduled_at?: string;
  start_time?: string;
  bucket?: UiScheduleBucket;
  local_date?: string;
  local_time?: string;
  auto_join?: boolean;
  workspace_id?: string;
  summary_preview?: string;
}

export interface UiMeetingListPayload {
  kind: "meeting_list";
  version: 1;
  total: number;
  truncated: boolean;
  days_ahead?: number;
  timezone?: string;
  live_count?: number;
  today_count?: number;
  upcoming_count?: number;
  ended_today_count?: number;
  items: UiMeetingListItem[];
}

export interface UiTaskMutationPayload {
  kind: "task_mutation";
  version: 1;
  action: "created" | "updated";
  workspace: string;
  path: string;
  id: string;
  title: string;
  status: string;
  done: boolean;
  priority?: string;
  assignee?: string;
  due?: string;
  changed_fields?: string[];
}

export interface UiEntityListItem {
  workspace: string;
  path: string;
  type: string;
  id: string;
  title: string;
  tags?: string[];
}

export interface UiEntityListPayload {
  kind: "entity_list";
  version: 1;
  workspace: string;
  entity_type?: string;
  total: number;
  truncated: boolean;
  counts_by_type: Record<string, number>;
  items: UiEntityListItem[];
}

export interface UiBacklinkItem {
  workspace: string;
  path: string;
  title: string;
  links: string[];
  snippet?: string;
}

export interface UiBacklinkListPayload {
  kind: "backlink_list";
  version: 1;
  target: string;
  workspace: string;
  total: number;
  truncated: boolean;
  items: UiBacklinkItem[];
}

export type UiVizKpiTrend = "up" | "down" | "flat";
export type UiVizKpiTone = "positive" | "negative" | "neutral" | "warn";

export interface UiVizKpiItem {
  label: string;
  value: string;
  delta?: string;
  trend?: UiVizKpiTrend;
  tone?: UiVizKpiTone;
  note?: string;
  sparkline?: number[];
}

export interface UiVizKpiPayload {
  kind: "viz_kpi";
  version: 1;
  title: string;
  subtitle?: string;
  items: UiVizKpiItem[];
}

export type UiVizTableAlign = "left" | "right" | "center";
export type UiVizTableColKind = "text" | "number" | "badge";
export type UiVizCellTone = "default" | "accent" | "info" | "warn" | "danger" | "muted";

export interface UiVizTableColumn {
  key: string;
  label: string;
  align?: UiVizTableAlign;
  kind?: UiVizTableColKind;
}

export interface UiVizTableCell {
  text: string;
  tone?: UiVizCellTone;
}

export interface UiVizTablePayload {
  kind: "viz_table";
  version: 1;
  title: string;
  subtitle?: string;
  columns: UiVizTableColumn[];
  rows: UiVizTableCell[][];
  highlight_row?: number;
  footnote?: string;
  truncated?: boolean;
}

export type UiVizChartType = "bar" | "horizontal_bar" | "stacked_bar" | "line" | "donut" | "progress_ring";
export type UiVizChartTone = "mint" | "sky" | "indigo" | "amber" | "rose" | "violet";
export type UiVizUnitPosition = "prefix" | "suffix";

export interface UiVizChartSeries {
  name: string;
  values: number[];
  tone?: UiVizChartTone;
}

export interface UiVizChartPayload {
  kind: "viz_chart";
  version: 1;
  title: string;
  subtitle?: string;
  chart_type: UiVizChartType;
  categories: string[];
  series: UiVizChartSeries[];
  unit?: string;
  unit_position?: UiVizUnitPosition;
}

export type UiHitlQuestionMode = "single" | "multi";

export interface UiHitlQuestionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface UiHitlQuestionPayload {
  kind: "hitl_question";
  version: 1;
  question: string;
  context?: string;
  mode: UiHitlQuestionMode;
  options: UiHitlQuestionOption[];
  allow_custom: boolean;
  submit_label?: string;
}

export interface UiRoutineListItem {
  id: string;
  name: string;
  routine_name?: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  editable?: boolean;
  prompt?: string;
  status?: string;
  workspace?: string;
  next_run?: number;
}

export interface UiRoutineListPayload {
  kind: "routine_list";
  version: 1;
  total: number;
  truncated: boolean;
  items: UiRoutineListItem[];
}

export interface UiRoutineMutationPayload {
  kind: "routine_mutation";
  version: 1;
  action: "created" | "updated" | "deleted";
  id: string;
  name: string;
  enabled: boolean;
  cron?: string;
  timezone?: string;
  prompt?: string;
  changed_fields?: string[];
}

export type ToolUiPayload =
  | UiTaskListPayload
  | UiTaskMutationPayload
  | UiMeetingListPayload
  | UiRoutineListPayload
  | UiRoutineMutationPayload
  | UiTranscriptWindowPayload
  | UiTranscriptHitsPayload
  | UiMeetingActionItemsPayload
  | UiMeetingSyncResultPayload
  | UiEntityListPayload
  | UiBacklinkListPayload
  | UiNavigationPayload
  | UiVizKpiPayload
  | UiVizTablePayload
  | UiVizChartPayload
  | UiHitlQuestionPayload;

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

const SAFE_TASK_PATH_RE = /^kg\/entities\/task\/(?!\.)(?!(?:index|log)\.md$)[^\x00-\x1f\x7f/\\]+\.md$/;
const SAFE_TASK_RESERVED_RE = /^kg\/entities\/task\/(?:index|log)\.md$/i;
const DONE_TASK_STATUSES: ReadonlySet<string> = new Set(["done", "completed", "accepted"]);
const MCP_WS_PREFIX_RE = /^mcp__tina[_-]workspace__/;
const CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u0085\u2028\u2029]+/g;

export const TINA_TOOL_RESULT_SENTINEL = "__tina_tool_result" as const;

export const GENUI_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "list_tasks",
  "create_task",
  "update_task",
  "list_meetings",
  "list_upcoming_schedule",
  "list_routines",
  "create_routine",
  "update_routine",
  "delete_routine",
  "get_transcript_window",
  "search_transcript",
  "get_meeting_summary",
  "sync_meeting_tasks",
  "list_entities",
  "get_backlinks",
  "open_ui",
  "render_kpi",
  "render_table",
  "render_chart",
  "ask_user",
]);

export const GENUI_VIZ_TOOLS: ReadonlySet<string> = new Set([
  "render_kpi",
  "render_table",
  "render_chart",
]);

export const GENUI_HITL_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
]);

export const GENUI_TOOL_EXPECTED_KIND: Readonly<Record<string, ToolUiPayload["kind"]>> = {
  list_tasks: "task_list",
  create_task: "task_mutation",
  update_task: "task_mutation",
  list_meetings: "meeting_list",
  list_upcoming_schedule: "meeting_list",
  list_routines: "routine_list",
  create_routine: "routine_mutation",
  update_routine: "routine_mutation",
  delete_routine: "routine_mutation",
  get_transcript_window: "transcript_window",
  search_transcript: "transcript_hits",
  get_meeting_summary: "meeting_action_items",
  sync_meeting_tasks: "meeting_sync_result",
  list_entities: "entity_list",
  get_backlinks: "backlink_list",
  open_ui: "ui_navigation",
  render_kpi: "viz_kpi",
  render_table: "viz_table",
  render_chart: "viz_chart",
  ask_user: "hitl_question",
};

export function isAllowedToolUiPayload(
  toolName: string | undefined | null,
  data: ToolUiPayload | undefined,
): data is ToolUiPayload {
  if (!data) return false;
  const norm = normalizeUiToolName(toolName);
  return GENUI_ALLOWED_TOOLS.has(norm) && GENUI_TOOL_EXPECTED_KIND[norm] === data.kind;
}

const UI_NAV_VIEWS: ReadonlySet<string> = new Set(["home", "tasks", "knowledge", "ask", "meetings", "routines"]);
const UI_NAV_VIEW_LABELS: Readonly<Record<UiNavigationView, string>> = {
  home: "Home",
  tasks: "Tasks",
  knowledge: "Knowledge Hub",
  ask: "Ask Tina",
  meetings: "Meetings",
  routines: "Routines",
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

export function isValidNavSlug(raw: string): boolean {
  if (!raw) return false;
  return UI_NAV_SLUG_RE.test(raw) && !UI_NAV_RESERVED_SLUGS.has(raw.toLowerCase()) && !/^\d+$/.test(raw);
}

export function isSafeNavEntityPath(raw: string): boolean {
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
  return SAFE_TASK_PATH_RE.test(path) && !SAFE_TASK_RESERVED_RE.test(path) && isSafeNavEntityPath(path);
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

  if (r.kind === "meeting_list") {
    if (!Array.isArray(r.items)) return undefined;
    const items: UiMeetingListItem[] = [];
    for (const entry of r.items.slice(0, 12)) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const mid = cleanPosInt(e.meeting_id);
      if (!mid) continue;
      const title = cleanUiStr(e.title, 140) || `Meeting #${mid}`;
      const status = cleanUiStr(e.status, 32).toLowerCase() || "unknown";
      const platform = cleanUiStr(e.platform, 32).toLowerCase() || "unknown";
      const sched = cleanUiStr(e.scheduled_at, 40);
      const start = cleanUiStr(e.start_time, 40);
      const rawWs = cleanUiStr(e.workspace_id, 120);
      const wsId = rawWs && rawWs.toLowerCase() !== "personal" && isValidNavSlug(rawWs) ? rawWs : undefined;
      const preview = cleanUiStr(e.summary_preview, 180);
      const rawBucket = cleanUiStr(e.bucket, 24).toLowerCase();
      const bucket: UiScheduleBucket | undefined =
        rawBucket === "live" || rawBucket === "today" || rawBucket === "upcoming" || rawBucket === "ended_today"
          ? rawBucket
          : undefined;
      const localDate = cleanUiStr(e.local_date, 16);
      const localTime = cleanUiStr(e.local_time, 12);
      const autoJoin = typeof e.auto_join === "boolean" ? e.auto_join : undefined;
      items.push({
        meeting_id: mid,
        title,
        status,
        platform,
        shared: Boolean(e.shared),
        has_summary: Boolean(e.has_summary),
        action_item_count: cleanNonNegInt(e.action_item_count) ?? 0,
        decision_count: cleanNonNegInt(e.decision_count) ?? 0,
        ...(sched ? { scheduled_at: sched } : {}),
        ...(start ? { start_time: start } : {}),
        ...(bucket ? { bucket } : {}),
        ...(localDate ? { local_date: localDate } : {}),
        ...(localTime ? { local_time: localTime } : {}),
        ...(autoJoin !== undefined ? { auto_join: autoJoin } : {}),
        ...(wsId ? { workspace_id: wsId } : {}),
        ...(preview ? { summary_preview: preview } : {}),
      });
    }
    const rawDays = cleanPosInt(r.days_ahead);
    const daysAhead = rawDays !== undefined && rawDays <= 30 ? rawDays : undefined;
    const tzLabel = daysAhead !== undefined ? cleanUiStr(r.timezone, 64) : "";
    const liveCount = daysAhead !== undefined ? cleanNonNegInt(r.live_count) : undefined;
    const todayCount = daysAhead !== undefined ? cleanNonNegInt(r.today_count) : undefined;
    const upcomingCount = daysAhead !== undefined ? cleanNonNegInt(r.upcoming_count) : undefined;
    const endedTodayCount = daysAhead !== undefined ? cleanNonNegInt(r.ended_today_count) : undefined;
    return {
      kind: "meeting_list",
      version: 1,
      total: Math.max(cleanNonNegInt(r.total) ?? items.length, items.length),
      truncated: Boolean(r.truncated),
      ...(daysAhead !== undefined ? { days_ahead: daysAhead } : {}),
      ...(tzLabel ? { timezone: tzLabel } : {}),
      ...(liveCount !== undefined ? { live_count: liveCount } : {}),
      ...(todayCount !== undefined ? { today_count: todayCount } : {}),
      ...(upcomingCount !== undefined ? { upcoming_count: upcomingCount } : {}),
      ...(endedTodayCount !== undefined ? { ended_today_count: endedTodayCount } : {}),
      items,
    };
  }

  if (r.kind === "task_mutation") {
    const action = cleanUiStr(r.action, 16).toLowerCase();
    if (action !== "created" && action !== "updated") return undefined;
    if (typeof r.path !== "string") return undefined;
    const path = r.path;
    if (!isSafeTaskPath(path)) return undefined;
    const rawWs = cleanUiStr(r.workspace, 120) || "personal";
    const workspace = rawWs.toLowerCase() === "personal" ? "personal" : isValidNavSlug(rawWs) ? rawWs : "";
    if (!workspace) return undefined;
    const title = cleanUiStr(r.title, 160);
    if (!title) return undefined;
    const status = cleanUiStr(r.status, 32).toLowerCase() || "open";
    const done = typeof r.done === "boolean" ? r.done : DONE_TASK_STATUSES.has(status);
    const id = cleanUiStr(r.id, 120) || path;
    const priority = cleanUiStr(r.priority, 24).toLowerCase();
    const assignee = cleanUiStr(r.assignee, 80);
    const due = cleanUiStr(r.due, 40);
    const allowedFields = new Set(["title", "status", "assignee", "due", "priority", "notes"]);
    const changed = Array.isArray(r.changed_fields)
      ? Array.from(
          new Set(
            r.changed_fields
              .slice(0, 8)
              .map((x) => cleanUiStr(x, 24).toLowerCase())
              .filter((x) => allowedFields.has(x)),
          ),
        )
      : [];
    return {
      kind: "task_mutation",
      version: 1,
      action,
      workspace,
      path,
      id,
      title,
      status: done ? "done" : status,
      done,
      ...(priority ? { priority } : {}),
      ...(assignee ? { assignee } : {}),
      ...(due ? { due } : {}),
      ...(changed.length > 0 ? { changed_fields: changed } : {}),
    };
  }

  if (r.kind === "entity_list") {
    if (!Array.isArray(r.items)) return undefined;
    const rawWs = cleanUiStr(r.workspace, 120) || "*";
    const workspace =
      rawWs === "*" || rawWs.toLowerCase() === "personal"
        ? rawWs.toLowerCase()
        : isValidNavSlug(rawWs)
          ? rawWs
          : "";
    if (!workspace) return undefined;
    const items: UiEntityListItem[] = [];
    for (const entry of r.items.slice(0, 20)) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.path !== "string" || !isSafeNavEntityPath(e.path)) continue;
      const rawItemWs = cleanUiStr(e.workspace, 120) || (workspace === "*" ? "personal" : workspace);
      const itemWs =
        rawItemWs.toLowerCase() === "personal" ? "personal" : isValidNavSlug(rawItemWs) ? rawItemWs : "";
      if (!itemWs) continue;
      const title = cleanUiStr(e.title, 120);
      if (!title) continue;
      const type = cleanUiStr(e.type, 32).toLowerCase() || "entity";
      const id = cleanUiStr(e.id, 120) || e.path;
      const tags = Array.isArray(e.tags)
        ? e.tags.slice(0, 6).map((t) => cleanUiStr(t, 40)).filter(Boolean)
        : [];
      items.push({
        workspace: itemWs,
        path: e.path,
        type,
        id,
        title,
        ...(tags.length > 0 ? { tags } : {}),
      });
    }
    const countsByType: Record<string, number> = {};
    if (r.counts_by_type && typeof r.counts_by_type === "object" && !Array.isArray(r.counts_by_type)) {
      for (const [k, v] of Object.entries(r.counts_by_type as Record<string, unknown>).slice(0, 12)) {
        const ck = cleanUiStr(k, 32).toLowerCase();
        const cv = cleanNonNegInt(v);
        if (ck && cv !== undefined) countsByType[ck] = cv;
      }
    }
    const entityType = cleanUiStr(r.entity_type, 32).toLowerCase();
    return {
      kind: "entity_list",
      version: 1,
      workspace,
      ...(entityType ? { entity_type: entityType } : {}),
      total: Math.max(cleanNonNegInt(r.total) ?? items.length, items.length),
      truncated: Boolean(r.truncated),
      counts_by_type: countsByType,
      items,
    };
  }

  if (r.kind === "backlink_list") {
    if (!Array.isArray(r.items)) return undefined;
    const target = cleanUiStr(r.target, 160);
    if (!target) return undefined;
    const rawWs = cleanUiStr(r.workspace, 120) || "*";
    const workspace =
      rawWs === "*" || rawWs.toLowerCase() === "personal"
        ? rawWs.toLowerCase()
        : isValidNavSlug(rawWs)
          ? rawWs
          : "";
    if (!workspace) return undefined;
    const items: UiBacklinkItem[] = [];
    for (const entry of r.items.slice(0, 15)) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.path !== "string" || !isSafeNavEntityPath(e.path)) continue;
      const rawItemWs = cleanUiStr(e.workspace, 120) || (workspace === "*" ? "personal" : workspace);
      const itemWs =
        rawItemWs.toLowerCase() === "personal" ? "personal" : isValidNavSlug(rawItemWs) ? rawItemWs : "";
      if (!itemWs) continue;
      const title = cleanUiStr(e.title, 120) || e.path;
      const links = Array.isArray(e.links)
        ? e.links.slice(0, 5).map((lk) => cleanUiStr(lk, 100)).filter(Boolean)
        : [];
      const snippet = cleanUiStr(e.snippet, 220);
      items.push({
        workspace: itemWs,
        path: e.path,
        title,
        links,
        ...(snippet ? { snippet } : {}),
      });
    }
    return {
      kind: "backlink_list",
      version: 1,
      target,
      workspace,
      total: Math.max(cleanNonNegInt(r.total) ?? items.length, items.length),
      truncated: Boolean(r.truncated),
      items,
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

  const VIZ_MAX_ABS = 1e12;
  const cleanVizNum = (val: unknown): number | undefined => {
    if (typeof val !== "number" || !Number.isFinite(val) || Math.abs(val) > VIZ_MAX_ABS) return undefined;
    if (val === 0) return 0;
    if (Number.isInteger(val)) return val;
    const rounded = Number(val.toFixed(6));
    return rounded === 0 ? 0 : rounded;
  };

  if (r.kind === "viz_kpi") {
    const title = cleanUiStr(r.title, 120);
    if (!title || !Array.isArray(r.items) || r.items.length < 1 || r.items.length > 6) return undefined;
    const validTrends = new Set<UiVizKpiTrend>(["up", "down", "flat"]);
    const validTones = new Set<UiVizKpiTone>(["positive", "negative", "neutral", "warn"]);
    const items: UiVizKpiItem[] = [];
    for (const row of r.items) {
      if (!row || typeof row !== "object" || Array.isArray(row)) return undefined;
      const it = row as Record<string, unknown>;
      const label = cleanUiStr(it.label, 48);
      const value = cleanUiStr(it.value, 32);
      if (!label || !value) return undefined;
      const delta = cleanUiStr(it.delta, 24);
      const tr = cleanUiStr(it.trend, 12).toLowerCase() as UiVizKpiTrend;
      const tn = cleanUiStr(it.tone, 16).toLowerCase() as UiVizKpiTone;
      const note = cleanUiStr(it.note, 80);
      let sparkline: number[] | undefined;
      if (it.sparkline !== undefined) {
        if (!Array.isArray(it.sparkline) || it.sparkline.length < 2 || it.sparkline.length > 12) return undefined;
        sparkline = [];
        for (const n of it.sparkline) {
          const cn = cleanVizNum(n);
          if (cn === undefined) return undefined;
          sparkline.push(cn);
        }
      }
      items.push({
        label,
        value,
        ...(delta ? { delta } : {}),
        ...(validTrends.has(tr) ? { trend: tr } : {}),
        ...(validTones.has(tn) ? { tone: tn } : {}),
        ...(note ? { note } : {}),
        ...(sparkline ? { sparkline } : {}),
      });
    }
    const subtitle = cleanUiStr(r.subtitle, 160);
    return {
      kind: "viz_kpi",
      version: 1,
      title,
      ...(subtitle ? { subtitle } : {}),
      items,
    };
  }

  if (r.kind === "viz_table") {
    const title = cleanUiStr(r.title, 120);
    if (!title || !Array.isArray(r.columns) || r.columns.length < 2 || r.columns.length > 6) return undefined;
    if (!Array.isArray(r.rows) || r.rows.length < 1 || r.rows.length > 20) return undefined;
    const validAligns = new Set<UiVizTableAlign>(["left", "right", "center"]);
    const validKinds = new Set<UiVizTableColKind>(["text", "number", "badge"]);
    const validTones = new Set<UiVizCellTone>(["default", "accent", "info", "warn", "danger", "muted"]);
    const keyRe = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
    const columns: UiVizTableColumn[] = [];
    const seenKeys = new Set<string>();
    for (let idx = 0; idx < r.columns.length; idx += 1) {
      const c = r.columns[idx];
      if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
      const col = c as Record<string, unknown>;
      const label = cleanUiStr(col.label, 40);
      if (!label) return undefined;
      const rawKey = typeof col.key === "string" && keyRe.test(col.key.trim()) ? col.key.trim() : `col_${idx}`;
      let key = rawKey;
      if (seenKeys.has(key)) {
        key = `col_${idx}`;
        let suffix = 1;
        while (seenKeys.has(key)) {
          suffix += 1;
          key = `col_${idx}_${suffix}`;
        }
      }
      seenKeys.add(key);
      const align = cleanUiStr(col.align, 12).toLowerCase() as UiVizTableAlign;
      const kind = cleanUiStr(col.kind, 12).toLowerCase() as UiVizTableColKind;
      columns.push({
        key,
        label,
        ...(validAligns.has(align) ? { align } : {}),
        ...(validKinds.has(kind) ? { kind } : {}),
      });
    }
    const rows: UiVizTableCell[][] = [];
    for (const rawRow of r.rows) {
      if (!Array.isArray(rawRow) || rawRow.length !== columns.length) return undefined;
      const cells: UiVizTableCell[] = [];
      for (const cell of rawRow) {
        if (!cell || typeof cell !== "object" || Array.isArray(cell)) return undefined;
        const ce = cell as Record<string, unknown>;
        const text = cleanUiStr(ce.text, 160);
        const tn = cleanUiStr(ce.tone, 16).toLowerCase() as UiVizCellTone;
        cells.push({
          text,
          ...(validTones.has(tn) && tn !== "default" ? { tone: tn } : {}),
        });
      }
      rows.push(cells);
    }
    const subtitle = cleanUiStr(r.subtitle, 160);
    const footnote = cleanUiStr(r.footnote, 180);
    const hr = cleanNonNegInt(r.highlight_row);
    return {
      kind: "viz_table",
      version: 1,
      title,
      ...(subtitle ? { subtitle } : {}),
      columns,
      rows,
      ...(hr !== undefined && hr < rows.length ? { highlight_row: hr } : {}),
      ...(footnote ? { footnote } : {}),
      ...(r.truncated === true ? { truncated: true } : {}),
    };
  }

  if (r.kind === "viz_chart") {
    const title = cleanUiStr(r.title, 120);
    const chartType = cleanUiStr(r.chart_type, 24).toLowerCase() as UiVizChartType;
    const validChartTypes = new Set<UiVizChartType>([
      "bar",
      "horizontal_bar",
      "stacked_bar",
      "line",
      "donut",
      "progress_ring",
    ]);
    const validChartTones = new Set<UiVizChartTone>(["mint", "sky", "indigo", "amber", "rose", "violet"]);
    const minCats = chartType === "progress_ring" ? 1 : 2;
    const maxCats = chartType === "progress_ring" ? 5 : 12;
    if (
      !title ||
      !validChartTypes.has(chartType) ||
      !Array.isArray(r.categories) ||
      r.categories.length < minCats ||
      r.categories.length > maxCats ||
      !Array.isArray(r.series) ||
      r.series.length < 1 ||
      r.series.length > 3
    ) {
      return undefined;
    }
    if ((chartType === "donut" || chartType === "progress_ring") && r.series.length !== 1) return undefined;
    const categories: string[] = [];
    for (const c of r.categories) {
      const label = cleanUiStr(c, 32);
      if (!label) return undefined;
      categories.push(label);
    }
    const series: UiVizChartSeries[] = [];
    for (const s of r.series) {
      if (!s || typeof s !== "object" || Array.isArray(s)) return undefined;
      const se = s as Record<string, unknown>;
      const name = cleanUiStr(se.name, 32);
      if (!name || !Array.isArray(se.values) || se.values.length !== categories.length) return undefined;
      const values: number[] = [];
      for (const v of se.values) {
        const cv = cleanVizNum(v);
        if (cv === undefined) return undefined;
        values.push(cv);
      }
      if (chartType === "donut") {
        let sum = 0;
        for (const v of values) {
          if (v < 0) return undefined;
          sum += v;
        }
        if (sum <= 0) return undefined;
      } else if (chartType === "stacked_bar" || chartType === "progress_ring") {
        if (values.some((v) => v < 0)) return undefined;
      }
      const tone = cleanUiStr(se.tone, 16).toLowerCase() as UiVizChartTone;
      series.push({
        name,
        values,
        ...(validChartTones.has(tone) ? { tone } : {}),
      });
    }
    const subtitle = cleanUiStr(r.subtitle, 160);
    const unit = cleanUiStr(r.unit, 16);
    const upos = cleanUiStr(r.unit_position, 12).toLowerCase() as UiVizUnitPosition;
    return {
      kind: "viz_chart",
      version: 1,
      title,
      ...(subtitle ? { subtitle } : {}),
      chart_type: chartType,
      categories,
      series,
      ...(unit ? { unit } : {}),
      ...(upos === "prefix" || upos === "suffix" ? { unit_position: upos } : {}),
    };
  }

  if (r.kind === "routine_list") {
    if (!Array.isArray(r.items)) return undefined;
    const items: UiRoutineListItem[] = [];
    for (const entry of r.items.slice(0, 20)) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      const id = cleanUiStr(e.id, 80);
      const name = cleanUiStr(e.name, 140);
      if (!id || !name) continue;
      const cron = cleanUiStr(e.cron, 80);
      const timezone = cleanUiStr(e.timezone, 64) || "UTC";
      const enabled = typeof e.enabled === "boolean" ? e.enabled : true;
      const editable = typeof e.editable === "boolean" ? e.editable : true;
      const routineName = cleanUiStr(e.routine_name, 120);
      const prompt = cleanUiStr(e.prompt, 240);
      const status = cleanUiStr(e.status, 32).toLowerCase();
      const workspace = cleanUiStr(e.workspace, 80);
      const nextRun = cleanNonNegInt(e.next_run);
      items.push({
        id,
        name,
        ...(routineName ? { routine_name: routineName } : {}),
        cron,
        timezone,
        enabled,
        editable,
        ...(prompt ? { prompt } : {}),
        ...(status ? { status } : {}),
        ...(workspace ? { workspace } : {}),
        ...(nextRun !== undefined ? { next_run: nextRun } : {}),
      });
    }
    return {
      kind: "routine_list",
      version: 1,
      total: Math.max(cleanNonNegInt(r.total) ?? items.length, items.length),
      truncated: Boolean(r.truncated),
      items,
    };
  }

  if (r.kind === "routine_mutation") {
    const action = cleanUiStr(r.action, 16).toLowerCase();
    if (action !== "created" && action !== "updated" && action !== "deleted") return undefined;
    const id = cleanUiStr(r.id, 80);
    if (!id) return undefined;
    const name = cleanUiStr(r.name, 140) || id;
    const enabled = typeof r.enabled === "boolean" ? r.enabled : action !== "deleted";
    const cron = cleanUiStr(r.cron, 80);
    const timezone = cleanUiStr(r.timezone, 64);
    const prompt = cleanUiStr(r.prompt, 240);
    const allowedFields = new Set(["name", "cron", "timezone", "prompt", "enabled"]);
    const changed = Array.isArray(r.changed_fields)
      ? Array.from(
          new Set(
            r.changed_fields
              .slice(0, 6)
              .map((x) => cleanUiStr(x, 24).toLowerCase())
              .filter((x) => allowedFields.has(x)),
          ),
        )
      : [];
    return {
      kind: "routine_mutation",
      version: 1,
      action,
      id,
      name,
      enabled,
      ...(cron ? { cron } : {}),
      ...(timezone ? { timezone } : {}),
      ...(prompt ? { prompt } : {}),
      ...(changed.length > 0 ? { changed_fields: changed } : {}),
    };
  }

  if (r.kind === "hitl_question") {
    const question = cleanUiStr(r.question, 240);
    if (!question || !Array.isArray(r.options) || r.options.length < 2 || r.options.length > 5) return undefined;
    const rawMode = cleanUiStr(r.mode, 12).toLowerCase() || "single";
    if (rawMode !== "single" && rawMode !== "multi") return undefined;
    const keyRe = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
    const options: UiHitlQuestionOption[] = [];
    const seenIds = new Set<string>();
    const seenLabels = new Set<string>();
    let hasRecommended = false;
    for (let idx = 0; idx < r.options.length; idx += 1) {
      const rawOpt = r.options[idx];
      if (!rawOpt || typeof rawOpt !== "object" || Array.isArray(rawOpt)) return undefined;
      const opt = rawOpt as Record<string, unknown>;
      const label = cleanUiStr(opt.label, 64);
      if (!label) return undefined;
      const normLabel = label.toLowerCase();
      if (seenLabels.has(normLabel)) continue;
      seenLabels.add(normLabel);
      const rawId = typeof opt.id === "string" && keyRe.test(opt.id.trim()) ? opt.id.trim() : `opt_${idx}`;
      let id = rawId;
      if (seenIds.has(id)) {
        id = `opt_${idx}`;
        let suffix = 1;
        while (seenIds.has(id)) {
          suffix += 1;
          id = `opt_${idx}_${suffix}`;
        }
      }
      seenIds.add(id);
      const description = cleanUiStr(opt.description, 120);
      const recommended = opt.recommended === true && !hasRecommended;
      if (recommended) hasRecommended = true;
      options.push({
        id,
        label,
        ...(description ? { description } : {}),
        ...(recommended ? { recommended: true } : {}),
      });
    }
    if (options.length < 2) return undefined;
    let allowCustom = true;
    if (r.allow_custom !== undefined && r.allow_custom !== null) {
      if (typeof r.allow_custom === "boolean") {
        allowCustom = r.allow_custom;
      } else if (typeof r.allow_custom === "string") {
        const normAc = r.allow_custom.trim().toLowerCase();
        if (normAc === "true") allowCustom = true;
        else if (normAc === "false") allowCustom = false;
        else return undefined;
      } else {
        return undefined;
      }
    }
    const context = cleanUiStr(r.context, 240);
    const submitLabel = cleanUiStr(r.submit_label, 32);
    return {
      kind: "hitl_question",
      version: 1,
      question,
      ...(context ? { context } : {}),
      mode: rawMode,
      options,
      allow_custom: allowCustom,
      ...(submitLabel ? { submit_label: submitLabel } : {}),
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

export const TINA_UI_STATE_CONTEXT_DESC = "tina.ui_state.v1" as const;

export type TinaUiStateView =
  | "home"
  | "meetings"
  | "meeting"
  | "tasks"
  | "knowledge"
  | "ask"
  | "routines"
  | "settings";

export type TinaUiTaskStatusFilter = "all" | "open" | "doing" | "blocked" | "done" | "overdue";

export interface TinaUiTasksFilter {
  status?: TinaUiTaskStatusFilter;
  workspace?: string;
  search?: string;
}

export interface TinaUiStateSnapshot {
  view: TinaUiStateView;
  active_meeting_id?: number;
  active_workspace_slug?: string;
  active_doc_path?: string;
  tasks_filter?: TinaUiTasksFilter;
}

const UI_STATE_VIEWS: ReadonlySet<string> = new Set([
  "home",
  "meetings",
  "meeting",
  "tasks",
  "knowledge",
  "ask",
  "routines",
  "settings",
]);
const UI_STATE_TASK_STATUSES: ReadonlySet<string> = new Set([
  "all",
  "open",
  "doing",
  "blocked",
  "done",
  "overdue",
]);
const UI_STATE_CTRL_RE = /[\x00-\x1f\x7f\u0085\u2028\u2029\[\]"`·\r\n\t]+/g;

/** Strict allowlist sanitizer for read-only CopilotKit `tina.ui_state.v1` context snapshots.
 *  Lives in `chatMeta.ts` (server + client safe; NO `"use client"` directive) so Next.js
 *  route handlers like `/api/copilotkit` can invoke it directly without RSC client-ref errors. */
export function sanitizeUiStateSnapshot(raw: unknown): TinaUiStateSnapshot | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const view = typeof r.view === "string" ? r.view.trim().toLowerCase() : "";
  if (!UI_STATE_VIEWS.has(view)) return undefined;

  const out: TinaUiStateSnapshot = { view: view as TinaUiStateView };

  const mid = cleanPosInt(r.active_meeting_id);
  if (mid !== undefined) out.active_meeting_id = mid;

  if (typeof r.active_workspace_slug === "string") {
    const ws = r.active_workspace_slug.trim();
    if (ws.toLowerCase() === "personal") out.active_workspace_slug = "personal";
    else if (ws && isValidNavSlug(ws)) out.active_workspace_slug = ws;
  }

  if (typeof r.active_doc_path === "string" && isSafeNavEntityPath(r.active_doc_path)) {
    out.active_doc_path = r.active_doc_path;
  }

  if (r.tasks_filter && typeof r.tasks_filter === "object" && !Array.isArray(r.tasks_filter)) {
    const tf = r.tasks_filter as Record<string, unknown>;
    const cleanTf: TinaUiTasksFilter = {};
    if (typeof tf.status === "string") {
      const st = tf.status.trim().toLowerCase();
      if (UI_STATE_TASK_STATUSES.has(st)) cleanTf.status = st as TinaUiTaskStatusFilter;
    }
    if (typeof tf.workspace === "string") {
      const tw = tf.workspace.trim();
      const lower = tw.toLowerCase();
      if (lower === "all" || lower === "personal") cleanTf.workspace = lower;
      else if (tw && isValidNavSlug(tw)) cleanTf.workspace = tw;
    }
    if (typeof tf.search === "string") {
      const q = tf.search.replace(UI_STATE_CTRL_RE, " ").replace(/\s+/g, " ").trim().slice(0, 80);
      if (q) cleanTf.search = q;
    }
    if (Object.keys(cleanTf).length > 0) out.tasks_filter = cleanTf;
  }

  return out;
}
