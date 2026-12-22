"use client";
/** copilotSuggestions — Context-aware deterministic follow-up suggestions wired to CopilotKit v2's
 *  `useConfigureSuggestions` + `useSuggestions` hooks (zero extra LLM calls, keeps `EmptyAdapter`).
 *  Supports data-aware card metrics, anti-echo deduplication, `/research` / `/council` / OpenUI
 *  Canvas follow-ups, and surface-aware phrasing (`ask`, `meeting`, `knowledge`). */
import { useEffect, useMemo } from "react";
import { CornerDownRight } from "lucide-react";
import { useConfigureSuggestions, useSuggestions } from "@copilotkit/react-core/v2/headless";
import { isAllowedToolUiPayload, type ToolStepRecord, type ToolUiPayload } from "../surfaces/chatMeta";
import { buildGenUiCardPlan, isEmptyGenUiPayload, textHasOpenUiCanvas } from "./genUiCardPlan";
import { textHasValidOpenUiWidget } from "./openui/openuiGuard";
import { hasReadyTinaAgent, useOptionalCopilotKit } from "./TinaCopilotProvider";
import styles from "./ToolResultCards.module.css";

export { textHasOpenUiCanvas };

export interface TinaFollowUpSuggestion {
  title: string;
  message: string;
}

export type FollowUpLang = "en" | "vi";
export type FollowUpSurface = "ask" | "meeting" | "knowledge";

export interface FollowUpMessageLike {
  role: string;
  text?: string;
  toolSteps?: ToolStepRecord[];
  error?: boolean | string;
}

const FOLLOWUP_STRIP_RE = /[\x00-\x1f\x7f\u0085\u2028\u2029"`'\\]+/g;
const VI_UNIQUE_WORD_RE = /\b[\p{L}]*[ăằắặẳẵầấậẩẫềếệểễồốộổỗơờớợởỡưừứựửữđạảẹẻẽịỉĩọỏụủũỵỷỹ][\p{L}]*\b/giu;
const VI_FUNCTION_WORDS_RE =
  /(?:^|[^\p{L}\p{N}_])(?:tôi|bạn|của|không|được|này|những|các|với|là|và|có|đã|đang|sẽ|hãy|giúp|tìm|tóm\s+tắt|cuộc\s+họp|liệt\s+kê|công\s+việc|tài\s+liệu|so\s+sánh|phân\s+tích|tổng\s+hợp|báo\s+cáo|đánh\s+giá|nghiên\s+cứu|chi\s+tiết|giải\s+thích|kiểm\s+tra|ưu\s+tiên|kế\s+hoạch|tạo|thêm|máy\s+tính|đồng\s+hồ|đếm\s+ngược|ôn\s+tập|chia\s+tiền)(?=$|[^\p{L}\p{N}_])/iu;
const EXPLICIT_ENGLISH_REQ_RE =
  /bằng tiếng anh|trả lời tiếng anh|dịch sang tiếng anh|\bin english\b|reply in english|answer in english/i;
const RESEARCH_REF_RE = /@file:\s*notes\/research\/[A-Za-z0-9._/\-]+\.md/i;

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

function normalizeForEcho(raw: string): string {
  return stripContextPrefix(raw)
    .toLowerCase()
    .replace(/^\/\w+\s+/, "")
    .replace(/[^\p{L}\p{N}#]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isEchoOfRecent(candidate: TinaFollowUpSuggestion, recentNorms: ReadonlySet<string>): boolean {
  if (recentNorms.size === 0) return false;
  const msgNorm = normalizeForEcho(candidate.message);
  const titleNorm = normalizeForEcho(candidate.title);
  if (msgNorm && recentNorms.has(msgNorm)) return true;
  if (titleNorm && recentNorms.has(titleNorm)) return true;
  return false;
}

function extractCommandTopic(rawUserPrompt: string, cmd: "research" | "council", maxLen = 38): string {
  const body = stripContextPrefix(rawUserPrompt);
  const stripped = body.replace(new RegExp(`^\\/${cmd}\\b\\s*`, "i"), "");
  const cleaned = cleanFollowUpText(stripped, maxLen + 12);
  if (!cleaned) return "";
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…` : cleaned;
}

function isResearchAssistantTurn(
  lastUserPrompt: string,
  lastAssistantText: string,
  lastToolSteps?: ToolStepRecord[],
): boolean {
  if (/^\/research\b/i.test(stripContextPrefix(lastUserPrompt))) return true;
  if (RESEARCH_REF_RE.test(lastAssistantText)) return true;
  return Boolean(
    lastToolSteps?.some((s) => s.status !== "error" && s.tool === "agent_note_writer"),
  );
}

function isCouncilAssistantTurn(
  lastUserPrompt: string,
  lastToolSteps?: ToolStepRecord[],
): boolean {
  if (/^\/council\b/i.test(stripContextPrefix(lastUserPrompt))) return true;
  return Boolean(
    lastToolSteps?.some((s) => s.status !== "error" && s.tool === "agent_critic_agent"),
  );
}

function isWidgetAssistantTurn(lastAssistantText: string): boolean {
  return textHasValidOpenUiWidget(lastAssistantText);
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

function buildNavOrSurfaceFallback(
  surface: FollowUpSurface,
  vi: boolean,
  targetView: "meetings" | "knowledge",
  docPath?: string,
): TinaFollowUpSuggestion {
  if (targetView === "meetings") {
    if (surface === "meeting") {
      return vi
        ? { title: "Tìm trong transcript", message: "Tìm các điểm quyết định chính trong transcript cuộc họp này." }
        : { title: "Search transcript", message: "Search this meeting transcript for the key decisions." };
    }
    return vi
      ? { title: "Mở Cuộc họp", message: "Mở màn hình Meetings." }
      : { title: "Open Meetings", message: "Open the Meetings view." };
  }
  if (surface === "knowledge") {
    const safeDoc = docPath ? cleanFollowUpText(docPath, 80) : "";
    if (safeDoc) {
      return vi
        ? { title: "Kiểm tra backlinks", message: `Tìm các tài liệu liên kết tới ${safeDoc}.` }
        : { title: "Check backlinks", message: `Show backlinks referencing ${safeDoc}.` };
    }
    return vi
      ? { title: "Tài liệu liên quan", message: "Tìm các tài liệu liên quan tới trang đang mở." }
      : { title: "Related docs", message: "Find documents related to the current page." };
  }
  return vi
    ? { title: "Mở Tri thức", message: "Mở Knowledge Hub." }
    : { title: "Open Knowledge Hub", message: "Open Knowledge Hub." };
}

function buildWorkflowOrCanvasSuggestions(opts: {
  lastUserPrompt: string;
  lastAssistantText: string;
  lastToolSteps?: ToolStepRecord[];
  isReadOnly: boolean;
  vi: boolean;
  surface: FollowUpSurface;
}): TinaFollowUpSuggestion[] {
  const { lastUserPrompt, lastAssistantText, lastToolSteps, isReadOnly, vi, surface } = opts;
  if (!lastAssistantText.trim()) return [];

  if (isWidgetAssistantTurn(lastAssistantText)) {
    return vi
      ? [
          { title: "Thêm điều khiển", message: "/widget Nâng cấp widget trên với thêm bộ lọc, nút reset và bố cục gọn hơn." },
          { title: "Tạo Flashcard ôn tập", message: "/widget Tạo bộ 5 Flashcard ôn tập các khái niệm chính liên quan tới widget trên." },
          { title: "Tóm tắt Markdown thuần", message: "Giải thích công thức và logic của widget trên dưới dạng Markdown ngắn gọn." },
        ]
      : [
          { title: "Add more controls", message: "/widget Enhance the widget above with extra controls, a reset button, and a cleaner layout." },
          { title: "Make flashcards", message: "/widget Create a 5-card Flashcard deck covering the key concepts from the widget above." },
          { title: "Plain Markdown summary", message: "Explain the formula and logic of the widget above in concise Markdown." },
        ];
  }

  if (isResearchAssistantTurn(lastUserPrompt, lastAssistantText, lastToolSteps)) {
    const topic = extractCommandTopic(lastUserPrompt, "research", 36);
    const topicSuffix = topic ? `: ${topic}` : "";
    if (isReadOnly) {
      return vi
        ? [
            { title: "Phản biện bằng /council", message: `/council Phản biện các đánh đổi và rủi ro chính của nghiên cứu trên${topicSuffix}` },
            { title: "Rủi ro & bảo mật", message: `Đào sâu các rủi ro kỹ thuật và bảo mật từ báo cáo nghiên cứu trên${topicSuffix}.` },
            { title: "Flashcard ôn tập", message: `/widget Tạo 5 Flashcard ôn tập các ý chính từ báo cáo nghiên cứu trên${topicSuffix}` },
          ]
        : [
            { title: "Stress-test with /council", message: `/council Stress-test the trade-offs and risks in this research${topicSuffix}` },
            { title: "Risks & security", message: `Deep-dive technical and security risks from the research report above${topicSuffix}.` },
            { title: "Study flashcards", message: `/widget Create 5 study flashcards covering the key takeaways from this research${topicSuffix}` },
          ];
    }
    return vi
      ? [
          { title: "Phản biện bằng /council", message: `/council Phản biện các đánh đổi và rủi ro chính của nghiên cứu trên${topicSuffix}` },
          { title: "Tạo checklist triển khai", message: "Rút gọn báo cáo nghiên cứu trên thành checklist các bước hành động cụ thể." },
          { title: "Lịch theo dõi cập nhật", message: `Đề xuất lịch routine theo dõi định kỳ các bản phát hành mới cho chủ đề${topicSuffix || " nghiên cứu trên"}.` },
        ]
      : [
          { title: "Stress-test with /council", message: `/council Stress-test the trade-offs and risks in this research${topicSuffix}` },
          { title: "Action checklist", message: "Turn this research report into a concrete step-by-step action checklist." },
          { title: "Track updates", message: `Propose a recurring routine to monitor new releases for${topicSuffix || " this topic"}.` },
        ];
  }

  if (isCouncilAssistantTurn(lastUserPrompt, lastToolSteps)) {
    const topic = extractCommandTopic(lastUserPrompt, "council", 36);
    const topicSuffix = topic ? `: ${topic}` : "";
    const out: TinaFollowUpSuggestion[] = [];
    if (!isReadOnly) {
      out.push(
        vi
          ? { title: "Lưu vào Tri thức", message: `Lưu kết luận phản biện trên thành một ghi chú mới trong Tri thức${topicSuffix}.` }
          : { title: "Save to Knowledge", message: `Save this council verdict as a new Knowledge note${topicSuffix}.` },
      );
    }
    out.push(
      vi
        ? { title: "3 bước triển khai đầu", message: "Từ kết luận trên, đâu là 3 bước triển khai cụ thể đầu tiên?" }
        : { title: "First 3 steps", message: "Based on this verdict, what are the first 3 concrete execution steps?" },
    );
    out.push(
      vi
        ? { title: "Kịch bản rủi ro nhất", message: "Phân tích kịch bản rủi ro xấu nhất và cách giảm thiểu cho phương án được chọn." }
        : { title: "Worst-case risks", message: "Analyze the worst-case failure scenario and mitigations for the chosen option." },
    );
    return out.slice(0, 3);
  }

  if (textHasOpenUiCanvas(lastAssistantText, { streaming: false }) && surface !== "meeting") {
    const lowered = lastAssistantText.toLowerCase();
    const candidates: TinaFollowUpSuggestion[] = [];
    if (!isReadOnly) {
      const checklistSug = vi
        ? { title: "Chuyển thành checklist", message: "Chuyển các đầu việc ưu tiên từ tổng hợp trên thành checklist tương tác." }
        : { title: "Convert to checklist", message: "Turn the priority items from the canvas above into an interactive task checklist." };
      if (!lowered.includes("taskchecklist(")) candidates.push(checklistSug);
    }
    candidates.push(
      vi
        ? { title: "Phản biện bằng /council", message: "/council Phản biện các giả định và phương án trong bảng tổng hợp trên." }
        : { title: "Stress-test with /council", message: "/council Stress-test the assumptions and options in the canvas above." },
    );
    candidates.push(
      vi
        ? { title: "Làm công cụ /widget", message: "/widget Chuyển các chỉ số chính ở trên thành công cụ tính toán tương tác có thanh trượt." }
        : { title: "Build /widget tool", message: "/widget Turn the key numbers above into an interactive slider calculator widget." },
    );
    candidates.push(
      vi
        ? { title: "Tóm tắt Markdown thuần", message: "Xuất lại nội dung chính ở trên dưới dạng tóm tắt Markdown gọn." }
        : { title: "Plain Markdown summary", message: "Rewrite the key takeaways above as a concise plain Markdown summary." },
    );
    return candidates.slice(0, 3);
  }

  return [];
}

/** Deterministic follow-up pills derived from the latest GenUI card or workflow turn (zero LLM calls). */
export function buildFollowUpSuggestions(opts: {
  lastPayload: ToolUiPayload | null;
  isReadOnly?: boolean;
  lang?: FollowUpLang;
  canCombineDashboard?: boolean;
  surface?: FollowUpSurface;
  recentUserPrompts?: ReadonlyArray<string>;
  lastUserPrompt?: string;
  lastAssistantText?: string;
  lastToolSteps?: ToolStepRecord[];
  docPath?: string;
}): TinaFollowUpSuggestion[] {
  const {
    lastPayload,
    isReadOnly = false,
    lang = "en",
    canCombineDashboard = false,
    surface = "ask",
    recentUserPrompts = [],
    lastUserPrompt = "",
    lastAssistantText = "",
    lastToolSteps,
    docPath,
  } = opts;
  const vi = lang === "vi";

  const recentNorms = new Set<string>();
  for (const prompt of recentUserPrompts.slice(-2)) {
    const norm = normalizeForEcho(prompt);
    if (norm) recentNorms.add(norm);
  }

  const dedupeAndTrim = (items: TinaFollowUpSuggestion[]): TinaFollowUpSuggestion[] => {
    const seen = new Set<string>();
    const out: TinaFollowUpSuggestion[] = [];
    for (const item of items) {
      if (!item.title.trim() || !item.message.trim()) continue;
      const key = `${item.title.toLowerCase()}::${normalizeForEcho(item.message)}`;
      if (seen.has(key)) continue;
      if (isEchoOfRecent(item, recentNorms)) continue;
      seen.add(key);
      out.push(item);
      if (out.length >= 3) break;
    }
    return out;
  };

  const attachDashboardBridge = (items: TinaFollowUpSuggestion[]): TinaFollowUpSuggestion[] => {
    const filtered = dedupeAndTrim(items);
    if (!canCombineDashboard || filtered.length === 0) return filtered.slice(0, 3);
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
    if (filtered.length < 3) return [...filtered, bridge];
    return [filtered[0], filtered[1], bridge];
  };

  if (!lastPayload) {
    return dedupeAndTrim(
      buildWorkflowOrCanvasSuggestions({
        lastUserPrompt,
        lastAssistantText,
        lastToolSteps,
        isReadOnly,
        vi,
        surface,
      }),
    );
  }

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
        if (
          first.action_item_count > 0 &&
          !isReadOnly &&
          (!first.shared || Boolean(first.workspace_id))
        ) {
          out.push(
            vi
              ? {
                  title: `Đồng bộ ${first.action_item_count} mục (#${first.meeting_id})`,
                  message: `Xem trước việc đồng bộ ${first.action_item_count} mục hành động từ cuộc họp #${first.meeting_id} thành task.`,
                }
              : {
                  title: `Sync ${first.action_item_count} items (#${first.meeting_id})`,
                  message: `Preview syncing the ${first.action_item_count} action items from meeting #${first.meeting_id} as tasks.`,
                },
          );
        }
      }
      out.push(
        vi
          ? { title: "Xem task đang mở", message: "Liệt kê các công việc đang mở của tôi." }
          : { title: "Show open tasks", message: "List my open tasks." },
      );
      out.push(buildNavOrSurfaceFallback(surface, vi, "meetings", docPath));
      base = out;
      break;
    }
    case "meeting_action_items": {
      const out: TinaFollowUpSuggestion[] = [];
      const itemCount = lastPayload.items.length;
      if (itemCount > 0 && !isReadOnly && (!lastPayload.shared || Boolean(lastPayload.workspace_id))) {
        out.push(
          vi
            ? {
                title: itemCount === 1 ? "Xem trước đồng bộ task" : `Xem trước ${itemCount} task`,
                message: `Xem trước việc đồng bộ các mục hành động từ cuộc họp #${lastPayload.meeting_id} thành task.`,
              }
            : {
                title: itemCount === 1 ? "Preview task sync" : `Preview ${itemCount} task sync`,
                message: `Preview syncing action items from meeting #${lastPayload.meeting_id} as tasks.`,
              },
        );
      } else {
        out.push(
          vi
            ? {
                title: `Quyết định #${lastPayload.meeting_id}`,
                message: `Lấy tóm tắt và các quyết định chính của cuộc họp #${lastPayload.meeting_id}.`,
              }
            : {
                title: `Decisions in #${lastPayload.meeting_id}`,
                message: `Get the summary and key decisions for meeting #${lastPayload.meeting_id}.`,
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
      base = out;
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
    case "task_list": {
      const openItems = lastPayload.items.filter((it) => !it.done);
      const overdueCount = openItems.filter((it) => it.overdue).length;
      const highCount = openItems.filter(
        (it) => it.priority === "urgent" || it.priority === "high",
      ).length;
      const out: TinaFollowUpSuggestion[] = [];
      if (overdueCount > 0) {
        out.push(
          vi
            ? {
                title: `Xử lý ${overdueCount} task quá hạn`,
                message: `Liệt kê ${overdueCount} công việc đang quá hạn và đề xuất thứ tự ưu tiên xử lý ngay.`,
              }
            : {
                title: `Prioritize ${overdueCount} overdue`,
                message: `List my ${overdueCount} overdue tasks and suggest a prioritized order to clear them.`,
              },
        );
      } else if (highCount > 0) {
        out.push(
          vi
            ? {
                title: `Tập trung ${highCount} task ưu tiên`,
                message: "Gom các công việc mức ưu tiên cao và khẩn cấp đang mở kèm bước tiếp theo ngắn gọn.",
              }
            : {
                title: `Focus ${highCount} high-priority`,
                message: "Highlight my open urgent and high-priority tasks with concise next steps.",
              },
        );
      } else if (openItems.length > 0) {
        out.push(
          vi
            ? {
                title: "Lên kế hoạch ưu tiên",
                message: "Từ các task đang mở, đề xuất 3 việc nên làm trước hôm nay.",
              }
            : {
                title: "Plan top priorities",
                message: "From my open tasks, suggest the top 3 items to tackle first today.",
              },
        );
      } else {
        out.push(
          vi
            ? {
                title: "Tóm tắt họp gần nhất",
                message: "Tóm tắt cuộc họp gần nhất gồm các quyết định và mục hành động.",
              }
            : {
                title: "Summarize latest meeting",
                message: "Summarize my latest meeting with key decisions and action items.",
              },
        );
      }
      if (surface !== "ask" && overdueCount === 0 && openItems.length > 0) {
        out.push(buildNavOrSurfaceFallback(surface, vi, surface === "meeting" ? "meetings" : "knowledge", docPath));
      }
      out.push(
        vi
          ? { title: "Mở Tasks", message: "Mở màn hình Tasks." }
          : { title: "Open Tasks", message: "Open the Tasks view." },
      );
      base = out;
      break;
    }
    case "task_mutation":
      base = vi
        ? [
            { title: "Xem task đang mở", message: "Liệt kê các công việc đang mở của tôi." },
            { title: "Task quá hạn", message: "Liệt kê các công việc quá hạn của tôi." },
            { title: "Mở Tasks", message: "Mở màn hình Tasks." },
          ]
        : [
            { title: "Show open tasks", message: "List my open tasks." },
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
      out.push(buildNavOrSurfaceFallback(surface, vi, "knowledge", docPath));
      base = out;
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
        buildNavOrSurfaceFallback(surface, vi, "knowledge", docPath),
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
      base = out;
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

/** Single-source helper computing smart follow-up pills from a full message array. */
export function buildFollowUpSuggestionsForMessages(opts: {
  messages: ReadonlyArray<FollowUpMessageLike>;
  isReadOnly?: boolean;
  surface?: FollowUpSurface;
  lang?: FollowUpLang;
  docPath?: string;
}): TinaFollowUpSuggestion[] {
  const { messages, isReadOnly = false, surface = "ask", lang, docPath } = opts;
  if (!messages.length) return [];
  const last = messages[messages.length - 1];
  if (!last || last.role === "user" || last.error) return [];
  if (hasActiveHitlQuestion(messages)) return [];

  const lastPayload = extractLastToolUiPayload(messages);
  const resolvedLang = lang ?? detectFollowUpLang(messages);
  const canCombineDashboard = canOfferDashboardBridge(messages);

  const recentUserPrompts: string[] = [];
  for (let i = messages.length - 1; i >= 0 && recentUserPrompts.length < 2; i -= 1) {
    const m = messages[i];
    if (m?.role === "user" && typeof m.text === "string" && m.text.trim()) {
      recentUserPrompts.unshift(m.text);
    }
  }
  const lastUserPrompt = recentUserPrompts[recentUserPrompts.length - 1] ?? "";
  return buildFollowUpSuggestions({
    lastPayload,
    isReadOnly,
    lang: resolvedLang,
    canCombineDashboard,
    surface,
    recentUserPrompts,
    lastUserPrompt,
    lastAssistantText: last.text || "",
    lastToolSteps: last.toolSteps,
    docPath,
  });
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
  surface = "ask",
  docPath,
  variant = "default",
  onSelect,
}: {
  messages: ReadonlyArray<FollowUpMessageLike>;
  active?: boolean;
  disabled?: boolean;
  isReadOnly?: boolean;
  surface?: FollowUpSurface;
  docPath?: string;
  variant?: FollowUpBarVariant;
  onSelect: (message: string) => void;
}) {
  const ctx = useOptionalCopilotKit();
  const lang = useMemo(() => detectFollowUpLang(messages), [messages]);
  const suggestions = useMemo(
    () => buildFollowUpSuggestionsForMessages({ messages, isReadOnly, surface, lang, docPath }),
    [messages, isReadOnly, surface, lang, docPath],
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
