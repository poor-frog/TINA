"use client";
import { useEffect, useRef } from "react";
import { SquareSlash } from "lucide-react";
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
  | "prep"
  | "tasks"
  | "draft"
  | "cite"
  | "schedule"
  | "save"
  | "new";

export interface SlashCommandDef {
  id: SlashCommandId;
  command: `/${SlashCommandId}`;
  label: string;
  description: string;
  /** Text inserted into the composer when selected (instant commands run immediately). */
  insertTemplate: string;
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
    insertTemplate: "/research ",
    keywords: ["nghien cuu", "tim hieu", "web", "source", "save", "wiki"],
    badge: "AI",
  },
  {
    id: "council",
    command: "/council",
    label: "Multi-agent council review",
    description: "Debate trade-offs from Architect, Product, and Critic perspectives (read-only)",
    insertTemplate: "/council ",
    keywords: ["hoi dong", "phan bien", "debate", "tradeoff", "architect", "critic", "swarm"],
    badge: "Multi",
  },
  {
    id: "ui",
    command: "/ui",
    label: "Interactive UI view",
    description: "Compose a live interactive dashboard, tabs, timeline, or filterable table from your data",
    insertTemplate: "/ui ",
    keywords: ["dashboard", "interactive", "tuong tac", "truc quan", "tabs", "timeline", "bang", "bieu do", "openui"],
    badge: "UI",
  },
  {
    id: "widget",
    command: "/widget",
    label: "Interactive mini-app widget",
    description: "Build a live local calculator, timer, slider tool, or flashcard deck with @openuidev/intelligent-ui-library",
    insertTemplate: "/widget ",
    keywords: ["calculator", "may tinh", "timer", "dem nguoc", "pomodoro", "slider", "widget", "flashcard", "mini app"],
    badge: "App",
  },
  {
    id: "routine",
    command: "/routine",
    label: "Schedule recurring agent",
    description: "Schedule Tina to run automatically on a recurring cadence (e.g. weekdays at 9 AM)",
    insertTemplate: "/routine Every Monday at 9:00 AM, ",
    keywords: ["lich", "dinh ky", "auto", "cron", "schedule", "automation"],
    badge: "Auto",
  },
  {
    id: "recap",
    command: "/recap",
    label: "Meeting recap",
    description: "Summarize key takeaways, confirmed decisions, action items, and open questions",
    insertTemplate: "/recap ",
    keywords: ["tom tat", "summary", "bien ban", "minutes", "cuoc hop"],
    badge: "Meeting",
  },
  {
    id: "prep",
    command: "/prep",
    label: "Pre-meeting brief",
    description: "Prepare agenda, relevant context, and key questions before the meeting",
    insertTemplate: "/prep ",
    keywords: ["chuan bi", "brief", "agenda", "truoc hop"],
    badge: "Meeting",
  },
  {
    id: "tasks",
    command: "/tasks",
    label: "Action items & tasks",
    description: "Review or extract action items from this meeting and Knowledge",
    insertTemplate: "/tasks ",
    keywords: ["viec can lam", "action", "todo", "dau viec", "deadline"],
    badge: "Tasks",
  },
  {
    id: "draft",
    command: "/draft",
    label: "Draft email or doc",
    description: "Draft a follow-up email, report, or Knowledge page from meeting context",
    insertTemplate: "/draft ",
    keywords: ["soan", "email", "viet", "tai lieu", "follow up", "doc"],
    badge: "Write",
  },
  {
    id: "cite",
    command: "/cite",
    label: "Source-cited Wiki Q&A",
    description: "Ask with transcript citations, original audio playback, and Wiki save",
    insertTemplate: "/cite ",
    meetingOnly: true,
    keywords: ["trich dan", "nguon", "citation", "citations", "wiki", "audio", "bang chung"],
    badge: "Cited",
  },
  {
    id: "schedule",
    command: "/schedule",
    label: "Toggle today's schedule",
    description: "Toggle today's and upcoming meeting schedule context for this chat",
    insertTemplate: "/schedule",
    instant: true,
    keywords: ["lich hom nay", "calendar", "today", "sap toi"],
    badge: "Context",
  },
  {
    id: "save",
    command: "/save",
    label: "Save last reply to Knowledge",
    description: "Save Tina's latest reply as a Markdown page in Knowledge",
    insertTemplate: "/save",
    instant: true,
    keywords: ["luu", "export", "knowledge", "note", "markdown"],
    badge: "Action",
  },
  {
    id: "new",
    command: "/new",
    label: "New conversation",
    description: "Start a fresh conversation",
    insertTemplate: "/new",
    instant: true,
    keywords: ["moi", "clear", "reset", "chat moi"],
    badge: "Action",
  },
] as const;

export interface SlashMatch {
  anchor: number;
  query: string;
}

const SLASH_ROW_H = 44;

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
  return pool.filter((cmd) => {
    const cmdText = normalizeSearchText(cmd.id);
    const labelText = normalizeSearchText(cmd.label);
    const descText = normalizeSearchText(cmd.description);
    if (cmdText.startsWith(q) || cmdText.includes(q)) return true;
    if (labelText.includes(q) || descText.includes(q)) return true;
    return cmd.keywords.some((kw) => normalizeSearchText(kw).includes(q));
  });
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
        `Summarize ${scopeHint} in a clear structure covering: (1) Overview & main topics, ` +
        `(2) Confirmed decisions, (3) Action items (with owners & due dates if stated), ` +
        `and (4) Open questions / risks. Ground strictly in available evidence without speculation, ` +
        `and respond in the user's language.${extra}`,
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
        `Draft ${extra} (${targetHint}). Present it clearly so it is ready to send or save, ` +
        `and respond in the user's language.`,
    };
  }

  // Unknown `/...` command: pass through untouched so users can still send literal slash text.
  return { kind: "prompt", wirePrompt: trimmed, displayPrompt: trimmed, research: false };
}

export function LucianSlashPopover({
  open,
  listboxId,
  items,
  activeIndex,
  onHoverIndex,
  onPick,
}: {
  open: boolean;
  listboxId: string;
  items: SlashCommandDef[];
  activeIndex: number;
  onHoverIndex: (idx: number) => void;
  onPick: (cmd: SlashCommandDef) => void;
}) {
  const safeIdx = items.length > 0 ? Math.min(Math.max(activeIndex, 0), items.length - 1) : 0;
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open || items.length === 0) return;
    const box = popRef.current;
    if (!box) return;
    const rowTop = safeIdx * SLASH_ROW_H + 5;
    const rowBottom = rowTop + SLASH_ROW_H;
    const viewTop = box.scrollTop;
    const viewBottom = viewTop + box.clientHeight;
    if (box.clientHeight > 0) {
      if (rowTop < viewTop) {
        box.scrollTop = Math.max(0, rowTop - 5);
      } else if (rowBottom > viewBottom) {
        box.scrollTop = rowBottom - box.clientHeight + 5;
      }
    }
  }, [open, safeIdx, items.length]);

  return (
    <div
      ref={popRef}
      className={`ux u451-pop u451-slash-pop ${open && items.length > 0 ? "is-open" : ""}`}
      data-testid="lucian-slash-popover"
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      <div className="u451-lb" id={listboxId} role="listbox" aria-label="Slash commands">
        {items.length > 0 && (
          <i
            className="u451-pill u451-slash-pill"
            aria-hidden="true"
            style={{ "--u451-py": `${safeIdx * SLASH_ROW_H}px` } as React.CSSProperties}
          />
        )}
        {items.map((item, idx) => {
          const isSelected = idx === safeIdx;
          return (
            <div
              key={item.id}
              id={`${listboxId}-opt-${idx}`}
              role="option"
              aria-selected={isSelected}
              className="u451-o u451-slash-o"
              onPointerMove={() => {
                if (idx !== activeIndex) onHoverIndex(idx);
              }}
              onClick={() => onPick(item)}
            >
              <code className="u451-slash-cmd">{item.command}</code>
              <span className="u451-slash-meta">
                <span className="u451-slash-title">{item.label}</span>
                <span className="u451-slash-desc">{item.description}</span>
              </span>
              <span className="u451-rl">{item.badge}</span>
            </div>
          );
        })}
      </div>
      <p className="u451-live" role="status">
        {open ? `${items.length} commands` : ""}
      </p>
    </div>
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
      title="Slash commands (/ui, /research, /council, /routine, /recap, /prep, /tasks, /draft…)"
      disabled={disabled}
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      <SquareSlash size={15} strokeWidth={1.65} aria-hidden="true" />
    </button>
  );
}
