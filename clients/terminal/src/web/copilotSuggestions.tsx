"use client";
/** copilotSuggestions — Context-aware static follow-up suggestions wired to CopilotKit v2's
 *  `useConfigureSuggestions` + `useSuggestions` hooks (zero extra LLM calls, keeps `EmptyAdapter`). */
import { useEffect, useMemo } from "react";
import { useConfigureSuggestions, useSuggestions } from "@copilotkit/react-core/v2/headless";
import type { ToolStepRecord, ToolUiPayload } from "../surfaces/chatMeta";
import { WebIcon } from "./Icons";
import { hasReadyTinaAgent, useOptionalCopilotKit } from "./TinaCopilotProvider";
import styles from "./ToolResultCards.module.css";

export interface TinaFollowUpSuggestion {
  title: string;
  message: string;
}

const FOLLOWUP_STRIP_RE = /[\x00-\x1f\x7f\u0085\u2028\u2029"`'\\]+/g;

function cleanFollowUpText(raw: string, maxLen = 80): string {
  return raw
    .replace(FOLLOWUP_STRIP_RE, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\/+/, "")
    .slice(0, maxLen)
    .trim();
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
      for (let j = msg.toolSteps.length - 1; j >= 0; j -= 1) {
        const step = msg.toolSteps[j];
        if (step && step.status !== "error" && step.data) {
          return step.data;
        }
      }
    }
    return null;
  }
  return null;
}

/** Deterministic follow-up pills derived from the latest GenUI card (zero LLM calls). */
export function buildFollowUpSuggestions(opts: {
  lastPayload: ToolUiPayload | null;
  isReadOnly?: boolean;
}): TinaFollowUpSuggestion[] {
  const { lastPayload, isReadOnly = false } = opts;
  if (!lastPayload) return [];

  switch (lastPayload.kind) {
    case "meeting_list": {
      const out: TinaFollowUpSuggestion[] = [];
      const first = lastPayload.items[0];
      if (first) {
        out.push({
          title: `Summarize #${first.meeting_id}`,
          message: `Summarize meeting #${first.meeting_id} with key decisions and action items.`,
        });
      }
      out.push({ title: "Show open tasks", message: "List my open tasks." });
      out.push({ title: "Open Meetings", message: "Open the Meetings view." });
      return out.slice(0, 3);
    }
    case "meeting_action_items": {
      const out: TinaFollowUpSuggestion[] = [];
      if (!isReadOnly && (!lastPayload.shared || Boolean(lastPayload.workspace_id))) {
        out.push({
          title: "Preview task sync",
          message: `Preview syncing action items from meeting #${lastPayload.meeting_id} as tasks.`,
        });
      }
      out.push({ title: "Show open tasks", message: "List my open tasks." });
      out.push({ title: "Open Tasks", message: "Open the Tasks view." });
      return out.slice(0, 3);
    }
    case "meeting_sync_result":
      return [
        { title: "Show open tasks", message: "List my open tasks." },
        { title: "Open Tasks", message: "Open the Tasks view." },
      ];
    case "task_list":
    case "task_mutation":
      return [
        { title: "Show overdue tasks", message: "List my overdue tasks." },
        { title: "Open Tasks", message: "Open the Tasks view." },
      ];
    case "entity_list": {
      const out: TinaFollowUpSuggestion[] = [];
      const first = lastPayload.items[0];
      const safeTitle = first ? cleanFollowUpText(first.title, 80) : "";
      if (safeTitle) {
        const shortTitle = safeTitle.length > 26 ? `${safeTitle.slice(0, 25)}…` : safeTitle;
        out.push({
          title: `Backlinks · ${shortTitle}`,
          message: `Show backlinks referencing ${safeTitle}.`,
        });
      }
      out.push({ title: "Open Knowledge Hub", message: "Open Knowledge Hub." });
      return out.slice(0, 3);
    }
    case "backlink_list": {
      const safeTarget = cleanFollowUpText(lastPayload.target, 80);
      return [
        ...(safeTarget
          ? [
              {
                title: "List related entities",
                message: `List Knowledge entities related to ${safeTarget}.`,
              },
            ]
          : []),
        { title: "Open Knowledge Hub", message: "Open Knowledge Hub." },
      ];
    }
    case "transcript_window":
      return [
        {
          title: `Summary for #${lastPayload.meeting_id}`,
          message: `Get the summary and action items for meeting #${lastPayload.meeting_id}.`,
        },
        { title: "Show open tasks", message: "List my open tasks." },
      ];
    case "transcript_hits": {
      const out: TinaFollowUpSuggestion[] = [];
      const firstMid = lastPayload.hits[0]?.meeting_id;
      if (firstMid) {
        out.push({
          title: `Summary for #${firstMid}`,
          message: `Get the summary and action items for meeting #${firstMid}.`,
        });
      }
      out.push({ title: "Show open tasks", message: "List my open tasks." });
      return out.slice(0, 3);
    }
    case "ui_navigation":
    default:
      return [];
  }
}

export type FollowUpBarVariant = "default" | "ask" | "dock" | "expanded";

function suggestionBarClassName(variant: FollowUpBarVariant): string {
  if (variant === "ask") return `${styles.suggestionBar} ${styles.suggestionBarAsk}`;
  if (variant === "dock") return `${styles.suggestionBar} ${styles.suggestionBarDock}`;
  if (variant === "expanded") return `${styles.suggestionBar} ${styles.suggestionBarExpanded}`;
  return styles.suggestionBar;
}

function CopilotBackedFollowUpBar({
  suggestions,
  disabled,
  variant,
  onSelect,
}: {
  suggestions: TinaFollowUpSuggestion[];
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
    <div className={suggestionBarClassName(variant)} role="group" aria-label="Suggested follow-ups">
      {effective.slice(0, 3).map((item) => (
        <button
          key={`${item.title}:${item.message}`}
          type="button"
          className={styles.suggestionPill}
          disabled={disabled}
          onClick={() => onSelect(item.message)}
        >
          <span className={styles.suggestionIcon} aria-hidden="true">
            <WebIcon name="sparkleSmall" size={12} />
          </span>
          <span className={styles.truncate}>{item.title}</span>
        </button>
      ))}
    </div>
  );
}

/** Compact contextual follow-up pill bar backed by CopilotKit v2's suggestion engine when enabled,
 *  and falling back cleanly to static local pills when rendered outside `TinaCopilotProvider`.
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
  messages: ReadonlyArray<{ role: string; toolSteps?: ToolStepRecord[] }>;
  active?: boolean;
  disabled?: boolean;
  isReadOnly?: boolean;
  variant?: FollowUpBarVariant;
  onSelect: (message: string) => void;
}) {
  const ctx = useOptionalCopilotKit();
  const lastPayload = useMemo(() => extractLastToolUiPayload(messages), [messages]);
  const suggestions = useMemo(
    () => buildFollowUpSuggestions({ lastPayload, isReadOnly }),
    [lastPayload, isReadOnly],
  );
  if (!active || disabled || suggestions.length === 0) return null;
  if (ctx) {
    return (
      <CopilotBackedFollowUpBar
        suggestions={suggestions}
        disabled={disabled}
        variant={variant}
        onSelect={onSelect}
      />
    );
  }
  return (
    <div className={suggestionBarClassName(variant)} role="group" aria-label="Suggested follow-ups">
      {suggestions.slice(0, 3).map((item) => (
        <button
          key={`${item.title}:${item.message}`}
          type="button"
          className={styles.suggestionPill}
          disabled={disabled}
          onClick={() => onSelect(item.message)}
        >
          <span className={styles.suggestionIcon} aria-hidden="true">
            <WebIcon name="sparkleSmall" size={12} />
          </span>
          <span className={styles.truncate}>{item.title}</span>
        </button>
      ))}
    </div>
  );
}
