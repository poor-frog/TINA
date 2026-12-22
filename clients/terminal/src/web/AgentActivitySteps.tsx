"use client";
// Lucian UX/UI Prompt #454 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#454
/** AgentActivitySteps — Collapsible, human-friendly tool execution summary shared across
 *  Ask Tina, Meeting SidePanel, and Knowledge Copilot. Upgraded with Lucian #454 vertical
 *  task progression timeline, animated check marks, connecting progress rail, and live timer. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Brain, GitCommitHorizontal, Loader2 } from "lucide-react";
import { ThinkingOrb, type OrbState } from "thinking-orbs";
import type { ChatSource, ToolStepRecord } from "../surfaces/chatMeta";
import { WebIcon, type WebIconName } from "./Icons";
import { WebSearchTrail, extractWebSearchTrail } from "./WebSearchTrail";
import { deriveThinkingOrbState } from "./lucian/LucianThinkingText";
import styles from "./agentActivitySteps.module.css";

export interface ToolDescriptor {
  icon: WebIconName;
  active: string;
  done: string;
  pluralDone: (count: number) => string;
  kind: "read" | "write" | "web" | "tool";
}

export function normalizeAgentToolName(rawTool: string): string {
  const trimmed = rawTool.trim();
  const mcpMatch = /^mcp__(?:tina[-_](?:workspace|reach))__(.+)$/i.exec(trimmed);
  return mcpMatch ? mcpMatch[1] : trimmed;
}

export function describeAgentTool(rawTool: string): ToolDescriptor {
  const normalized = normalizeAgentToolName(rawTool);
  switch (normalized) {
    case "list_wiki":
    case "Glob":
      return {
        icon: "folder",
        active: "Browsing Knowledge library…",
        done: "Browsed Knowledge library",
        pluralDone: (n) => `Browsed Knowledge (${n})`,
        kind: "read",
      };
    case "search_wiki":
    case "Grep":
      return {
        icon: "search",
        active: "Searching Knowledge…",
        done: "Searched Knowledge",
        pluralDone: (n) => `Searched Knowledge (${n})`,
        kind: "read",
      };
    case "read_wiki":
    case "Read":
      return {
        icon: "bookOpen",
        active: "Reading page…",
        done: "Read page",
        pluralDone: (n) => `Read ${n} pages`,
        kind: "read",
      };
    case "list_entities":
      return {
        icon: "users",
        active: "Listing Knowledge entities…",
        done: "Listed Knowledge entities",
        pluralDone: (n) => `Listed entities (${n})`,
        kind: "read",
      };
    case "get_backlinks":
      return {
        icon: "link",
        active: "Finding linked references…",
        done: "Found linked references",
        pluralDone: (n) => `Checked backlinks (${n})`,
        kind: "read",
      };
    case "list_tasks":
      return {
        icon: "listChecks",
        active: "Checking tasks…",
        done: "Checked tasks",
        pluralDone: (n) => `Checked tasks (${n})`,
        kind: "read",
      };
    case "list_meetings":
      return {
        icon: "calendar",
        active: "Checking meetings…",
        done: "Checked meetings",
        pluralDone: (n) => `Checked meetings (${n})`,
        kind: "read",
      };
    case "list_upcoming_schedule":
      return {
        icon: "calendar",
        active: "Checking upcoming schedule…",
        done: "Checked upcoming schedule",
        pluralDone: (n) => `Checked schedule (${n})`,
        kind: "read",
      };
    case "list_routines":
      return {
        icon: "clock",
        active: "Checking scheduled routines…",
        done: "Checked scheduled routines",
        pluralDone: (n) => `Checked routines (${n})`,
        kind: "read",
      };
    case "create_routine":
      return {
        icon: "clock",
        active: "Scheduling routine…",
        done: "Scheduled routine",
        pluralDone: (n) => `Scheduled ${n} routines`,
        kind: "write",
      };
    case "update_routine":
      return {
        icon: "edit",
        active: "Updating routine…",
        done: "Updated routine",
        pluralDone: (n) => `Updated ${n} routines`,
        kind: "write",
      };
    case "delete_routine":
      return {
        icon: "trash",
        active: "Deleting routine…",
        done: "Deleted routine",
        pluralDone: (n) => `Deleted ${n} routines`,
        kind: "write",
      };
    case "get_meeting_summary":
      return {
        icon: "video",
        active: "Reading meeting summary…",
        done: "Read meeting summary",
        pluralDone: (n) => `Read ${n} meeting summaries`,
        kind: "read",
      };
    case "search_transcript":
      return {
        icon: "search",
        active: "Searching transcripts…",
        done: "Searched transcripts",
        pluralDone: (n) => `Searched transcripts (${n})`,
        kind: "read",
      };
    case "get_transcript_window":
      return {
        icon: "mic",
        active: "Reading transcript…",
        done: "Read transcript",
        pluralDone: (n) => `Read ${n} transcript excerpts`,
        kind: "read",
      };
    case "sync_meeting_tasks":
      return {
        icon: "refresh",
        active: "Syncing meeting tasks…",
        done: "Synced meeting tasks",
        pluralDone: (n) => `Synced meeting tasks (${n})`,
        kind: "write",
      };
    case "create_wiki":
    case "Write":
      return {
        icon: "plus",
        active: "Creating page…",
        done: "Created page",
        pluralDone: (n) => `Created ${n} pages`,
        kind: "write",
      };
    case "create_task":
      return {
        icon: "tasks",
        active: "Creating task…",
        done: "Created task",
        pluralDone: (n) => `Created ${n} tasks`,
        kind: "write",
      };
    case "update_wiki":
    case "patch_wiki":
    case "Edit":
    case "FileChange":
      return {
        icon: "edit",
        active: "Updating page…",
        done: "Updated page",
        pluralDone: (n) => `Updated ${n} pages`,
        kind: "write",
      };
    case "update_task":
      return {
        icon: "edit",
        active: "Updating task…",
        done: "Updated task",
        pluralDone: (n) => `Updated ${n} tasks`,
        kind: "write",
      };
    case "delete_wiki":
      return {
        icon: "trash",
        active: "Deleting page…",
        done: "Deleted page",
        pluralDone: (n) => `Deleted ${n} pages`,
        kind: "write",
      };
    case "move_wiki":
      return {
        icon: "folder",
        active: "Moving page…",
        done: "Moved page",
        pluralDone: (n) => `Moved ${n} pages`,
        kind: "write",
      };
    case "Bash":
    case "run_command":
    case "execute_command":
      return {
        icon: "terminal",
        active: "Running command…",
        done: "Ran command",
        pluralDone: (n) => `Ran ${n} commands`,
        kind: "tool",
      };
    case "calculate":
      return {
        icon: "chart",
        active: "Calculating…",
        done: "Calculated",
        pluralDone: (n) => `Calculations (${n})`,
        kind: "tool",
      };
    case "current_datetime":
      return {
        icon: "clock",
        active: "Checking date & time…",
        done: "Checked date & time",
        pluralDone: (n) => `Checked time (${n})`,
        kind: "tool",
      };
    case "open_ui":
      return {
        icon: "externalLink",
        active: "Preparing shortcut…",
        done: "Prepared shortcut",
        pluralDone: (n) => `Prepared shortcuts (${n})`,
        kind: "tool",
      };
    case "render_kpi":
      return {
        icon: "chart",
        active: "Building KPI summary…",
        done: "Built KPI summary",
        pluralDone: (n) => `Built ${n} KPI cards`,
        kind: "tool",
      };
    case "render_table":
      return {
        icon: "list",
        active: "Building comparison table…",
        done: "Built comparison table",
        pluralDone: (n) => `Built ${n} tables`,
        kind: "tool",
      };
    case "render_chart":
      return {
        icon: "chart",
        active: "Rendering chart…",
        done: "Rendered chart",
        pluralDone: (n) => `Rendered ${n} charts`,
        kind: "tool",
      };
    case "ask_user":
      return {
        icon: "info",
        active: "Waiting for your choice…",
        done: "Asked for clarification",
        pluralDone: (n) => `Asked ${n} questions`,
        kind: "tool",
      };
    case "reach_web_search":
    case "WebSearch":
      return {
        icon: "globeSearch",
        active: "Searching the web…",
        done: "Searched the web",
        pluralDone: (n) => `Web searches (${n})`,
        kind: "web",
      };
    case "reach_web_read":
    case "WebFetch":
      return {
        icon: "globe",
        active: "Reading web page…",
        done: "Read web page",
        pluralDone: (n) => `Read ${n} web pages`,
        kind: "web",
      };
    case "reach_github_search":
    case "reach_github_read":
      return {
        icon: "github",
        active: "Checking GitHub…",
        done: "Checked GitHub",
        pluralDone: (n) => `Checked GitHub (${n})`,
        kind: "web",
      };
    // Strands Phase 2 Multi-Agent specialists, Graph nodes, and Council Swarm handoffs
    case "consult_wiki_researcher":
      return {
        icon: "bookOpen",
        active: "Consulting Wiki Researcher…",
        done: "Consulted Wiki Researcher",
        pluralDone: (n) => `Consulted Wiki Researcher (${n})`,
        kind: "read",
      };
    case "consult_meeting_analyst":
      return {
        icon: "video",
        active: "Consulting Meeting Analyst…",
        done: "Consulted Meeting Analyst",
        pluralDone: (n) => `Consulted Meeting Analyst (${n})`,
        kind: "read",
      };
    case "consult_web_researcher":
      return {
        icon: "globeSearch",
        active: "Consulting Web Researcher…",
        done: "Consulted Web Researcher",
        pluralDone: (n) => `Consulted Web Researcher (${n})`,
        kind: "web",
      };
    case "agent_planner":
      return {
        icon: "layers",
        active: "Planning research queries…",
        done: "Planned research queries",
        pluralDone: (n) => `Planned research (${n})`,
        kind: "tool",
      };
    case "agent_internal_gatherer":
      return {
        icon: "folder",
        active: "Gathering workspace & meeting evidence…",
        done: "Gathered internal evidence",
        pluralDone: (n) => `Gathered internal evidence (${n})`,
        kind: "read",
      };
    case "agent_public_gatherer":
      return {
        icon: "globeSearch",
        active: "Gathering public web sources…",
        done: "Gathered public web sources",
        pluralDone: (n) => `Gathered public sources (${n})`,
        kind: "web",
      };
    case "agent_citation_verifier":
      return {
        icon: "shield",
        active: "Verifying citations & facts…",
        done: "Verified citations & facts",
        pluralDone: (n) => `Verified citations (${n})`,
        kind: "tool",
      };
    case "agent_note_writer":
      return {
        icon: "edit",
        active: "Writing verified research note…",
        done: "Wrote verified research note",
        pluralDone: (n) => `Wrote research notes (${n})`,
        kind: "write",
      };
    case "agent_architect_agent":
      return {
        icon: "cpu",
        active: "Architect analyzing technical options…",
        done: "Architect reviewed options",
        pluralDone: (n) => `Architect reviews (${n})`,
        kind: "read",
      };
    case "agent_product_agent":
      return {
        icon: "users",
        active: "Product reviewing goals & tasks…",
        done: "Product reviewed goals & tasks",
        pluralDone: (n) => `Product reviews (${n})`,
        kind: "read",
      };
    case "agent_critic_agent":
      return {
        icon: "shield",
        active: "Critic auditing risks & trade-offs…",
        done: "Critic synthesized council verdict",
        pluralDone: (n) => `Critic audits (${n})`,
        kind: "tool",
      };
    case "swarm_handoff":
      return {
        icon: "network",
        active: "Handing off between specialists…",
        done: "Handed off to next specialist",
        pluralDone: (n) => `Specialist handoffs (${n})`,
        kind: "tool",
      };
    default: {
      const pretty = rawTool
        .replace(/[_-]+/g, " ")
        .trim()
        .replace(/^\w/, (c) => c.toUpperCase());
      return {
        icon: "zap",
        active: `${pretty || "Running action"}…`,
        done: pretty || "Ran action",
        pluralDone: (n) => `${pretty || "Ran action"} (${n})`,
        kind: "tool",
      };
    }
  }
}

interface GroupedStep {
  tool: string;
  count: number;
  desc: ToolDescriptor;
}

const PREVIEW_ARG_KEYS = [
  "path",
  "file_path",
  "query",
  "q",
  "url",
  "pattern",
  "command",
  "title",
  "topic",
  "meeting_id",
  "speaker",
  "segment_id",
  "filename",
  "workspace",
];

function extractRawToolArgValue(args?: Record<string, unknown>): string {
  if (!args) return "";
  for (const key of PREVIEW_ARG_KEYS) {
    const val = args[key];
    if (key === "meeting_id") {
      if (typeof val === "number" && Number.isFinite(val)) return `#${val}`;
      if (typeof val === "string" && val.trim()) {
        const cleanId = val.trim();
        return cleanId.startsWith("#") ? cleanId : `#${cleanId}`;
      }
      continue;
    }
    if (typeof val === "string" && val.trim()) {
      return val.trim().replace(/\s+/g, " ");
    }
    if (typeof val === "number") return `${key}=${val}`;
  }
  const firstEntry = Object.entries(args).find(([, v]) => typeof v === "string" && v.trim());
  if (firstEntry) {
    return String(firstEntry[1]).trim().replace(/\s+/g, " ");
  }
  return "";
}

export function extractToolArgPreview(args?: Record<string, unknown>): string {
  const clean = extractRawToolArgValue(args);
  if (!clean) return "";
  return clean.length > 56 ? `${clean.slice(0, 55)}…` : clean;
}

function formatToolArgs(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

const WEB_TRAIL_TOOLS = new Set([
  "reach_web_search",
  "reach_web_read",
  "reach_github_search",
  "reach_github_read",
  "web_search",
  "web_fetch",
  "websearch",
  "webfetch",
  "consult_web_researcher",
  "agent_public_gatherer",
]);

interface InlineToolChip {
  stepKey: string;
  label: string;
  target?: string;
  tooltip: string;
  icon: WebIconName;
  status: "running" | "done" | "error";
  inspectable: boolean;
}

const MAX_INLINE_TOOL_CHIPS = 4;

export function AgentActivitySteps({
  ops,
  toolSteps,
  thinking,
  thinkingDurationSec,
  streaming = false,
  hasAnswerText = false,
  commit,
  sources,
  compact = false,
  subtleWhenDone = false,
  showRawToolNames = false,
}: {
  ops?: string[];
  toolSteps?: ToolStepRecord[];
  thinking?: string;
  thinkingDurationSec?: number;
  /** True while the turn SSE stream is still active. */
  streaming?: boolean;
  /** True once visible answer prose has begun streaming (allows auto-collapse when no tool is running). */
  hasAnswerText?: boolean;
  commit?: string;
  sources?: ChatSource[];
  compact?: boolean;
  /** Render a quieter single-line hairline row after streaming completes when an ExecutionPlanCard sits right above. */
  subtleWhenDone?: boolean;
  showRawToolNames?: boolean;
}) {
  const hasRunningTool = Boolean(streaming && toolSteps?.some((s) => s.status === "running"));
  const isActivelyWorking = streaming && (!hasAnswerText || hasRunningTool);

  const [expanded, setExpanded] = useState(isActivelyWorking);
  const [userToggled, setUserToggled] = useState(false);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});
  const [copiedThinking, setCopiedThinking] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [isLight, setIsLight] = useState<boolean>(
    () => typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light",
  );
  const startedAtRef = useRef<number>(Date.now());
  const prevActiveRef = useRef<boolean>(isActivelyWorking);
  const copyTimerRef = useRef<number | null>(null);
  const reasoningBodyRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  const trimmedThinking = (thinking ?? "").trim();
  const hasThinking = trimmedThinking.length > 0;
  const hasRichSteps = Boolean(toolSteps && toolSteps.length > 0);
  const webTrail = useMemo(
    () => extractWebSearchTrail(toolSteps, sources, isActivelyWorking),
    [toolSteps, sources, isActivelyWorking],
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncTheme = () => setIsLight(document.documentElement.getAttribute("data-theme") === "light");
    syncTheme();
    if (typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (isActivelyWorking && !prevActiveRef.current) {
      startedAtRef.current = Date.now();
      setElapsedSec(0);
      if (!userToggled) setExpanded(true);
    } else if (!isActivelyWorking && prevActiveRef.current) {
      setElapsedSec(Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000)));
      if (!userToggled) setExpanded(false);
    }
    prevActiveRef.current = isActivelyWorking;
  }, [isActivelyWorking, userToggled]);

  useEffect(() => {
    if (!isActivelyWorking) return;
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAtRef.current) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isActivelyWorking]);

  // Smoothly keep the live reasoning stream scrolled to the newest thought
  useEffect(() => {
    if (!isActivelyWorking || !expanded || !hasThinking) return;
    const el = reasoningBodyRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [trimmedThinking, isActivelyWorking, expanded, hasThinking]);

  const effectiveOps = useMemo<string[]>(() => {
    if (ops && ops.length > 0) return ops;
    if (toolSteps && toolSteps.length > 0) return toolSteps.map((s) => s.tool);
    return [];
  }, [ops, toolSteps]);

  const grouped = useMemo<GroupedStep[]>(() => {
    if (effectiveOps.length === 0) return [];
    const out: GroupedStep[] = [];
    for (const op of effectiveOps) {
      const prev = out[out.length - 1];
      if (prev && prev.tool === op) {
        prev.count += 1;
      } else {
        out.push({ tool: op, count: 1, desc: describeAgentTool(op) });
      }
    }
    return out;
  }, [effectiveOps]);

  const hasErrorStep = useMemo(
    () => Boolean(toolSteps?.some((s) => s.status === "error")),
    [toolSteps],
  );

  const activeRunningStep = useMemo(
    () => (streaming && toolSteps ? [...toolSteps].reverse().find((s) => s.status === "running") : undefined),
    [streaming, toolSteps],
  );

  if (!hasThinking && grouped.length === 0) return null;

  const totalSteps = hasRichSteps ? (toolSteps?.length ?? 0) : effectiveOps.length;
  const lastStep = grouped[grouped.length - 1];
  const displayDuration = thinkingDurationSec ?? (elapsedSec > 0 ? elapsedSec : undefined);

  const summaryParts = grouped.slice(0, 3).map((g) => (g.count > 1 ? g.desc.pluralDone(g.count) : g.desc.done));
  if (grouped.length > 3) summaryParts.push(`+${grouped.length - 3} more`);

  let summaryHeadline: string;
  let summaryMeta = "";
  if (isActivelyWorking) {
    if (activeRunningStep) {
      summaryHeadline = describeAgentTool(activeRunningStep.tool).active;
    } else if (hasThinking && totalSteps === 0) {
      summaryHeadline = "Thinking…";
    } else if (lastStep) {
      summaryHeadline = lastStep.desc.active;
    } else {
      summaryHeadline = "Thinking…";
    }
  } else if (hasThinking && totalSteps === 0) {
    summaryHeadline = displayDuration ? `Thought for ${displayDuration}s` : "Thought process";
  } else if (hasThinking && totalSteps > 0) {
    summaryHeadline = displayDuration ? `Thought for ${displayDuration}s` : "Thought";
    summaryMeta = `· ${totalSteps === 1 ? "1 step" : `${totalSteps} steps`}`;
  } else if (hasRichSteps && displayDuration) {
    summaryHeadline = `Worked for ${displayDuration}s`;
    summaryMeta = `· ${totalSteps === 1 ? "1 step" : `${totalSteps} steps`}`;
  } else {
    summaryHeadline = `${totalSteps === 1 ? "1 step" : `${totalSteps} steps`} · ${summaryParts.join(", ")}`;
  }

  const lastWebStepIdx = useMemo(() => {
    if (!toolSteps || toolSteps.length === 0) return -1;
    for (let i = toolSteps.length - 1; i >= 0; i -= 1) {
      if (WEB_TRAIL_TOOLS.has(normalizeAgentToolName(toolSteps[i].tool))) return i;
    }
    return -1;
  }, [toolSteps]);

  const useRichCoTLayout = hasThinking || hasRichSteps;

  const copyThinking = async () => {
    if (!trimmedThinking) return;
    try {
      await navigator.clipboard?.writeText(trimmedThinking);
      setCopiedThinking(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedThinking(false);
      }, 1600);
    } catch {
      /* ignore clipboard error */
    }
  };

  const toggleStepIo = (stepKey: string) => {
    setExpandedSteps((prev) => ({ ...prev, [stepKey]: !prev[stepKey] }));
  };

  const isSubtle = subtleWhenDone && !isActivelyWorking;

  const inlineChips = useMemo<{ visible: InlineToolChip[]; overflow: number }>(() => {
    if (!hasRichSteps || !toolSteps?.length || expanded || isSubtle) {
      return { visible: [], overflow: 0 };
    }
    const seen = new Set<string>();
    const all: InlineToolChip[] = [];
    toolSteps.forEach((step, idx) => {
      const norm = normalizeAgentToolName(step.tool);
      if (webTrail && WEB_TRAIL_TOOLS.has(norm)) return;
      const desc = describeAgentTool(step.tool);
      const rawArg = extractRawToolArgValue(step.args);
      const shortArg = rawArg.length > 26 ? `${rawArg.slice(0, 25)}…` : rawArg;
      const dedupeKey = `${norm}::${shortArg.toLowerCase()}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      const isRun = step.status === "running" && streaming;
      const status: InlineToolChip["status"] = isRun ? "running" : step.status === "error" ? "error" : "done";
      const label = isRun ? desc.active : desc.done;
      const summary = step.summary?.trim();
      const tooltipParts = [rawArg ? `${label}: ${rawArg}` : label, summary].filter(Boolean);
      const inspectable = Boolean((step.args && Object.keys(step.args).length > 0) || summary);
      all.push({
        stepKey: `${step.callId ?? step.tool}-${idx}`,
        label,
        ...(shortArg ? { target: shortArg } : {}),
        tooltip: tooltipParts.join(" — "),
        icon: desc.icon,
        status,
        inspectable,
      });
    });
    return {
      visible: all.slice(0, MAX_INLINE_TOOL_CHIPS),
      overflow: Math.max(0, all.length - MAX_INLINE_TOOL_CHIPS),
    };
  }, [expanded, hasRichSteps, isSubtle, streaming, toolSteps, webTrail]);

  const openChipStep = (chip: InlineToolChip) => {
    setUserToggled(true);
    setExpanded(true);
    if (chip.inspectable) {
      setExpandedSteps((prev) => ({ ...prev, [chip.stepKey]: true }));
    }
  };

  return (
    <div
      className={`${styles.root} ${compact ? styles.compact : ""} ${isSubtle ? styles.subtle : ""} ${isActivelyWorking ? styles.streaming : styles.done}`.trim()}
      data-testid="agent-activity-steps"
      data-done={!isActivelyWorking ? "true" : undefined}
      data-subtle={isSubtle ? "true" : undefined}
    >
      <button
        type="button"
        className={styles.trigger}
        aria-expanded={expanded}
        aria-controls={expanded ? panelId : undefined}
        onClick={() => {
          setUserToggled(true);
          setExpanded((v) => !v);
        }}
      >
        <span
          className={`${styles.leadIcon} ${
            isActivelyWorking
              ? styles.leadIconLive
              : hasErrorStep
                ? styles.leadIconError
                : styles.leadIconDone
          }`}
          aria-hidden="true"
        >
          {(() => {
            const activeOrbState: OrbState = isActivelyWorking
              ? deriveThinkingOrbState(summaryHeadline)
              : "breathing";
            const orbTheme = isLight ? "light" : "dark";
            return (
              <ThinkingOrb
                className={styles.leadOrb}
                state={activeOrbState}
                size={20}
                theme={orbTheme}
                paused={!isActivelyWorking}
                aria-hidden="true"
                data-testid="activity-thinking-orb"
                data-orb-state={activeOrbState}
                data-orb-theme={orbTheme}
                data-paused={!isActivelyWorking ? "true" : "false"}
              />
            );
          })()}
        </span>
        <span className={`${styles.summary} ${isActivelyWorking ? styles.summaryShimmer : ""}`}>
          <span className={styles.summaryHeadline}>{summaryHeadline}</span>
          {summaryMeta && (
            <>
              {" "}
              <span className={styles.summaryMeta}>{summaryMeta}</span>
            </>
          )}
        </span>
        {isActivelyWorking && elapsedSec > 0 && <span className={styles.durationHint}>{elapsedSec}s</span>}
        {hasErrorStep && (
          <span className={styles.errorPill} title="One or more tool calls reported an error">
            <span className={styles.srOnly}>(error in tool step)</span>
          </span>
        )}
        <span className={`${styles.chevron} ${expanded ? styles.chevronOpen : ""}`} aria-hidden="true">
          <WebIcon name="chevronDown" size={12} />
        </span>
      </button>

      {!expanded && webTrail && (
        <div className={styles.collapsedWebTrail}>
          <WebSearchTrail trail={webTrail} embedded />
        </div>
      )}

      {inlineChips.visible.length > 0 && (
        <div className={styles.chipRow} data-testid="agent-tool-chips" role="group" aria-label="Tools used">
          {inlineChips.visible.map((chip) => (
            <button
              key={chip.stepKey}
              type="button"
              className={`${styles.toolChip} ${
                chip.status === "running"
                  ? styles.toolChipRun
                  : chip.status === "error"
                    ? styles.toolChipErr
                    : ""
              }`.trim()}
              title={chip.tooltip}
              onClick={() => openChipStep(chip)}
            >
              <span className={styles.toolChipIcon} aria-hidden="true">
                {chip.status === "running" ? (
                  <Loader2 size={11} strokeWidth={1.9} className={styles.toolChipSpin} aria-hidden="true" />
                ) : (
                  <WebIcon name={chip.icon} size={11} />
                )}
              </span>
              <span className={styles.toolChipLabel}>{chip.label}</span>
              {chip.target && <span className={styles.toolChipTarget}>{chip.target}</span>}
            </button>
          ))}
          {inlineChips.overflow > 0 && (
            <button
              type="button"
              className={`${styles.toolChip} ${styles.toolChipMore}`}
              onClick={() => {
                setUserToggled(true);
                setExpanded(true);
              }}
            >
              +{inlineChips.overflow} more
            </button>
          )}
        </div>
      )}

      {expanded && useRichCoTLayout && (
        <div id={panelId} className={styles.cotPanel} data-testid="chain-of-thought-panel">
          <ol className={styles.toolList} aria-label="Agent tool activity" aria-live={isActivelyWorking ? "polite" : "off"}>
            {hasThinking && (
              <li className={styles.toolItem} data-kind="think" data-testid="cot-reasoning">
                <div className={styles.thinkNodeRow}>
                  <span className={`${styles.stepNode} ${styles.stepNodeThink}`} aria-hidden="true">
                    <Brain size={12} strokeWidth={1.7} />
                  </span>
                  <div className={styles.thinkContent}>
                    <div className={styles.reasoningHead}>
                      <span className={styles.reasoningTitle}>
                        {isActivelyWorking && !activeRunningStep ? "Reasoning…" : "Reasoning"}
                      </span>
                      <button
                        type="button"
                        className={styles.reasoningCopy}
                        aria-label={copiedThinking ? "Copied reasoning" : "Copy reasoning"}
                        onClick={() => void copyThinking()}
                      >
                        <WebIcon name={copiedThinking ? "check" : "copy"} size={11} />
                        <span>{copiedThinking ? "Copied" : "Copy"}</span>
                      </button>
                    </div>
                    <div ref={reasoningBodyRef} className={styles.reasoningBody}>
                      {trimmedThinking}
                    </div>
                  </div>
                </div>
              </li>
            )}

            {hasRichSteps
              ? (toolSteps ?? []).map((step, idx) => {
                  const desc = describeAgentTool(step.tool);
                  const stepKey = `${step.callId ?? step.tool}-${idx}`;
                  const drawerId = `${panelId}-io-${idx}`;
                  const isRun = step.status === "running" && streaming;
                  const isErr = step.status === "error";
                  const hasArgs = Boolean(step.args && Object.keys(step.args).length > 0);
                  const hasSummary = Boolean(step.summary && step.summary.trim());
                  const inspectable = hasArgs || hasSummary;
                  const ioOpen = Boolean(expandedSteps[stepKey]);
                  const rawArgFull = extractRawToolArgValue(step.args);
                  const argPreview = rawArgFull.length > 56 ? `${rawArgFull.slice(0, 55)}…` : rawArgFull;
                  const title = isRun ? desc.active : desc.done;
                  const attachWebTrailHere = Boolean(webTrail && idx === lastWebStepIdx);

                  const inner = (
                    <>
                      <span
                        className={`${styles.stepNode} ${
                          isRun ? styles.stepNodeRun : isErr ? styles.stepNodeErr : ""
                        }`.trim()}
                        data-kind={desc.kind}
                        aria-hidden="true"
                      >
                        {isRun ? (
                          <Loader2 size={12} strokeWidth={1.9} className={styles.nodeSpin} />
                        ) : isErr ? (
                          <WebIcon name="close" size={11} />
                        ) : (
                          <WebIcon name={desc.icon} size={12} />
                        )}
                      </span>
                      <span
                        className={`${styles.toolTitle} ${
                          isRun ? styles.toolTitleRun : isErr ? styles.toolTitleError : ""
                        }`}
                      >
                        {title}
                      </span>
                      {argPreview ? (
                        <>
                          {" "}
                          <span className={styles.toolPreview} title={rawArgFull}>
                            {argPreview}
                          </span>
                        </>
                      ) : (
                        <span className={styles.toolSpacer} />
                      )}
                      {showRawToolNames && <code className={styles.rawCode}>{step.tool}</code>}
                      {inspectable && (
                        <span
                          className={`${styles.toolChevron} ${ioOpen ? styles.toolChevronOpen : ""}`}
                          aria-hidden="true"
                        >
                          <WebIcon name="chevronDown" size={11} />
                        </span>
                      )}
                    </>
                  );

                  return (
                    <li
                      key={stepKey}
                      className={styles.toolItem}
                      data-kind={desc.kind}
                      data-status={isRun ? "running" : step.status}
                    >
                      {inspectable ? (
                        <button
                          type="button"
                          className={styles.toolRowBtn}
                          aria-expanded={ioOpen}
                          aria-controls={ioOpen ? drawerId : undefined}
                          onClick={() => toggleStepIo(stepKey)}
                        >
                          {inner}
                        </button>
                      ) : (
                        <div className={styles.toolRow}>{inner}</div>
                      )}

                      {attachWebTrailHere && webTrail && (
                        <div className={styles.stepEmbeddedTrail}>
                          <WebSearchTrail trail={webTrail} embedded />
                        </div>
                      )}

                      {inspectable && ioOpen && (
                        <div id={drawerId} className={styles.ioDrawer} data-testid="tool-io-drawer">
                          {hasArgs && step.args && (
                            <div className={styles.ioSection}>
                              <div className={styles.ioLabel}>
                                <span>Input</span>
                                <code>{step.tool}</code>
                              </div>
                              <pre className={styles.ioPre}>{formatToolArgs(step.args)}</pre>
                            </div>
                          )}
                          {hasSummary && step.summary && (
                            <div className={styles.ioSection}>
                              <div className={styles.ioLabel}>
                                <span>Output</span>
                                <span className={isErr ? styles.ioStatusErr : styles.ioStatusOk}>
                                  {isErr ? "Error" : "Completed"}
                                </span>
                              </div>
                              <pre className={`${styles.ioPre} ${isErr ? styles.ioOutputErr : ""}`}>
                                {step.summary}
                              </pre>
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })
              : grouped.map((step, idx) => {
                  const isActiveStep = isActivelyWorking && idx === grouped.length - 1;
                  const label = isActiveStep
                    ? step.desc.active
                    : step.count > 1
                      ? step.desc.pluralDone(step.count)
                      : step.desc.done;
                  return (
                    <li key={`${step.tool}-${idx}`} className={styles.toolItem} data-kind={step.desc.kind}>
                      <div className={styles.toolRow}>
                        <span
                          className={`${styles.stepNode} ${isActiveStep ? styles.stepNodeRun : ""}`.trim()}
                          data-kind={step.desc.kind}
                          aria-hidden="true"
                        >
                          {isActiveStep ? (
                            <Loader2 size={12} strokeWidth={1.9} className={styles.nodeSpin} />
                          ) : (
                            <WebIcon name={step.desc.icon} size={12} />
                          )}
                        </span>
                        <span className={`${styles.toolTitle} ${isActiveStep ? styles.toolTitleRun : ""}`}>
                          {label}
                        </span>
                        <span className={styles.toolSpacer} />
                        {(showRawToolNames || step.count > 1) && (
                          <span className={styles.countPill}>
                            {showRawToolNames ? step.tool : `×${step.count}`}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}

            {webTrail && lastWebStepIdx < 0 && (
              <li className={styles.toolItem} data-kind="web">
                <div className={styles.stepEmbeddedTrail}>
                  <WebSearchTrail trail={webTrail} embedded />
                </div>
              </li>
            )}

            {commit && (
              <li className={styles.toolItem} data-kind="write">
                <div className={styles.toolRow}>
                  <span className={styles.stepNode} data-kind="write" aria-hidden="true">
                    <GitCommitHorizontal size={12} strokeWidth={1.7} />
                  </span>
                  <span className={styles.toolTitle}>Saved changes to workspace</span>
                  <span className={styles.toolSpacer} />
                  {showRawToolNames && <code className={styles.rawCode}>{commit.slice(0, 7)}</code>}
                </div>
              </li>
            )}
          </ol>
        </div>
      )}

      {expanded && !useRichCoTLayout && (
        <div id={panelId} className={styles.cotPanel}>
          <ol className={styles.toolList} aria-label="Agent tool activity" aria-live={isActivelyWorking ? "polite" : "off"}>
            {grouped.map((step, idx) => {
              const isActiveStep = isActivelyWorking && idx === grouped.length - 1;
              const label = isActiveStep
                ? step.desc.active
                : step.count > 1
                  ? step.desc.pluralDone(step.count)
                  : step.desc.done;
              return (
                <li
                  key={`${step.tool}-${idx}`}
                  className={styles.toolItem}
                  data-kind={step.desc.kind}
                  aria-current={isActiveStep ? "step" : undefined}
                >
                  <div className={styles.toolRow}>
                    <span
                      className={`${styles.stepNode} ${isActiveStep ? styles.stepNodeRun : ""}`.trim()}
                      data-kind={step.desc.kind}
                      aria-hidden="true"
                    >
                      {isActiveStep ? (
                        <Loader2 size={12} strokeWidth={1.9} className={styles.nodeSpin} />
                      ) : (
                        <WebIcon name={step.desc.icon} size={12} />
                      )}
                    </span>
                    <span className={`${styles.toolTitle} ${isActiveStep ? styles.toolTitleRun : ""}`}>
                      {label}
                    </span>
                    <span className={styles.toolSpacer} />
                    {(showRawToolNames || step.count > 1) && (
                      <span className={styles.countPill}>
                        {showRawToolNames ? step.tool : `×${step.count}`}
                      </span>
                    )}
                  </div>
                </li>
              );
            })}
            {commit && (
              <li className={styles.toolItem} data-kind="write">
                <div className={styles.toolRow}>
                  <span className={styles.stepNode} data-kind="write" aria-hidden="true">
                    <GitCommitHorizontal size={12} strokeWidth={1.7} />
                  </span>
                  <span className={styles.toolTitle}>Saved changes to workspace</span>
                  <span className={styles.toolSpacer} />
                  {showRawToolNames && <code className={styles.rawCode}>{commit.slice(0, 7)}</code>}
                </div>
              </li>
            )}
          </ol>
        </div>
      )}
    </div>
  );
}
