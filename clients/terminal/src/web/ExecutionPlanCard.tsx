"use client";
/** ExecutionPlanCard — Structured multi-step plan tracker for /research, /prep, /recap,
 *  /draft, and /tasks turns, deriving live step progress from actual tool/stream events. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { WebIcon } from "./Icons";
import { normalizeAgentToolName } from "./AgentActivitySteps";
import type { ToolStepRecord } from "../surfaces/chatMeta";
import styles from "./ExecutionPlanCard.module.css";

export type PlanStepStatus = "pending" | "running" | "done" | "error";

export interface ExecutionPlanStep {
  id: string;
  label: string;
  status: PlanStepStatus;
}

export interface ExecutionPlanModel {
  title: string;
  command: string;
  steps: ExecutionPlanStep[];
}

const SEARCH_TOOLS = new Set(["search_wiki", "list_wiki", "list_entities", "get_backlinks", "reach_web_search", "reach_github_search", "WebSearch", "Grep", "Glob", "list_tasks", "list_meetings", "search_transcript", "agent_planner", "agent_internal_gatherer", "agent_public_gatherer", "agent_architect_agent", "consult_wiki_researcher", "consult_meeting_analyst", "consult_web_researcher"]);
const READ_TOOLS = new Set(["read_wiki", "reach_web_read", "reach_github_read", "WebFetch", "Read", "get_meeting_summary", "get_transcript_window", "agent_citation_verifier", "agent_product_agent", "agent_critic_agent", "swarm_handoff"]);
const WRITE_TOOLS = new Set(["create_wiki", "update_wiki", "patch_wiki", "move_wiki", "delete_wiki", "create_task", "update_task", "sync_meeting_tasks", "Write", "Edit", "FileChange", "agent_note_writer"]);

export interface DerivePlanInput {
  userPrompt?: string;
  research?: boolean;
  toolSteps?: ToolStepRecord[];
  ops?: string[];
  hasThinking?: boolean;
  hasAnswerText?: boolean;
  hasCommit?: boolean;
  streaming?: boolean;
  hasError?: boolean;
  stopped?: boolean;
}

const STEP_STATUS_LABEL: Record<PlanStepStatus, string> = {
  done: "completed",
  running: "in progress",
  error: "failed",
  pending: "pending",
};

/** Detect whether a turn belongs to a structured multi-step workflow and compute live step statuses. */
export function deriveExecutionPlan(input: DerivePlanInput): ExecutionPlanModel | null {
  const prompt = (input.userPrompt ?? "").trim();
  const cmdMatch = /^\/(research|council|prep|recap|draft|tasks)\b/i.exec(prompt);
  const cmd = input.research ? "research" : cmdMatch?.[1]?.toLowerCase() ?? null;
  if (!cmd) return null;

  const toolNames = [
    ...(input.toolSteps?.map((s) => normalizeAgentToolName(s.tool)) ?? []),
    ...(input.ops?.map((o) => normalizeAgentToolName(o)) ?? []),
  ];
  const anySearch = toolNames.some((t) => SEARCH_TOOLS.has(t));
  const anyRead = toolNames.some((t) => READ_TOOLS.has(t));
  const anyWrite = toolNames.some((t) => WRITE_TOOLS.has(t));
  const runningTool = input.toolSteps?.find((s) => s.status === "running");
  const runningNorm = runningTool ? normalizeAgentToolName(runningTool.tool) : null;
  const erroredTool = input.toolSteps?.some((s) => s.status === "error") ?? false;
  const done = !input.streaming;
  const stopped = Boolean(input.stopped);
  const completedCleanly = done && !input.hasError && !stopped;
  const hasAnswer = Boolean(input.hasAnswerText);
  const hasCommit = Boolean(input.hasCommit) || (anyWrite && completedCleanly);

  if (cmd === "research") {
    const s1: PlanStepStatus =
      runningNorm && SEARCH_TOOLS.has(runningNorm)
        ? "running"
        : anySearch || anyRead || hasAnswer || completedCleanly
          ? "done"
          : input.streaming
            ? "running"
            : "pending";
    const s2: PlanStepStatus =
      runningNorm && READ_TOOLS.has(runningNorm)
        ? "running"
        : anyRead || hasAnswer || completedCleanly
          ? "done"
          : s1 === "done" && input.streaming
            ? "running"
            : "pending";
    const s3: PlanStepStatus =
      hasAnswer && done
        ? input.hasError
          ? "error"
          : stopped
            ? "pending"
            : "done"
        : hasAnswer && input.streaming
          ? "running"
          : s2 === "done" && input.streaming && !runningNorm
            ? "running"
            : input.hasError && done
              ? "error"
              : "pending";
    const s4: PlanStepStatus =
      runningNorm && WRITE_TOOLS.has(runningNorm)
        ? "running"
        : hasCommit && !stopped
          ? "done"
          : erroredTool && anyWrite
            ? "error"
            : completedCleanly && hasAnswer
              ? "done"
              : "pending";

    return {
      title: "Research plan",
      command: "/research",
      steps: [
        { id: "search", label: "Search Workspace & Web sources", status: s1 },
        { id: "verify", label: "Read & cross-check evidence", status: s2 },
        { id: "synthesize", label: "Synthesize cited findings", status: s3 },
        { id: "save", label: "Save or update Knowledge note", status: s4 },
      ],
    };
  }

  const templates: Record<string, { title: string; labels: [string, string, string] }> = {
    prep: {
      title: "Meeting brief plan",
      labels: [
        "Load meeting & schedule context",
        "Review linked Knowledge & history",
        "Compile agenda & key questions",
      ],
    },
    recap: {
      title: "Meeting recap plan",
      labels: [
        "Inspect transcript & meeting context",
        "Extract confirmed decisions & tasks",
        "Draft structured summary",
      ],
    },
    draft: {
      title: "Drafting plan",
      labels: [
        "Gather grounded workspace context",
        "Outline & write draft",
        "Finalize response or workspace file",
      ],
    },
    tasks: {
      title: "Tasks plan",
      labels: [
        "Scan meetings & workspace tasks",
        "Group priorities, owners & due dates",
        "Compile actionable task summary",
      ],
    },
    council: {
      title: "Council review plan",
      labels: [
        "Architect evaluates technical trade-offs",
        "Product aligns goals, meetings & tasks",
        "Critic audits risks & synthesizes verdict",
      ],
    },
  };

  const tpl = templates[cmd];
  if (!tpl) return null;

  const hasContext = anySearch || anyRead || Boolean(input.hasThinking) || hasAnswer || completedCleanly;
  const step1: PlanStepStatus =
    runningNorm && (SEARCH_TOOLS.has(runningNorm) || READ_TOOLS.has(runningNorm))
      ? "running"
      : hasContext
        ? "done"
        : input.streaming
          ? "running"
          : "pending";
  const step2: PlanStepStatus =
    hasCommit || (!stopped && hasAnswer) || completedCleanly
      ? "done"
      : step1 === "done" && input.streaming
        ? "running"
        : input.hasError && done
          ? "error"
          : "pending";
  const step3: PlanStepStatus =
    completedCleanly && (hasAnswer || hasCommit)
      ? "done"
      : done && input.hasError
        ? "error"
        : (hasAnswer || (runningNorm && WRITE_TOOLS.has(runningNorm))) && input.streaming
          ? "running"
          : "pending";

  return {
    title: tpl.title,
    command: `/${cmd}`,
    steps: [
      { id: "s1", label: tpl.labels[0], status: step1 },
      { id: "s2", label: tpl.labels[1], status: step2 },
      { id: "s3", label: tpl.labels[2], status: step3 },
    ],
  };
}

export interface ExecutionPlanCardProps extends DerivePlanInput {
  compact?: boolean;
}

export function ExecutionPlanCard({ compact = false, ...input }: ExecutionPlanCardProps) {
  const plan = useMemo(() => deriveExecutionPlan(input), [
    input.userPrompt,
    input.research,
    input.toolSteps,
    input.ops,
    input.hasThinking,
    input.hasAnswerText,
    input.hasCommit,
    input.streaming,
    input.hasError,
    input.stopped,
  ]);
  const [open, setOpen] = useState(Boolean(input.streaming));
  const userToggledRef = useRef(false);
  const prevStreamingRef = useRef(Boolean(input.streaming));
  const panelId = useId();

  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = Boolean(input.streaming);
    if (userToggledRef.current) return;
    if (input.streaming && !wasStreaming) setOpen(true);
    else if (!input.streaming && wasStreaming) setOpen(false);
  }, [input.streaming]);

  if (!plan) return null;

  const doneCount = plan.steps.filter((s) => s.status === "done").length;
  const pct = Math.round((doneCount / plan.steps.length) * 100);

  return (
    <div
      className={`${styles.card} ${compact ? styles.compact : ""}`}
      data-testid="execution-plan-card"
    >
      <button
        type="button"
        className={styles.header}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => {
          userToggledRef.current = true;
          setOpen((v) => !v);
        }}
      >
        <span className={styles.headerLeft}>
          <span className={styles.cmdBadge}>{plan.command}</span>
          <span className={styles.title}>{plan.title}</span>
        </span>
        <span className={styles.headerRight}>
          <span className={styles.progressText} aria-live="polite">
            {doneCount}/{plan.steps.length}
          </span>
          <span className={`${styles.chevron} ${open ? styles.chevronOpen : ""}`} aria-hidden="true">
            <WebIcon name="chevronDown" size={12} />
          </span>
        </span>
      </button>

      <div className={styles.barTrack} aria-hidden="true">
        <div className={styles.barFill} style={{ transform: `translateX(${pct - 100}%)` }} />
      </div>

      {open && (
        <ol id={panelId} className={styles.list} aria-label={plan.title}>
          {plan.steps.map((step) => (
            <li
              key={step.id}
              className={styles.item}
              data-status={step.status}
              aria-current={step.status === "running" ? "step" : undefined}
            >
              <span className={styles.marker} aria-hidden="true">
                {step.status === "done" ? (
                  <WebIcon name="check" size={11} />
                ) : step.status === "running" ? (
                  <span className={styles.spinner} />
                ) : step.status === "error" ? (
                  "!"
                ) : (
                  <span className={styles.dot} />
                )}
              </span>
              <span className={styles.stepLabel}>
                {step.label}
                <span className={styles.srOnly}> ({STEP_STATUS_LABEL[step.status]})</span>
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
