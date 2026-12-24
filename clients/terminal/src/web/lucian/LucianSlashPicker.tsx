"use client";
import { useEffect, useRef } from "react";
import {
  Bookmark,
  BookmarkPlus,
  Calendar,
  CheckSquare,
  ClipboardList,
  FileText,
  LayoutDashboard,
  MessageSquareText,
  PenLine,
  Quote,
  Repeat,
  Search,
  SlidersHorizontal,
  SquarePen,
  SquareSlash,
  Users,
  type LucideIcon,
} from "lucide-react";

const SLASH_COMMAND_ICONS: Record<SlashCommandId, LucideIcon> = {
  research: Search,
  council: Users,
  ui: LayoutDashboard,
  widget: SlidersHorizontal,
  routine: Repeat,
  recap: FileText,
  coach: MessageSquareText,
  clip: Bookmark,
  prep: ClipboardList,
  cite: Quote,
  tasks: CheckSquare,
  draft: PenLine,
  schedule: Calendar,
  save: BookmarkPlus,
  new: SquarePen,
};
/** LucianSlashPicker — Keyboard-navigable `/` slash command popover & prompt compiler
 *  shared across AskTinaView, KnowledgeCopilotDrawer, and MeetingSidePanel. */
import "./lucian-451.css";
import { routineCreationPrompt } from "../../surfaces/chat";
import { normalizeSearchText } from "./LucianMentionPicker";

export type SlashCommandId =
  | "research"
  | "council"
  | "ui"
  | "widget"
  | "routine"
  | "recap"
  | "coach"
  | "clip"
  | "prep"
  | "tasks"
  | "draft"
  | "cite"
  | "schedule"
  | "save"
  | "new";

export type SlashCommandGroup = "create" | "meeting" | "work" | "quick";

const SLASH_GROUP_META: ReadonlyArray<{ id: SlashCommandGroup; label: string }> = [
  { id: "create", label: "Create & Run" },
  { id: "meeting", label: "Meeting" },
  { id: "work", label: "Work" },
  { id: "quick", label: "Quick Actions" },
];

export interface SlashCommandDef {
  id: SlashCommandId;
  command: `/${SlashCommandId}`;
  label: string;
  description: string;
  group: SlashCommandGroup;
  /** Text inserted into the composer when selected (instant commands run immediately). */
  insertTemplate: string;
  /** Context-aware placeholder shown while this command is pinned as a Directive Chip. */
  placeholder?: string;
  /** Client-side instant action (does not wait for extra prompt text). */
  instant?: boolean;
  /** Restrict to meeting-scoped composers that explicitly opt in via `allowedIds`. */
  meetingOnly?: boolean;
  /** Extra Vietnamese + English search aliases. */
  keywords: string[];
  /** Visual accent tag in popover. */
  badge: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  {
    id: "research",
    command: "/research",
    label: "Research & save note",
    description: "Research across Workspace and Web, then save a cited note to Knowledge",
    group: "create",
    insertTemplate: "/research ",
    placeholder: "Topic to research across Workspace & Web…",
    keywords: ["nghien cuu", "tim hieu", "web", "source", "save", "wiki"],
    badge: "Needs topic",
  },
  {
    id: "council",
    command: "/council",
    label: "Multi-agent council review",
    description: "Debate trade-offs from Architect, Product, and Critic perspectives (read-only)",
    group: "create",
    insertTemplate: "/council ",
    placeholder: "Decision or trade-off to debate…",
    keywords: ["hoi dong", "phan bien", "debate", "tradeoff", "architect", "critic", "swarm"],
    badge: "Needs topic",
  },
  {
    id: "ui",
    command: "/ui",
    label: "Interactive UI view",
    description: "Compose a live interactive dashboard, tabs, timeline, or filterable table from your data",
    group: "create",
    insertTemplate: "/ui ",
    placeholder: "Dashboard, tabs, or interactive view to build…",
    keywords: ["dashboard", "interactive", "tuong tac", "truc quan", "tabs", "timeline", "bang", "bieu do", "openui"],
    badge: "Needs topic",
  },
  {
    id: "widget",
    command: "/widget",
    label: "Interactive mini-app widget",
    description: "Build a live local calculator, timer, slider tool, or flashcard deck with @openuidev/intelligent-ui-library",
    group: "create",
    insertTemplate: "/widget ",
    placeholder: "Calculator, timer, or mini-app tool to build…",
    keywords: ["calculator", "may tinh", "timer", "dem nguoc", "pomodoro", "slider", "widget", "flashcard", "mini app"],
    badge: "Needs topic",
  },
  {
    id: "routine",
    command: "/routine",
    label: "Schedule recurring agent",
    description: "Schedule Tina to run automatically on a recurring cadence (e.g. weekdays at 9 AM)",
    group: "create",
    insertTemplate: "/routine Every Monday at 9:00 AM, ",
    placeholder: "e.g. Every Monday at 9:00 AM, summarize open tasks…",
    keywords: ["lich", "dinh ky", "auto", "cron", "schedule", "automation"],
    badge: "Template",
  },
  {
    id: "recap",
    command: "/recap",
    label: "Meeting recap",
    description: "Summarize key takeaways, confirmed decisions, action items, and open questions",
    group: "meeting",
    insertTemplate: "/recap ",
    placeholder: "Optional focus (or press Enter to recap now)…",
    keywords: ["tom tat", "summary", "bien ban", "minutes", "cuoc hop"],
    badge: "Template",
  },
  {
    id: "coach",
    command: "/coach",
    label: "Meeting coaching",
    description: "Analyze talk ratio, monologues, unanswered questions, and 3 concrete improvements from transcript",
    group: "meeting",
    insertTemplate: "/coach ",
    placeholder: "Optional coaching focus (or press Enter to review)…",
    keywords: ["coach", "danh gia", "phan tich", "talk ratio", "giao tiep", "gop y", "cuoc hop"],
    badge: "Template",
  },
  {
    id: "clip",
    command: "/clip",
    label: "Meeting highlights",
    description: "Extract 3–7 key moments with exact timestamps, speakers, and verbatim transcript quotes",
    group: "meeting",
    insertTemplate: "/clip ",
    placeholder: "Optional topic or keyword to highlight…",
    keywords: ["clip", "highlight", "noi bat", "trich dan", "quote", "timestamp", "khoanh khac"],
    badge: "Template",
  },
  {
    id: "prep",
    command: "/prep",
    label: "Pre-meeting brief",
    description: "Prepare agenda, relevant context, and key questions before the meeting",
    group: "meeting",
    insertTemplate: "/prep ",
    placeholder: "Optional focus for the pre-meeting brief…",
    keywords: ["chuan bi", "brief", "agenda", "truoc hop"],
    badge: "Template",
  },
  {
    id: "cite",
    command: "/cite",
    label: "Source-cited Wiki Q&A",
    description: "Ask with transcript citations, original audio playback, and Wiki save",
    group: "meeting",
    insertTemplate: "/cite ",
    placeholder: "Ask with transcript citations & audio…",
    meetingOnly: true,
    keywords: ["trich dan", "nguon", "citation", "citations", "wiki", "audio", "bang chung"],
    badge: "Cited",
  },
  {
    id: "tasks",
    command: "/tasks",
    label: "Action items & tasks",
    description: "Review or extract action items from this meeting and Knowledge",
    group: "work",
    insertTemplate: "/tasks ",
    placeholder: "Optional filter (or press Enter to review tasks)…",
    keywords: ["viec can lam", "action", "todo", "dau viec", "deadline"],
    badge: "Template",
  },
  {
    id: "draft",
    command: "/draft",
    label: "Draft email or doc",
    description: "Draft a follow-up email, report, or Knowledge page from meeting context",
    group: "work",
    insertTemplate: "/draft ",
    placeholder: "What email, report, or doc should Tina draft?…",
    keywords: ["soan", "email", "viet", "tai lieu", "follow up", "doc"],
    badge: "Template",
  },
  {
    id: "schedule",
    command: "/schedule",
    label: "Toggle today's schedule",
    description: "Toggle today's and upcoming meeting schedule context for this chat",
    group: "quick",
    insertTemplate: "/schedule",
    instant: true,
    keywords: ["lich hom nay", "calendar", "today", "sap toi"],
    badge: "Runs now",
  },
  {
    id: "save",
    command: "/save",
    label: "Save last reply to Knowledge",
    description: "Save Tina's latest reply as a Markdown page in Knowledge",
    group: "quick",
    insertTemplate: "/save",
    instant: true,
    keywords: ["luu", "export", "knowledge", "note", "markdown"],
    badge: "Runs now",
  },
  {
    id: "new",
    command: "/new",
    label: "New conversation",
    description: "Start a fresh conversation",
    group: "quick",
    insertTemplate: "/new",
    instant: true,
    keywords: ["moi", "clear", "reset", "chat moi"],
    badge: "Runs now",
  },
] as const;

export interface SlashMatch {
  anchor: number;
  query: string;
}

/** Detects an active leading `/query` while the caret is inside the command token. */
export function detectSlashAtStart(value: string, cursor: number): SlashMatch | null {
  const before = value.slice(0, Math.max(0, cursor));
  const match = /^(\s*)\/([a-zA-Z0-9_-]{0,20})$/.exec(before);
  if (!match) return null;
  const leading = match[1]?.length ?? 0;
  const query = match[2] ?? "";
  return { anchor: leading, query };
}

export function filterSlashCommands(
  rawQuery: string,
  allowedIds?: readonly SlashCommandId[],
): SlashCommandDef[] {
  const pool = allowedIds
    ? SLASH_COMMANDS.filter((c) => allowedIds.includes(c.id))
    : SLASH_COMMANDS.filter((c) => !c.meetingOnly);
  const q = normalizeSearchText(rawQuery);
  if (!q) return pool;
  const scored: Array<{ cmd: SlashCommandDef; score: number; idx: number }> = [];
  for (let idx = 0; idx < pool.length; idx++) {
    const cmd = pool[idx];
    const cmdText = normalizeSearchText(cmd.id);
    const labelText = normalizeSearchText(cmd.label);
    const descText = normalizeSearchText(cmd.description);
    let score = 0;
    if (cmdText === q) score = 100;
    else if (cmdText.startsWith(q)) score = 80;
    else if (cmdText.includes(q)) score = 60;
    else if (labelText.includes(q)) score = 40;
    else if (cmd.keywords.some((kw) => normalizeSearchText(kw).includes(q)) || descText.includes(q)) {
      score = 20;
    }
    if (score > 0) scored.push({ cmd, score, idx });
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.map((s) => s.cmd);
}

export type CompiledSlashPrompt =
  | { kind: "instant"; commandId: "schedule" | "save" | "new" | "cite" }
  | { kind: "error"; message: string }
  | { kind: "prompt"; wirePrompt: string; displayPrompt: string; research: boolean; cite?: boolean };

/** Compile a leading slash command into either an instant client action or an enriched agent wire prompt. */
export function compileSlashPrompt(
  rawPrompt: string,
  opts: {
    tz: string;
    meetingTitle?: string | null;
    docPath?: string | null;
  },
): CompiledSlashPrompt {
  const trimmed = rawPrompt.trim();
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) {
    return { kind: "prompt", wirePrompt: trimmed, displayPrompt: trimmed, research: false };
  }

  const cmd = match[1].toLowerCase();
  const rest = (match[2] ?? "").trim();

  if (cmd === "new" || cmd === "clear") {
    return { kind: "instant", commandId: "new" };
  }
  if (cmd === "schedule" && !rest) {
    return { kind: "instant", commandId: "schedule" };
  }
  if (cmd === "save" && !rest) {
    return { kind: "instant", commandId: "save" };
  }
  if (cmd === "cite" || cmd === "citations") {
    if (!rest) {
      return { kind: "instant", commandId: "cite" };
    }
    return { kind: "prompt", wirePrompt: rest, displayPrompt: trimmed, research: false, cite: true };
  }

  if (cmd === "research") {
    if (!rest) {
      return {
        kind: "error",
        message: "Add a topic after /research, e.g. /research Compare our current architecture options.",
      };
    }
    return { kind: "prompt", wirePrompt: trimmed, displayPrompt: trimmed, research: true };
  }

  if (cmd === "council") {
    if (!rest) {
      return {
        kind: "error",
        message: "Add a decision or topic after /council, e.g. /council Compare ECS Fargate vs Lambda for workers.",
      };
    }
    return { kind: "prompt", wirePrompt: trimmed, displayPrompt: trimmed, research: false };
  }

  if (cmd === "ui") {
    if (!rest) {
      return {
        kind: "error",
        message: "Add a topic after /ui, e.g. /ui Weekly workspace dashboard with open tasks and recent meetings.",
      };
    }
    return { kind: "prompt", wirePrompt: trimmed, displayPrompt: trimmed, research: false };
  }

  if (cmd === "widget") {
    if (!rest) {
      return {
        kind: "error",
        message: "Add a tool idea after /widget, e.g. /widget Pomodoro timer 25/5 with break slider.",
      };
    }
    return { kind: "prompt", wirePrompt: trimmed, displayPrompt: trimmed, research: false };
  }

  if (cmd === "routine") {
    if (!rest) {
      return {
        kind: "error",
        message: "Add a schedule and prompt after /routine, e.g. /routine Every Monday at 9:00, summarize open tasks.",
      };
    }
    return {
      kind: "prompt",
      wirePrompt: routineCreationPrompt(trimmed, opts.tz),
      displayPrompt: trimmed,
      research: false,
    };
  }

  if (cmd === "recap" || cmd === "summary") {
    const scopeHint = opts.meetingTitle
      ? `the meeting "${opts.meetingTitle}"`
      : "the latest or referenced meeting";
    const extra = rest ? ` Additional focus: ${rest}` : "";
    return {
      kind: "prompt",
      displayPrompt: trimmed,
      research: false,
      wirePrompt:
        `If the \`meeting-recap\` skill is available, activate it first. ` +
        `Summarize ${scopeHint} in a clear structure covering: (1) Overview & main topics, ` +
        `(2) Confirmed decisions, (3) Action items (with owners & due dates if stated), ` +
        `and (4) Open questions / risks. Ground strictly in available evidence without speculation, ` +
        `and respond in the user's language.${extra}`,
    };
  }

  if (cmd === "coach") {
    const scopeHint = opts.meetingTitle
      ? `the meeting "${opts.meetingTitle}"`
      : "the latest or referenced meeting";
    const extra = rest ? ` Additional focus: ${rest}` : "";
    return {
      kind: "prompt",
      displayPrompt: trimmed,
      research: false,
      wirePrompt:
        `If the \`meeting-coach\` skill is available, activate it first. ` +
        `Coach communication for ${scopeHint} using \`get_meeting_summary\` plus representative ` +
        `transcript slices via \`get_transcript_window\` and \`search_transcript\` (for "?") — ` +
        `never fabricate metrics when transcript data is partial or missing. Cover: ` +
        `(1) Talk ratio by speaker & long monologues, (2) Questions asked vs unanswered, ` +
        `(3) 2 concrete strengths grounded in transcript evidence, and (4) 3 actionable improvements ` +
        `for the next call. Respond in the user's language.${extra}`,
    };
  }

  if (cmd === "clip" || cmd === "highlights") {
    const scopeHint = opts.meetingTitle
      ? `the meeting "${opts.meetingTitle}"`
      : "the latest or referenced meeting";
    const extra = rest ? ` Focus on: ${rest}` : "";
    return {
      kind: "prompt",
      displayPrompt: trimmed,
      research: false,
      wirePrompt:
        `If the \`meeting-clip\` skill is available, activate it first. ` +
        `Extract 3–7 standout highlight moments from ${scopeHint} using \`search_transcript\` ` +
        `and \`get_transcript_window\`. For each highlight include exact timestamp range, speaker, ` +
        `category (Decision / Metric / Objection / Risk / Key Quote), short verbatim quote, and ` +
        `why it matters — never fabricate quotes or timestamps. Respond in the user's language.${extra}`,
    };
  }

  if (cmd === "prep" || cmd === "brief") {
    const scopeHint = opts.meetingTitle
      ? `the meeting "${opts.meetingTitle}"`
      : "the upcoming meeting (or referenced topic)";
    const extra = rest ? ` Specific request: ${rest}` : "";
    return {
      kind: "prompt",
      displayPrompt: trimmed,
      research: false,
      wirePrompt:
        `If the \`meeting-prep\` skill is available, activate it first. ` +
        `Prepare a Pre-meeting Brief for ${scopeHint}, including: meeting objective, relevant context ` +
        `from prior meetings and Knowledge documents, a concise proposed agenda, and key questions/decisions ` +
        `to resolve. Respond in the user's language.${extra}`,
    };
  }

  if (cmd === "tasks" || cmd === "actions") {
    const extra = rest ? ` Specific request: ${rest}` : "";
    return {
      kind: "prompt",
      displayPrompt: trimmed,
      research: false,
      wirePrompt:
        `Review open tasks in the workspace and/or extract new action items from the current meeting/document ` +
        `context (list owners, priorities, due dates where available, and suggested next steps). ` +
        `Respond in the user's language.${extra}`,
    };
  }

  if (cmd === "draft") {
    const targetHint = opts.meetingTitle
      ? `based on the meeting "${opts.meetingTitle}"`
      : opts.docPath
        ? `based on the document "${opts.docPath}"`
        : "based on the available context";
    const extra = rest
      ? rest
      : "a concise, professional follow-up email summarizing key decisions and next steps";
    return {
      kind: "prompt",
      displayPrompt: trimmed,
      research: false,
      wirePrompt:
        `If the \`meeting-follow-up\` skill is available and the draft is based on a meeting, activate it first. ` +
        `Draft ${extra} (${targetHint}). Present it clearly so it is ready to send or save, ` +
        `and respond in the user's language.`,
    };
  }

  // Unknown `/...` command: pass through untouched so users can still send literal slash text.
  return { kind: "prompt", wirePrompt: trimmed, displayPrompt: trimmed, research: false };
}

export type SessionTitleKind =
  | "recap"
  | "coach"
  | "clip"
  | "prep"
  | "draft"
  | "tasks"
  | "research"
  | "council"
  | "ui"
  | "widget"
  | "routine";

export interface ParsedSessionTitle {
  kind: SessionTitleKind | null;
  title: string;
}

const SLASH_TITLE_DEFAULTS: Record<SessionTitleKind, { prefix: string; fallback: string }> = {
  recap: { prefix: "Recap", fallback: "Meeting recap" },
  coach: { prefix: "Coach", fallback: "Communication coaching" },
  clip: { prefix: "Highlights", fallback: "Meeting highlights" },
  prep: { prefix: "Brief", fallback: "Pre-meeting brief" },
  draft: { prefix: "Draft", fallback: "Follow-up draft" },
  tasks: { prefix: "Tasks", fallback: "Action items" },
  research: { prefix: "Research", fallback: "Research" },
  council: { prefix: "Council", fallback: "Council review" },
  ui: { prefix: "UI", fallback: "Interactive UI" },
  widget: { prefix: "Widget", fallback: "Mini-app widget" },
  routine: { prefix: "Routine", fallback: "New routine" },
};

const SLASH_CMD_TO_KIND: Record<string, SessionTitleKind> = {
  recap: "recap",
  summary: "recap",
  coach: "coach",
  clip: "clip",
  highlights: "clip",
  prep: "prep",
  brief: "prep",
  draft: "draft",
  tasks: "tasks",
  actions: "tasks",
  research: "research",
  council: "council",
  ui: "ui",
  widget: "widget",
  routine: "routine",
};

const SKILL_PROMPT_TO_KIND: Array<{ test: RegExp; kind: SessionTitleKind }> = [
  { test: /^If the `meeting-recap` skill is available/i, kind: "recap" },
  { test: /^If the `meeting-coach` skill is available/i, kind: "coach" },
  { test: /^If the `meeting-clip` skill is available/i, kind: "clip" },
  { test: /^If the `meeting-prep` skill is available/i, kind: "prep" },
  { test: /^If the `meeting-follow-up` skill is available/i, kind: "draft" },
  {
    test: /^Review open tasks in the workspace and\/or extract new action items/i,
    kind: "tasks",
  },
  { test: /^The user invoked \/routine without a routine description/i, kind: "routine" },
];

function extractQuotedMeeting(text: string): string | null {
  const m = /(?:the meeting|based on the meeting)\s+"([^"]+)"/i.exec(text);
  const val = m?.[1]?.trim();
  return val && val !== "…" ? val : null;
}

function extractTrailingFocus(text: string): string | null {
  const m = /(?:Additional focus|Focus on|Specific request):\s*([^\n]+)/i.exec(text);
  const val = m?.[1]?.trim();
  return val && val !== "…" ? val : null;
}

/** Turn raw slash-command or skill `wirePrompt` session titles (including server-truncated ones)
 *  into concise human-readable titles plus a command kind for sidebar icons. */
export function parseSessionTitle(raw: string): ParsedSessionTitle {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: null, title: "Untitled conversation" };

  // 1. Check wrapped `/routine` prompt emitted by `routineCreationPrompt`.
  const routineMatch = /^Create a scheduled routine from this user request:\s*(?:"([^"]*)"?|(.+))$/i.exec(trimmed);
  if (routineMatch) {
    const body = (routineMatch[1] ?? routineMatch[2] ?? "").replace(/…$/, "").trim();
    return { kind: "routine", title: body || SLASH_TITLE_DEFAULTS.routine.fallback };
  }

  // 2. Check wrapped skill `wirePrompt` templates (matches even when truncated around ~60 chars).
  for (const rule of SKILL_PROMPT_TO_KIND) {
    if (!rule.test.test(trimmed)) continue;
    const meta = SLASH_TITLE_DEFAULTS[rule.kind];
    if (rule.kind === "draft") {
      const draftBody = /^.*?Draft\s+(.+?)\s*\((?:based on|based on the)/i.exec(trimmed)?.[1]?.trim();
      const meeting = extractQuotedMeeting(trimmed);
      if (meeting) return { kind: rule.kind, title: `${meta.prefix} · ${meeting}` };
      if (draftBody && !draftBody.startsWith("a concise, professional follow-up email")) {
        return { kind: rule.kind, title: `${meta.prefix} · ${draftBody}` };
      }
      return { kind: rule.kind, title: meta.fallback };
    }
    const meeting = extractQuotedMeeting(trimmed);
    if (meeting) return { kind: rule.kind, title: `${meta.prefix} · ${meeting}` };
    const focus = extractTrailingFocus(trimmed);
    if (focus) return { kind: rule.kind, title: `${meta.prefix} · ${focus}` };
    return { kind: rule.kind, title: meta.fallback };
  }

  // 3. Check literal `/command ...` display prompts saved directly as session titles.
  const slashMatch = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (slashMatch) {
    const kind = SLASH_CMD_TO_KIND[slashMatch[1].toLowerCase()];
    if (kind) {
      const rest = (slashMatch[2] ?? "").trim();
      return { kind, title: rest || SLASH_TITLE_DEFAULTS[kind].fallback };
    }
  }

  return { kind: null, title: trimmed };
}

export function LucianSlashPopover({
  open,
  listboxId,
  items,
  activeIndex,
  query = "",
  disabledIds,
  onHoverIndex,
  onPick,
}: {
  open: boolean;
  listboxId: string;
  items: SlashCommandDef[];
  activeIndex: number;
  query?: string;
  disabledIds?: readonly SlashCommandId[];
  onHoverIndex: (idx: number) => void;
  onPick: (cmd: SlashCommandDef) => void;
}) {
  const safeIdx = items.length > 0 ? Math.min(Math.max(activeIndex, 0), items.length - 1) : 0;
  const scrollRef = useRef<HTMLDivElement>(null);
  const disabledSet = new Set(disabledIds ?? []);

  useEffect(() => {
    if (!open || items.length === 0) return;
    const activeEl = scrollRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (activeEl && typeof activeEl.scrollIntoView === "function") {
      activeEl.scrollIntoView({ block: "nearest" });
    }
  }, [open, safeIdx, items.length]);

  const sections = SLASH_GROUP_META
    .map((meta) => ({
      ...meta,
      entries: items
        .map((item, idx) => ({ item, idx }))
        .filter((entry) => entry.item.group === meta.id),
    }))
    .filter((section) => section.entries.length > 0);

  return (
    <div
      className={`ux u451-pop u451-slash-pop ${open ? "is-open" : ""}`}
      data-testid="lucian-slash-popover"
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div ref={scrollRef} className="u451-scroll u451-slash-scroll">
        {items.length > 0 ? (
          <div className="u451-lb" id={listboxId} role="listbox" aria-label="Slash commands">
            {sections.map((section) => (
              <div key={section.id} className="u451-group" role="group" aria-label={section.label}>
                <div className="u451-group-hd">{section.label}</div>
                {section.entries.map(({ item, idx }) => {
                  const isSelected = idx === safeIdx;
                  const isDisabled = disabledSet.has(item.id);
                  const Icon = SLASH_COMMAND_ICONS[item.id];
                  const showBadge = Boolean(item.instant && !isDisabled) || (isDisabled && item.id === "save");
                  const badgeLabel = isDisabled && item.id === "save" ? "No reply yet" : item.badge;
                  return (
                    <div
                      key={item.id}
                      id={`${listboxId}-opt-${idx}`}
                      role="option"
                      aria-selected={isSelected}
                      aria-disabled={isDisabled || undefined}
                      className={`u451-o u451-slash-o ${isDisabled ? "is-disabled" : ""}`}
                      onPointerMove={() => {
                        if (idx !== activeIndex) onHoverIndex(idx);
                      }}
                      onClick={() => {
                        if (!isDisabled) onPick(item);
                      }}
                    >
                      <span className="u451-ico u451-slash-ico" aria-hidden="true">
                        <Icon size={15} strokeWidth={1.65} />
                      </span>
                      <span className="u451-slash-meta">
                        <span className="u451-slash-head">
                          <code className="u451-slash-cmd">{item.command}</code>
                          <span className="u451-slash-title">{item.label}</span>
                        </span>
                        <span className="u451-slash-desc">{item.description}</span>
                      </span>
                      {showBadge && (
                        <span className={`u451-rl u451-badge ${item.instant && !isDisabled ? "is-instant" : ""}`}>
                          {badgeLabel}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        ) : (
          <div className="u451-empty" data-testid="slash-empty-state" role="status">
            <strong>No matching commands{query ? ` for "/${query}"` : ""}</strong>
            <span>Try <code>/research</code> · <code>/council</code> · <code>/ui</code> · <code>/widget</code> · <code>/recap</code></span>
          </div>
        )}
      </div>
      <div className="u451-ft" aria-hidden="true">
        <span><kbd>↑↓</kbd> move</span>
        <span><kbd>↵</kbd> / <kbd>Tab</kbd> pick</span>
        <span><kbd>Esc</kbd> close</span>
      </div>
      <p className="u451-live" role="status">
        {open ? (items.length > 0 ? `${items.length} commands` : "No matching commands") : ""}
      </p>
    </div>
  );
}

export function LucianSlashChip({
  command,
  onRemove,
}: {
  command: SlashCommandDef | null;
  onRemove: () => void;
}) {
  if (!command) return null;
  return (
    <span
      className="ux u451-m u451-slash-chip is-pop"
      data-testid="active-slash-chip"
      title={command.description}
    >
      <code className="u451-slash-chip-cmd">{command.command}</code>
      <button
        type="button"
        className="u451-m-rm"
        aria-label={`Remove command ${command.command}`}
        onClick={onRemove}
      >
        ×
      </button>
    </span>
  );
}

export function LucianSlashTriggerButton({
  onClick,
  disabled = false,
  expanded = false,
}: {
  onClick: () => void;
  disabled?: boolean;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      className="ux u451-at"
      aria-label="Slash commands"
      aria-haspopup="listbox"
      aria-expanded={expanded}
      title="Slash commands (/research, /council, /ui, /widget, /routine, /recap, /coach, /clip, /prep, /cite, /tasks, /draft, /schedule, /save, /new)"
      disabled={disabled}
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      <SquareSlash size={15} strokeWidth={1.65} aria-hidden="true" />
    </button>
  );
}
