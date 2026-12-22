"use client";
/** copilotSuggestions — Context-aware static follow-up suggestions wired to CopilotKit v2's
 *  `useConfigureSuggestions` + `useSuggestions` hooks (zero extra LLM calls, keeps `EmptyAdapter`). */
import { useEffect, useMemo } from "react";
import { CornerDownRight } from "lucide-react";
import { useConfigureSuggestions, useSuggestions } from "@copilotkit/react-core/v2/headless";
import { isAllowedToolUiPayload, type ToolStepRecord, type ToolUiPayload } from "../surfaces/chatMeta";
import { buildGenUiCardPlan, isEmptyGenUiPayload, textHasOpenUiCanvas } from "./genUiCardPlan";
import { hasReadyTinaAgent, useOptionalCopilotKit } from "./TinaCopilotProvider";
import styles from "./ToolResultCards.module.css";

export { textHasOpenUiCanvas };

export interface TinaFollowUpSuggestion {
  title: string;
  message: string;
}

export type FollowUpLang = "en" | "vi";

const FOLLOWUP_STRIP_RE = /[\x00-\x1f\x7f\u0085\u2028\u2029"`'\\]+/g;
const VI_UNIQUE_WORD_RE = /\b[\p{L}]*[ăằắặẳẵầấậẩẫềếệểễồốộổỗơờớợởỡưừứựửữđạảẹẻẽịỉĩọỏụủũỵỷỹ][\p{L}]*\b/giu;
const VI_FUNCTION_WORDS_RE =
  /(?:^|[^\p{L}\p{N}_])(?:tôi|bạn|của|không|được|này|những|các|với|là|và|có|đã|đang|sẽ|hãy|giúp|tìm|tóm\s+tắt|cuộc\s+họp|liệt\s+kê|công\s+việc|tài\s+liệu)(?=$|[^\p{L}\p{N}_])/iu;
const EXPLICIT_ENGLISH_REQ_RE =
  /bằng tiếng anh|trả lời tiếng anh|dịch sang tiếng anh|\bin english\b|reply in english|answer in english/i;

function cleanFollowUpText(raw: string, maxLen = 80): string {
  return raw
    .replace(FOLLOWUP_STRIP_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\/+/, "")
    .slice(0, maxLen)
    .trim();
}

function stripContextPrefix(raw: string): string {
  const sentinel = "<!--tina:user-input-below-->";
  const idx = raw.lastIndexOf(sentinel);
  const body = idx >= 0 ? raw.slice(idx + sentinel.length) : raw;
  return body.replace(/^(?:\[[^\]]+\]\s*\n)+/, "").trim();
}

/** Detect whether the active conversation should use Vietnamese follow-up pills & prompts
 *  (mirrors backend `prefers_vietnamese_reply` based on the latest user message). */
export function detectFollowUpLang(
  messages: ReadonlyArray<{ role: string; text?: string }>,
): FollowUpLang {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    const text = stripContextPrefix(msg.text || "");
    if (!text) continue;
    if (EXPLICIT_ENGLISH_REQ_RE.test(text)) return "en";
    if (VI_FUNCTION_WORDS_RE.test(text)) return "vi";
    const uniqueMatches = text.match(VI_UNIQUE_WORD_RE);
    return uniqueMatches && uniqueMatches.length >= 2 ? "vi" : "en";
  }
  return "en";
}

/** Find the most recent valid GenUI tool payload on the LATEST assistant message in the thread.
 *  Never skips past a trailing text-only assistant turn to resurface stale suggestions from older turns. */
export function extractLastToolUiPayload(
  messages: ReadonlyArray<{ role: string; toolSteps?: ToolStepRecord[] }>,
): ToolUiPayload | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role === "user") continue;
    if (msg.toolSteps && msg.toolSteps.length > 0) {
      // Prioritize any non-error HITL question card on the latest assistant turn so competing
      // follow-up pills stay suppressed even on multi-tool turns like `[ask_user, list_tasks]`.
      for (let j = msg.toolSteps.length - 1; j >= 0; j -= 1) {
        const step = msg.toolSteps[j];
        if (
          step &&
          step.status !== "error" &&
          step.data?.kind === "hitl_question" &&
          isAllowedToolUiPayload(step.tool, step.data)
        ) {
          return step.data;
        }
      }
      // Priority 2: prefer the latest non-navigation data/viz card so trailing `open_ui` shortcuts
      // on multi-card turns (`[render_kpi, render_chart, open_ui]`) do not suppress follow-ups/bridge.
      let trailingNav: ToolUiPayload | null = null;
      for (let j = msg.toolSteps.length - 1; j >= 0; j -= 1) {
        const step = msg.toolSteps[j];
        if (!step || step.status === "error" || !step.data || !isAllowedToolUiPayload(step.tool, step.data)) {
          continue;
        }
        if (step.data.kind === "ui_navigation") {
          if (!trailingNav) trailingNav = step.data;
          continue;
        }
        return step.data;
      }
      if (trailingNav) return trailingNav;
    }
    return null;
  }
  return null;
}

/** True when the latest message in the thread is an unanswered assistant turn carrying an `ask_user` card. */
export function hasActiveHitlQuestion(
  messages: ReadonlyArray<{ role: string; toolSteps?: ToolStepRecord[] }>,
): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role === "user" || !last.toolSteps?.length) return false;
  return last.toolSteps.some(
    (step) =>
      step.status !== "error" &&
      step.data?.kind === "hitl_question" &&
      isAllowedToolUiPayload(step.tool, step.data),
  );
}

/** True when the latest message in the thread is a settled assistant turn rendering >= 2 distinct,
 *  non-empty GenUI data/viz cards, has no active HITL clarification question, and does not already
 *  render an OpenUI Canvas — making it eligible for a 1-click `/ui` Interactive Dashboard bridge. */
export function canOfferDashboardBridge(
  messages: ReadonlyArray<{ role: string; text?: string; toolSteps?: ToolStepRecord[] }>,
): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role === "user") return false;
  if (textHasOpenUiCanvas(last.text, { streaming: false })) return false;
  if (!last.toolSteps || last.toolSteps.length === 0) return false;
  const plan = buildGenUiCardPlan(last.toolSteps, { answerText: last.text, streaming: false });
  if (plan.openUiSuppressed.length > 0) return false;
  const allPlanned = [...plan.visible, ...plan.overflow];
  if (allPlanned.some((entry) => entry.data.kind === "hitl_question")) return false;
  let visibleDataCards = 0;
  for (const entry of plan.visible) {
    if (entry.data.kind === "ui_navigation" || entry.data.kind === "hitl_question") continue;
    if (isEmptyGenUiPayload(entry.data)) continue;
    visibleDataCards += 1;
  }
  return visibleDataCards >= 2;
}

/** Deterministic follow-up pills derived from the latest GenUI card (zero LLM calls). */
export function buildFollowUpSuggestions(opts: {
  lastPayload: ToolUiPayload | null;
  isReadOnly?: boolean;
  lang?: FollowUpLang;
  canCombineDashboard?: boolean;
}): TinaFollowUpSuggestion[] {
  const { lastPayload, isReadOnly = false, lang = "en", canCombineDashboard = false } = opts;
  if (!lastPayload) return [];
  const vi = lang === "vi";

  const attachDashboardBridge = (items: TinaFollowUpSuggestion[]): TinaFollowUpSuggestion[] => {
    if (!canCombineDashboard || items.length === 0) return items.slice(0, 3);
    const bridge: TinaFollowUpSuggestion = vi
      ? {
          title: "Gộp thành Dashboard tương tác",
          message: isReadOnly
            ? "/ui Tổng hợp các dữ liệu ở lượt trên thành một dashboard tương tác gồm KPI, biểu đồ và bảng chi tiết."
            : "/ui Tổng hợp các dữ liệu ở lượt trên thành một dashboard tương tác gồm KPI, biểu đồ và bảng hoặc checklist.",
        }
      : {
          title: "Combine into Interactive Dashboard",
          message: isReadOnly
            ? "/ui Combine the data from the previous turn into an interactive dashboard with KPIs, charts, and a filterable table."
            : "/ui Combine the data from the previous turn into an interactive dashboard with KPIs, charts, and a filterable table or checklist.",
        };
    if (items.length < 3) return [...items, bridge];
    return [items[0], items[1], bridge];
  };

  let base: TinaFollowUpSuggestion[] = [];
  switch (lastPayload.kind) {
    case "meeting_list": {
      const out: TinaFollowUpSuggestion[] = [];
      const first = lastPayload.items[0];
      if (first) {
        out.push(
          vi
            ? {
                title: `Tóm tắt #${first.meeting_id}`,
                message: `Tóm tắt cuộc họp #${first.meeting_id} gồm các quyết định và mục hành động.`,
              }
            : {
                title: `Summarize #${first.meeting_id}`,
                message: `Summarize meeting #${first.meeting_id} with key decisions and action items.`,
              },
        );
      }
      out.push(
        vi
          ? { title: "Xem task đang mở", message: "Liệt kê các công việc đang mở của tôi." }
          : { title: "Show open tasks", message: "List my open tasks." },
      );
      out.push(
        vi
          ? { title: "Mở Cuộc họp", message: "Mở màn hình Meetings." }
          : { title: "Open Meetings", message: "Open the Meetings view." },
      );
      base = out.slice(0, 3);
      break;
    }
    case "meeting_action_items": {
      const out: TinaFollowUpSuggestion[] = [];
      if (!isReadOnly && (!lastPayload.shared || Boolean(lastPayload.workspace_id))) {
        out.push(
          vi
            ? {
                title: "Xem trước đồng bộ task",
                message: `Xem trước việc đồng bộ các mục hành động từ cuộc họp #${lastPayload.meeting_id} thành task.`,
              }
            : {
                title: "Preview task sync",
                message: `Preview syncing action items from meeting #${lastPayload.meeting_id} as tasks.`,
              },
        );
      }
      out.push(
        vi
          ? { title: "Xem task đang mở", message: "Liệt kê các công việc đang mở của tôi." }
          : { title: "Show open tasks", message: "List my open tasks." },
      );
      out.push(
        vi
          ? { title: "Mở Tasks", message: "Mở màn hình Tasks." }
          : { title: "Open Tasks", message: "Open the Tasks view." },
      );
      base = out.slice(0, 3);
      break;
    }
    case "meeting_sync_result":
      base = vi
        ? [
            { title: "Xem task đang mở", message: "Liệt kê các công việc đang mở của tôi." },
            { title: "Mở Tasks", message: "Mở màn hình Tasks." },
          ]
        : [
            { title: "Show open tasks", message: "List my open tasks." },
            { title: "Open Tasks", message: "Open the Tasks view." },
          ];
      break;
    case "task_list":
    case "task_mutation":
      base = vi
        ? [
            { title: "Task quá hạn", message: "Liệt kê các công việc quá hạn của tôi." },
            { title: "Mở Tasks", message: "Mở màn hình Tasks." },
          ]
        : [
            { title: "Show overdue tasks", message: "List my overdue tasks." },
            { title: "Open Tasks", message: "Open the Tasks view." },
          ];
      break;
    case "routine_list":
    case "routine_mutation":
      base = vi
        ? [
            { title: "Mở Routines", message: "Mở màn hình Routines." },
            { title: "Xem lịch họp sắp tới", message: "Lịch họp sắp tới trong 7 ngày của tôi có gì?" },
            { title: "Xem task đang mở", message: "Liệt kê các công việc đang mở của tôi." },
          ]
        : [
            { title: "Open Routines", message: "Open the Routines view." },
            { title: "Upcoming schedule", message: "What meetings do I have coming up in the next 7 days?" },
            { title: "Show open tasks", message: "List my open tasks." },
          ];
      break;
    case "entity_list": {
      const out: TinaFollowUpSuggestion[] = [];
      const first = lastPayload.items[0];
      const safeTitle = first ? cleanFollowUpText(first.title, 80) : "";
      if (safeTitle) {
        const shortTitle = safeTitle.length > 26 ? `${safeTitle.slice(0, 25)}…` : safeTitle;
        out.push(
          vi
            ? {
                title: `Backlinks · ${shortTitle}`,
                message: `Tìm các tài liệu liên kết tới ${safeTitle}.`,
              }
            : {
                title: `Backlinks · ${shortTitle}`,
                message: `Show backlinks referencing ${safeTitle}.`,
              },
        );
      }
      out.push(
        vi
          ? { title: "Mở Tri thức", message: "Mở Knowledge Hub." }
          : { title: "Open Knowledge Hub", message: "Open Knowledge Hub." },
      );
      base = out.slice(0, 3);
      break;
    }
    case "backlink_list": {
      const safeTarget = cleanFollowUpText(lastPayload.target, 80);
      base = [
        ...(safeTarget
          ? [
              vi
                ? {
                    title: "Thực thể liên quan",
                    message: `Liệt kê các thực thể liên quan tới ${safeTarget}.`,
                  }
                : {
                    title: "List related entities",
                    message: `List Knowledge entities related to ${safeTarget}.`,
                  },
            ]
          : []),
        vi
          ? { title: "Mở Tri thức", message: "Mở Knowledge Hub." }
          : { title: "Open Knowledge Hub", message: "Open Knowledge Hub." },
      ];
      break;
    }
    case "transcript_window":
      base = vi
        ? [
            {
              title: `Tóm tắt #${lastPayload.meeting_id}`,
              message: `Lấy tóm tắt và mục hành động của cuộc họp #${lastPayload.meeting_id}.`,
            },
            { title: "Xem task đang mở", message: "Liệt kê các công việc đang mở của tôi." },
          ]
        : [
            {
              title: `Summary for #${lastPayload.meeting_id}`,
              message: `Get the summary and action items for meeting #${lastPayload.meeting_id}.`,
            },
            { title: "Show open tasks", message: "List my open tasks." },
          ];
      break;
    case "transcript_hits": {
      const out: TinaFollowUpSuggestion[] = [];
      const firstMid = lastPayload.hits[0]?.meeting_id;
      if (firstMid) {
        out.push(
          vi
            ? {
                title: `Tóm tắt #${firstMid}`,
                message: `Lấy tóm tắt và mục hành động của cuộc họp #${firstMid}.`,
              }
            : {
                title: `Summary for #${firstMid}`,
                message: `Get the summary and action items for meeting #${firstMid}.`,
              },
        );
      }
      out.push(
        vi
          ? { title: "Xem task đang mở", message: "Liệt kê các công việc đang mở của tôi." }
          : { title: "Show open tasks", message: "List my open tasks." },
      );
      base = out.slice(0, 3);
      break;
    }
    case "viz_kpi":
    case "viz_chart":
      base = vi
        ? [
            { title: "So sánh bằng bảng", message: "Trình bày lại dữ liệu này dưới dạng bảng so sánh chi tiết." },
            { title: "Điểm cần ưu tiên", message: "Từ các số liệu trên, đâu là 3 việc cần ưu tiên ngay?" },
          ]
        : [
            { title: "View as comparison table", message: "Present this data as a detailed comparison table." },
            { title: "Top priorities", message: "Based on these metrics, what are the top 3 priorities right now?" },
          ];
      break;
    case "viz_table":
      base = vi
        ? [
            { title: "Vẽ biểu đồ trực quan", message: "Vẽ biểu đồ trực quan từ các số liệu trong bảng trên." },
            { title: "Tóm tắt điểm nổi bật", message: "Tóm tắt 3 nhận xét quan trọng nhất từ bảng so sánh trên." },
          ]
        : [
            { title: "Visualize as chart", message: "Plot the key numbers from this table as a chart." },
            { title: "Key takeaways", message: "Summarize the top 3 takeaways from this comparison table." },
          ];
      break;
    case "ui_navigation":
    case "hitl_question":
    default:
      return [];
  }
  return attachDashboardBridge(base);
}

export type FollowUpBarVariant = "default" | "ask" | "dock" | "expanded" | "inline";

function suggestionBarClassName(variant: FollowUpBarVariant): string {
  if (variant === "ask") return `${styles.suggestionBar} ${styles.suggestionBarAsk}`;
  if (variant === "dock") return `${styles.suggestionBar} ${styles.suggestionBarDock}`;
  if (variant === "expanded") return `${styles.suggestionBar} ${styles.suggestionBarExpanded}`;
  if (variant === "inline") return `${styles.suggestionBar} ${styles.suggestionBarInline}`;
  return styles.suggestionBar;
}

function FollowUpRows({
  items,
  lang,
  disabled,
  variant,
  onSelect,
}: {
  items: TinaFollowUpSuggestion[];
  lang: FollowUpLang;
  disabled?: boolean;
  variant: FollowUpBarVariant;
  onSelect: (message: string) => void;
}) {
  return (
    <div className={suggestionBarClassName(variant)} role="group" aria-label="Suggested follow-ups">
      <p className={styles.suggestionHeading}>{lang === "vi" ? "Gợi ý tiếp theo" : "Follow-ups"}</p>
      <div className={styles.suggestionList}>
        {items.slice(0, 3).map((item, idx) => (
          <button
            key={`${item.title}:${item.message}`}
            type="button"
            className={styles.suggestionPill}
            style={{ animationDelay: `${idx * 85}ms` }}
            title={item.title}
            disabled={disabled}
            onClick={() => onSelect(item.message)}
          >
            <span className={styles.suggestionIcon} aria-hidden="true">
              <CornerDownRight size={12} strokeWidth={1.85} />
            </span>
            <span className={styles.truncate}>{item.title}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function CopilotBackedFollowUpBar({
  suggestions,
  lang,
  disabled,
  variant,
  onSelect,
}: {
  suggestions: TinaFollowUpSuggestion[];
  lang: FollowUpLang;
  disabled?: boolean;
  variant: FollowUpBarVariant;
  onSelect: (message: string) => void;
}) {
  const ctx = useOptionalCopilotKit();
  const serialized = useMemo(() => JSON.stringify(suggestions), [suggestions]);
  useConfigureSuggestions(
    suggestions.length > 0
      ? {
          suggestions,
          available: "always",
          consumerAgentId: "tina",
        }
      : {
          suggestions: [],
          available: "disabled",
          consumerAgentId: "tina",
        },
    [serialized],
  );
  const { suggestions: copilotSuggestions } = useSuggestions({ agentId: "tina" });

  useEffect(() => {
    const core = ctx?.copilotkit;
    if (!core || !hasReadyTinaAgent(core)) return;
    core.reloadSuggestions("tina");
    return () => {
      queueMicrotask(() => {
        if (hasReadyTinaAgent(core)) core.reloadSuggestions("tina");
      });
    };
  }, [ctx, serialized]);

  const allowedMessages = useMemo(() => new Set(suggestions.map((s) => s.message)), [suggestions]);
  const scopedCopilot = useMemo(
    () =>
      copilotSuggestions
        .filter((s) => allowedMessages.has(s.message))
        .map((s) => ({ title: s.title, message: s.message })),
    [allowedMessages, copilotSuggestions],
  );
  const effective = scopedCopilot.length > 0 ? scopedCopilot : suggestions;

  if (disabled || effective.length === 0) return null;
  return (
    <FollowUpRows
      items={effective}
      lang={lang}
      disabled={disabled}
      variant={variant}
      onSelect={onSelect}
    />
  );
}

/** Compact contextual follow-up list backed by CopilotKit v2's suggestion engine when enabled,
 *  and falling back cleanly to static local suggestions when rendered outside `TinaCopilotProvider`.
 *  Pass `active={false}` on hidden keepalive/closed surfaces so they never register into the shared
 *  `"tina"` suggestion engine while another surface is visible. */
export function CopilotFollowUpBar({
  messages,
  active = true,
  disabled,
  isReadOnly,
  variant = "default",
  onSelect,
}: {
  messages: ReadonlyArray<{ role: string; text?: string; toolSteps?: ToolStepRecord[] }>;
  active?: boolean;
  disabled?: boolean;
  isReadOnly?: boolean;
  variant?: FollowUpBarVariant;
  onSelect: (message: string) => void;
}) {
  const ctx = useOptionalCopilotKit();
  const lastPayload = useMemo(() => extractLastToolUiPayload(messages), [messages]);
  const lang = useMemo(() => detectFollowUpLang(messages), [messages]);
  const canCombineDashboard = useMemo(() => canOfferDashboardBridge(messages), [messages]);
  const suggestions = useMemo(
    () => buildFollowUpSuggestions({ lastPayload, isReadOnly, lang, canCombineDashboard }),
    [lastPayload, isReadOnly, lang, canCombineDashboard],
  );
  if (!active || disabled || suggestions.length === 0) return null;
  if (ctx) {
    return (
      <CopilotBackedFollowUpBar
        suggestions={suggestions}
        lang={lang}
        disabled={disabled}
        variant={variant}
        onSelect={onSelect}
      />
    );
  }
  return (
    <FollowUpRows
      items={suggestions}
      lang={lang}
      disabled={disabled}
      variant={variant}
      onSelect={onSelect}
    />
  );
}
