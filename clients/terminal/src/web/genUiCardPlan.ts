/** genUiCardPlan — Pure semantic ordering, progressive-reveal timing, scope-aware dedupe,
 *  OpenUI Canvas overlap filtering, and priority-aware capping for TINA's chat GenUI cards.
 *
 *  Zero React or DOM dependencies so every rule is exhaustively unit-testable in isolation. */
import {
  GENUI_ALLOWED_TOOLS,
  isAllowedToolUiPayload,
  normalizeUiToolName,
  sanitizeToolUiPayload,
  type ToolStepRecord,
  type ToolUiPayload,
} from "../surfaces/chatMeta";
import { screenOpenUiCode } from "./openui/openuiGuard";

export const MAX_VISIBLE_GENUI_CARDS = 4;
export const MAX_RUNNING_SKELETONS = 2;

export type GenUiSemanticTier = 1 | 2 | 3 | 4;

export interface RenderableGenUiEntry {
  key: string;
  normTool: string;
  step: ToolStepRecord;
  data: ToolUiPayload;
  orderIndex: number;
  tier: GenUiSemanticTier;
  subRank: number;
}

export interface RunningGenUiSkeleton {
  key: string;
  normTool: string;
}

export interface GenUiCardPlanOptions {
  /** Active streaming state (`true` while streaming, `false` when settled, `undefined` for standalone renders). */
  streaming?: boolean;
  /** True once the assistant message has non-whitespace visible prose / cited content. */
  hasAnswerText?: boolean;
  /** Raw assistant markdown text (used to detect top-level fenced ```openui Canvas blocks). */
  answerText?: string;
  /** True when `AgentActivitySteps` is already visible above the reply, suppressing redundant lookup skeletons. */
  hasActivitySteps?: boolean;
  /** True when a `LucianToolApprovalCard` is currently pending/submitting so completed context cards stay visible. */
  hasPendingApproval?: boolean;
  /** Maximum cards displayed before collapsing lower-priority cards behind a `+N more` disclosure. */
  maxVisible?: number;
}

export interface GenUiCardPlan {
  /** Cards rendered immediately in semantic 4-tier reading order. */
  visible: RenderableGenUiEntry[];
  /** Lower-priority cards (cap overflow or pre-mutation intermediate lookups) behind `+N more`. */
  overflow: RenderableGenUiEntry[];
  /** Data/viz cards hidden by default because a real OpenUI Canvas already visualizes the turn. */
  openUiSuppressed: RenderableGenUiEntry[];
  /** Running tool skeletons shown while allowlisted tools are still in flight. */
  running: RunningGenUiSkeleton[];
  /** Count of completed cards cleanly deferred until prose begins or streaming finishes. */
  deferredCount: number;
}

const OPENUI_FENCE_LANGS = new Set(["openui", "openui-lang"]);
const TOP_LEVEL_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;

/** Detect whether `text` contains a real top-level fenced ```openui / ~~~openui block matching
 *  `Markdown.tsx` / `ChatMarkdown.tsx` exactly (ignores blockquotes, lists, outer-fence examples,
 *  and inline backtick spans). When settled (`!streaming`), also verifies the block is non-empty
 *  and passes `screenOpenUiCode` so fallback error blocks never hide real GenUI cards. */
export function textHasOpenUiCanvas(
  text?: string | null,
  opts?: { streaming?: boolean },
): boolean {
  if (!text || !/openui/i.test(text)) return false;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;

  while (i < lines.length) {
    const m = TOP_LEVEL_FENCE_OPEN_RE.exec(lines[i]);
    if (m) {
      const ch = m[1][0];
      const len = m[1].length;
      const info = m[2] ?? "";
      // CommonMark: backtick info strings cannot contain backticks (rejects inline ```openui foo``` spans)
      if (!(ch === "`" && info.includes("`"))) {
        const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        const isOpenUi = OPENUI_FENCE_LANGS.has(lang);
        i += 1;
        const bodyLines: string[] = [];
        while (i < lines.length) {
          const closeRe = ch === "`" ? /^[ \t]{0,3}(`{3,})[ \t]*$/ : /^[ \t]{0,3}(~{3,})[ \t]*$/;
          const cm = closeRe.exec(lines[i]);
          if (cm && cm[1].length >= len) {
            i += 1;
            break;
          }
          if (isOpenUi) bodyLines.push(lines[i]);
          i += 1;
        }
        if (isOpenUi) {
          if (opts?.streaming) return true;
          const body = bodyLines.join("\n").trim();
          if (body.length > 0 && screenOpenUiCode(body).ok) {
            return true;
          }
        }
        continue;
      }
    }
    i += 1;
  }
  return false;
}

/** Semantic reading order:
 *  - Tier 1 (Overview First): KPI -> Chart -> Comparison Table
 *  - Tier 2 (Primary Mutations): Task mutation -> Routine mutation -> Meeting sync result
 *  - Tier 3 (Drill-down Data): Action items -> Tasks -> Meetings -> Routines -> Transcript -> Entities/Backlinks
 *  - Tier 4 (User Decision / Action Last, closest to chat composer): Navigation shortcut -> HITL ask_user */
export function classifyGenUiTier(kind: ToolUiPayload["kind"]): { tier: GenUiSemanticTier; subRank: number } {
  switch (kind) {
    case "viz_kpi":
      return { tier: 1, subRank: 0 };
    case "viz_chart":
      return { tier: 1, subRank: 1 };
    case "viz_table":
      return { tier: 1, subRank: 2 };
    case "task_mutation":
      return { tier: 2, subRank: 0 };
    case "routine_mutation":
      return { tier: 2, subRank: 1 };
    case "meeting_sync_result":
      return { tier: 2, subRank: 2 };
    case "meeting_action_items":
      return { tier: 3, subRank: 0 };
    case "task_list":
      return { tier: 3, subRank: 1 };
    case "meeting_list":
      return { tier: 3, subRank: 2 };
    case "routine_list":
      return { tier: 3, subRank: 3 };
    case "transcript_hits":
      return { tier: 3, subRank: 4 };
    case "transcript_window":
      return { tier: 3, subRank: 5 };
    case "entity_list":
      return { tier: 3, subRank: 6 };
    case "backlink_list":
      return { tier: 3, subRank: 7 };
    case "ui_navigation":
      return { tier: 4, subRank: 0 };
    case "hitl_question":
      return { tier: 4, subRank: 1 };
  }
}

/** Retention priority when capping >maxVisible cards (lower number = stronger keep guarantee).
 *  HITL decisions & nav shortcuts take highest priority, followed by overview viz, mutations, then lookups. */
function retentionPriority(entry: RenderableGenUiEntry): number {
  switch (entry.tier) {
    case 4:
      return entry.data.kind === "hitl_question" ? 0 : 1;
    case 1:
      return 2;
    case 2:
      return 3;
    case 3:
      return 4;
  }
}

function compareSemanticOrder(a: RenderableGenUiEntry, b: RenderableGenUiEntry): number {
  return a.tier - b.tier || a.subRank - b.subRank || a.orderIndex - b.orderIndex;
}

/** Return true when a data/viz payload has zero rows/items and adds only empty-state clutter. */
export function isEmptyGenUiPayload(data: ToolUiPayload): boolean {
  switch (data.kind) {
    case "task_list":
    case "meeting_list":
    case "routine_list":
    case "entity_list":
    case "backlink_list":
    case "meeting_action_items":
    case "viz_kpi":
      return data.items.length === 0;
    case "transcript_hits":
      return data.hits.length === 0;
    case "transcript_window":
      return data.segments.length === 0;
    case "meeting_sync_result": {
      const candidateLen = data.candidates?.length ?? 0;
      if (data.dry_run) return candidateLen === 0;
      const createdLen = data.created?.length ?? 0;
      // Preserve non-dry-run sync receipt when `skipped > 0` (confirms already-synced items!)
      return data.created_count === 0 && createdLen === 0 && candidateLen === 0 && data.skipped === 0;
    }
    case "viz_table":
      return data.rows.length === 0;
    case "viz_chart":
      return data.series.length === 0 || data.categories.length === 0;
    case "task_mutation":
    case "routine_mutation":
    case "ui_navigation":
    case "hitl_question":
      return false;
  }
}

const OPENUI_COVERED_KINDS = new Set<ToolUiPayload["kind"]>([
  "viz_kpi",
  "viz_chart",
  "viz_table",
  "task_list",
  "meeting_list",
  "routine_list",
  "entity_list",
  "backlink_list",
  "transcript_hits",
  "transcript_window",
]);

const IMMEDIATE_REVEAL_KINDS = new Set<ToolUiPayload["kind"]>(["hitl_question", "ui_navigation"]);

const DEDUPE_LOOKUP_KINDS = new Set<ToolUiPayload["kind"]>([
  "task_list",
  "meeting_list",
  "routine_list",
  "entity_list",
  "backlink_list",
  "transcript_hits",
  "transcript_window",
  "meeting_action_items",
]);

/** Only show in-card shimmer skeletons for heavy visual/decision tools when AgentActivitySteps
 *  already displays live tool execution right above the message. */
const ACTIVITY_AWARE_SKELETON_TOOLS = new Set(["render_kpi", "render_table", "render_chart", "ask_user"]);

function argToken(args: Record<string, unknown> | undefined, key: string): string {
  if (!args || !(key in args)) return "";
  const val = args[key];
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val.trim().toLowerCase();
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return "";
}

/** Build a filter-aware scope key so distinct queries (e.g. `status="open"` vs `"done"`,
 *  different `query`/`speaker`/`meeting_id`/`days_ahead`) never collide, while identical retries do. */
function lookupScopeKey(entry: RenderableGenUiEntry): string | null {
  const { data, step } = entry;
  const args = step.args;
  switch (data.kind) {
    case "task_list":
      return [
        "task_list",
        (data.workspace || "*").trim().toLowerCase(),
        argToken(args, "status"),
        argToken(args, "assignee"),
        argToken(args, "priority"),
        argToken(args, "meeting_id"),
        argToken(args, "overdue_only"),
        argToken(args, "due_before"),
        argToken(args, "query"),
      ].join("|");
    case "meeting_list":
      return [
        "meeting_list",
        typeof data.days_ahead === "number" ? `sched:${data.days_ahead}` : "recent",
        argToken(args, "status"),
        argToken(args, "workspace"),
        argToken(args, "query"),
        argToken(args, "from_date"),
        argToken(args, "to_date"),
        argToken(args, "include_today_past"),
      ].join("|");
    case "routine_list":
      return [
        "routine_list",
        argToken(args, "workspace"),
        argToken(args, "enabled"),
      ].join("|");
    case "entity_list":
      return [
        "entity_list",
        (data.workspace || "*").trim().toLowerCase(),
        (data.entity_type || "*").trim().toLowerCase(),
        argToken(args, "query"),
      ].join("|");
    case "backlink_list":
      return [
        "backlink_list",
        (data.workspace || "*").trim().toLowerCase(),
        data.target.trim().toLowerCase(),
      ].join("|");
    case "transcript_hits":
      return [
        "transcript_hits",
        data.query.trim().toLowerCase(),
        argToken(args, "meeting_id"),
        argToken(args, "speaker"),
      ].join("|");
    case "transcript_window":
      return [
        "transcript_window",
        String(data.meeting_id),
        argToken(args, "segment_id") || (data.segments[0]?.segment_id ?? ""),
        argToken(args, "around_ms") ||
          argToken(args, "anchor_ms") ||
          argToken(args, "start_ms") ||
          (data.segments[0] ? String(data.segments[0].start_ms) : ""),
        argToken(args, "start_index"),
        argToken(args, "window"),
      ].join("|");
    case "meeting_action_items":
      return `meeting_action_items|${data.meeting_id}`;
    default:
      return null;
  }
}

export function buildGenUiCardPlan(
  steps?: ToolStepRecord[],
  opts: GenUiCardPlanOptions = {},
): GenUiCardPlan {
  if (!steps || steps.length === 0) {
    return { visible: [], overflow: [], openUiSuppressed: [], running: [], deferredCount: 0 };
  }

  const maxVisible = Math.max(1, opts.maxVisible ?? MAX_VISIBLE_GENUI_CARDS);
  const streaming = opts.streaming === true;
  const explicitlySettled = opts.streaming === false;
  const hasAnswerText = Boolean(
    opts.hasAnswerText ?? (typeof opts.answerText === "string" && opts.answerText.trim().length > 0),
  );
  const hasOpenUiCanvas = textHasOpenUiCanvas(opts.answerText, { streaming });
  const hasActivitySteps = Boolean(opts.hasActivitySteps);
  const hasPendingApproval = Boolean(opts.hasPendingApproval);

  // 1. Sanitize & filter allowlisted completed steps, deduplicating by callId
  const byKey = new Map<string, RenderableGenUiEntry>();
  steps.forEach((step, idx) => {
    if (step.status === "error") return;
    const cleanData = sanitizeToolUiPayload(step.data);
    if (!cleanData || !isAllowedToolUiPayload(step.tool, cleanData)) return;
    const normTool = normalizeUiToolName(step.tool);
    const key = step.callId || `${normTool}-${idx}`;
    const { tier, subRank } = classifyGenUiTier(cleanData.kind);
    byKey.set(key, { key, normTool, step, data: cleanData, orderIndex: idx, tier, subRank });
  });

  let candidates = Array.from(byKey.values());
  const completedKeys = new Set(byKey.keys());

  // 2. Scope-local retry cleanup: drop an earlier empty lookup ONLY if a later non-empty lookup
  //    with the exact same scope exists, then keep the latest entry per identical scope.
  const latestNonEmptyOrderByScope = new Map<string, number>();
  for (const e of candidates) {
    if (!DEDUPE_LOOKUP_KINDS.has(e.data.kind) || isEmptyGenUiPayload(e.data)) continue;
    const scope = lookupScopeKey(e);
    if (!scope) continue;
    const prev = latestNonEmptyOrderByScope.get(scope) ?? -1;
    if (e.orderIndex > prev) latestNonEmptyOrderByScope.set(scope, e.orderIndex);
  }
  candidates = candidates.filter((e) => {
    if (!DEDUPE_LOOKUP_KINDS.has(e.data.kind) || !isEmptyGenUiPayload(e.data)) return true;
    const scope = lookupScopeKey(e);
    if (!scope) return true;
    const laterNonEmpty = latestNonEmptyOrderByScope.get(scope) ?? -1;
    return !(laterNonEmpty > e.orderIndex);
  });

  const latestByScope = new Map<string, RenderableGenUiEntry>();
  for (const e of candidates) {
    const scope = lookupScopeKey(e);
    if (scope) latestByScope.set(scope, e);
  }
  candidates = candidates.filter((e) => {
    const scope = lookupScopeKey(e);
    if (!scope) return true;
    return latestByScope.get(scope)?.key === e.key;
  });

  // 3. Suppress noisy empty-result cards once prose already explains the empty result
  if (hasAnswerText) {
    candidates = candidates.filter((e) => !isEmptyGenUiPayload(e.data));
  }

  // 4. Identify workspace-scoped pre-mutation intermediate lookups (e.g. list_tasks(ws) called BEFORE
  //    create_task(ws)/update_task(ws) to find an ID) and move them to overflow.
  //    Post-mutation lookups (listIdx > mutIdx) and lookups for OTHER workspaces stay visible.
  const maxTaskMutIdxByWs = new Map<string, number>();
  let maxAnyTaskMutIdx = -1;
  let maxRoutineMutIdx = -1;
  const maxCompletedSyncByMeeting = new Map<number, number>();
  for (const e of candidates) {
    if (e.data.kind === "task_mutation") {
      const ws = (e.data.workspace || "personal").trim().toLowerCase();
      maxTaskMutIdxByWs.set(ws, Math.max(maxTaskMutIdxByWs.get(ws) ?? -1, e.orderIndex));
      maxAnyTaskMutIdx = Math.max(maxAnyTaskMutIdx, e.orderIndex);
    } else if (e.data.kind === "routine_mutation") {
      maxRoutineMutIdx = Math.max(maxRoutineMutIdx, e.orderIndex);
    } else if (
      e.data.kind === "meeting_sync_result" &&
      !e.data.dry_run &&
      (e.data.created_count > 0 || e.data.skipped > 0)
    ) {
      const prev = maxCompletedSyncByMeeting.get(e.data.meeting_id) ?? -1;
      maxCompletedSyncByMeeting.set(e.data.meeting_id, Math.max(prev, e.orderIndex));
    }
  }

  const demotedToOverflow: RenderableGenUiEntry[] = [];
  const primaryPool: RenderableGenUiEntry[] = [];
  for (const e of candidates) {
    let isPreTaskLookup = false;
    if (e.data.kind === "task_list") {
      const listWs = (e.data.workspace || "*").trim().toLowerCase();
      const matchingMutIdx = listWs === "*" ? maxAnyTaskMutIdx : (maxTaskMutIdxByWs.get(listWs) ?? -1);
      isPreTaskLookup = matchingMutIdx > e.orderIndex;
    }
    const isPreRoutineLookup = e.data.kind === "routine_list" && maxRoutineMutIdx > e.orderIndex;
    const isPreSyncPreview =
      (e.data.kind === "meeting_action_items" ||
        (e.data.kind === "meeting_sync_result" && e.data.dry_run)) &&
      (maxCompletedSyncByMeeting.get(e.data.meeting_id) ?? -1) > e.orderIndex;
    if (isPreTaskLookup || isPreRoutineLookup || isPreSyncPreview) {
      demotedToOverflow.push(e);
    } else {
      primaryPool.push(e);
    }
  }

  // 5. OpenUI Canvas overlap suppression: hide raw data/viz cards already composed into a real Canvas,
  //    keeping interactive decision/action/mutation cards visible and offering a discrete disclosure toggle.
  const openUiSuppressed: RenderableGenUiEntry[] = [];
  const afterOpenUi: RenderableGenUiEntry[] = [];
  for (const e of primaryPool) {
    if (hasOpenUiCanvas && OPENUI_COVERED_KINDS.has(e.data.kind)) {
      openUiSuppressed.push(e);
    } else {
      afterOpenUi.push(e);
    }
  }
  openUiSuppressed.sort(compareSemanticOrder);

  // 6. Progressive reveal timing: while actively streaming BEFORE prose starts (and not paused on a
  //    pending approval), only show immediate-interaction cards (ask_user, open_ui) so data cards never jump.
  const deferDataCards = streaming && !hasAnswerText && !hasPendingApproval;
  let deferredCount = 0;
  const readyNow: RenderableGenUiEntry[] = [];
  for (const e of afterOpenUi) {
    if (deferDataCards && !IMMEDIATE_REVEAL_KINDS.has(e.data.kind)) {
      deferredCount += 1;
      continue;
    }
    readyNow.push(e);
  }
  const activeDemoted = deferDataCards ? [] : demotedToOverflow;
  if (deferDataCards) {
    deferredCount += demotedToOverflow.length;
  }

  // 7. Priority-aware capping (respecting subRank within each priority tier) + final semantic 4-tier sort
  let visible: RenderableGenUiEntry[];
  const overflow: RenderableGenUiEntry[] = [...activeDemoted];
  if (readyNow.length <= maxVisible) {
    visible = [...readyNow].sort(compareSemanticOrder);
  } else {
    const byRetention = [...readyNow].sort((a, b) => {
      const pa = retentionPriority(a);
      const pb = retentionPriority(b);
      if (pa !== pb) return pa - pb;
      if (a.subRank !== b.subRank) return a.subRank - b.subRank;
      // Within the same priority & subRank bucket, prefer fresher/later tool results
      return b.orderIndex - a.orderIndex;
    });
    visible = byRetention.slice(0, maxVisible).sort(compareSemanticOrder);
    overflow.push(...byRetention.slice(maxVisible));
  }
  overflow.sort(compareSemanticOrder);

  // 8. Running skeletons: never show stale skeletons once explicitly settled (`streaming === false`),
  //    and avoid duplicating AgentActivitySteps for fast lookup tools.
  const runningByKey = new Map<string, RunningGenUiSkeleton>();
  if (!explicitlySettled) {
    steps.forEach((step, idx) => {
      if (step.status !== "running") return;
      const normTool = normalizeUiToolName(step.tool);
      if (!GENUI_ALLOWED_TOOLS.has(normTool)) return;
      if (hasActivitySteps && !ACTIVITY_AWARE_SKELETON_TOOLS.has(normTool)) return;
      const key = step.callId || `run-${normTool}-${idx}`;
      if (completedKeys.has(key)) return;
      runningByKey.set(key, { key, normTool });
    });
  }
  const maxExtraSkeletons = Math.max(0, Math.min(MAX_RUNNING_SKELETONS, maxVisible - visible.length));
  const running =
    maxExtraSkeletons > 0 ? Array.from(runningByKey.values()).slice(-maxExtraSkeletons) : [];

  return {
    visible,
    overflow,
    openUiSuppressed,
    running,
    deferredCount,
  };
}
