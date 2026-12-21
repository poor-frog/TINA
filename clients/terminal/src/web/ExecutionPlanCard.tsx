"use client";
/** ExecutionPlanCard — Structured multi-step Agent Progress & Multi-Agent specialist tracker
 *  for /research, /council, /prep, /recap, /draft, /tasks, and automatic multi-agent turns
 *  (upgraded with BoardUI Agent Progress roster rail & live elapsed timer). */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { WebIcon, type WebIconName } from "./Icons";
import { normalizeAgentToolName } from "./AgentActivitySteps";
import type { ToolStepRecord } from "../surfaces/chatMeta";
import styles from "./ExecutionPlanCard.module.css";

export type PlanStepStatus = "pending" | "running" | "done" | "error";

export interface ExecutionPlanStep {
  id: string;
  label: string;
  status: PlanStepStatus;
  agent?: string;
}

export interface MultiAgentSpecialist {
  id: string;
  label: string;
  icon: WebIconName;
  status: PlanStepStatus;
}

export interface ExecutionPlanModel {
  title: string;
  command: string;
  steps: ExecutionPlanStep[];
  specialists?: MultiAgentSpecialist[];
}

const SEARCH_TOOLS = new Set(["search_wiki", "list_wiki", "list_entities", "get_backlinks", "reach_web_search", "reach_github_search", "WebSearch", "Grep", "Glob", "list_tasks", "list_meetings", "search_transcript", "agent_planner", "agent_internal_gatherer", "agent_public_gatherer", "agent_architect_agent", "consult_wiki_researcher", "consult_meeting_analyst", "consult_web_researcher"]);
const READ_TOOLS = new Set(["read_wiki", "reach_web_read", "reach_github_read", "WebFetch", "Read", "get_meeting_summary", "get_transcript_window", "agent_citation_verifier", "agent_product_agent", "agent_critic_agent", "swarm_handoff"]);
const WRITE_TOOLS = new Set(["create_wiki", "update_wiki", "patch_wiki", "move_wiki", "delete_wiki", "create_task", "update_task", "sync_meeting_tasks", "Write", "Edit", "FileChange", "agent_note_writer"]);

const SPECIALIST_META: Record<string, { id: string; label: string; icon: WebIconName }> = {
  agent_planner: { id: "planner", label: "Planner", icon: "layers" },
  agent_internal_gatherer: { id: "wiki", label: "Wiki Researcher", icon: "bookOpen" },
  consult_wiki_researcher: { id: "wiki", label: "Wiki Researcher", icon: "bookOpen" },
  consult_meeting_analyst: { id: "meetings", label: "Meeting Analyst", icon: "video" },
  agent_public_gatherer: { id: "web", label: "Web Researcher", icon: "globe" },
  consult_web_researcher: { id: "web", label: "Web Researcher", icon: "globe" },
  agent_citation_verifier: { id: "verifier", label: "Citation Verifier", icon: "shield" },
  agent_note_writer: { id: "writer", label: "Note Writer", icon: "edit" },
  agent_architect_agent: { id: "architect", label: "Architect", icon: "cpu" },
  agent_product_agent: { id: "product", label: "Product", icon: "users" },
  agent_critic_agent: { id: "critic", label: "Critic", icon: "shield" },
};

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

function statusRank(status: PlanStepStatus): number {
  if (status === "running") return 3;
  if (status === "error") return 2;
  if (status === "done") return 1;
  return 0;
}

/** Extract deduplicated multi-agent specialist statuses from structured toolSteps. */
export function extractMultiAgentRoster(toolSteps?: ToolStepRecord[]): MultiAgentSpecialist[] {
  if (!toolSteps || toolSteps.length === 0) return [];
  const byId = new Map<string, MultiAgentSpecialist>();
  for (const step of toolSteps) {
    const norm = normalizeAgentToolName(step.tool);
    const meta = SPECIALIST_META[norm];
    if (!meta) continue;
    const mappedStatus: PlanStepStatus =
      step.status === "running" ? "running" : step.status === "error" ? "error" : "done";
    const existing = byId.get(meta.id);
    if (!existing) {
      byId.set(meta.id, {
        id: meta.id,
        label: meta.label,
        icon: meta.icon,
        status: mappedStatus,
      });
    } else if (statusRank(mappedStatus) >= statusRank(existing.status)) {
      existing.status = mappedStatus;
    }
  }
  return Array.from(byId.values());
}

function findSpecialistStepStatus(
  toolSteps: ToolStepRecord[] | undefined,
  toolName: string,
): PlanStepStatus | null {
  if (!toolSteps) return null;
  let best: PlanStepStatus | null = null;
  for (const step of toolSteps) {
    if (normalizeAgentToolName(step.tool) !== toolName) continue;
    const next: PlanStepStatus =
      step.status === "running" ? "running" : step.status === "error" ? "error" : "done";
    if (!best || statusRank(next) >= statusRank(best)) best = next;
  }
  return best;
}

function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Detect whether a turn belongs to a structured multi-step or multi-agent workflow and compute live step statuses. */
export function deriveExecutionPlan(input: DerivePlanInput): ExecutionPlanModel | null {
  const prompt = (input.userPrompt ?? "").trim();
  const cmdMatch = /^\/(research|council|prep|recap|draft|tasks)\b/i.exec(prompt);
  const cmd = input.research ? "research" : cmdMatch?.[1]?.toLowerCase() ?? null;
  const specialists = extractMultiAgentRoster(input.toolSteps);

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

  // Non-slash multi-agent turns surface an automatic Agent Progress card directly from specialist handoffs.
  if (!cmd) {
    if (specialists.length === 0) return null;
    const synthStatus: PlanStepStatus =
      hasAnswer && done
        ? input.hasError
          ? "error"
          : stopped
            ? "pending"
            : "done"
        : hasAnswer && input.streaming
          ? "running"
          : completedCleanly
            ? "done"
            : "pending";
    return {
      title: "Multi-agent progress",
      command: "Agents",
      specialists,
      steps: [
        ...specialists.map((sp) => ({
          id: `sp-${sp.id}`,
          label: `${sp.label} analysis`,
          status: sp.status,
          agent: sp.label,
        })),
        {
          id: "sp-synth",
          label: "Synthesize final answer",
          status: synthStatus,
        },
      ],
    };
  }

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
      specialists: specialists.length > 0 ? specialists : undefined,
      steps: [
        { id: "search", label: "Search Workspace & Web sources", status: s1, agent: "Planner & Gatherers" },
        { id: "verify", label: "Read & cross-check evidence", status: s2, agent: "Citation Verifier" },
        { id: "synthesize", label: "Synthesize cited findings", status: s3 },
        { id: "save", label: "Save or update Knowledge note", status: s4, agent: "Note Writer" },
      ],
    };
  }

  if (cmd === "council") {
    const archStatus = findSpecialistStepStatus(input.toolSteps, "agent_architect_agent");
    const prodStatus = findSpecialistStepStatus(input.toolSteps, "agent_product_agent");
    const critStatus = findSpecialistStepStatus(input.toolSteps, "agent_critic_agent");
    const hasCouncilSpecialists = Boolean(archStatus || prodStatus || critStatus);

    const step1: PlanStepStatus =
      archStatus ??
      (completedCleanly || hasAnswer ? "done" : input.streaming ? "running" : "pending");
    const step2: PlanStepStatus =
      prodStatus ??
      (completedCleanly || hasAnswer
        ? "done"
        : !hasCouncilSpecialists && step1 === "done" && input.streaming
          ? "running"
          : "pending");
    const step3: PlanStepStatus =
      critStatus ??
      (completedCleanly && (hasAnswer || hasCommit)
        ? "done"
        : done && input.hasError
          ? "error"
          : hasAnswer && input.streaming
            ? "running"
            : "pending");

    const councilRoster: MultiAgentSpecialist[] = [
      { id: "architect", label: "Architect", icon: "cpu", status: step1 },
      { id: "product", label: "Product", icon: "users", status: step2 },
      { id: "critic", label: "Critic", icon: "shield", status: step3 },
    ];

    return {
      title: "Council review plan",
      command: "/council",
      specialists: councilRoster,
      steps: [
        { id: "s1", label: "Architect evaluates technical trade-offs", status: step1, agent: "Architect" },
        { id: "s2", label: "Product aligns goals, meetings & tasks", status: step2, agent: "Product" },
        { id: "s3", label: "Critic audits risks & synthesizes verdict", status: step3, agent: "Critic" },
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
    specialists: specialists.length > 0 ? specialists : undefined,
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
  const [elapsedSec, setElapsedSec] = useState(0);
  const startedAtRef = useRef<number>(Date.now());
  const userToggledRef = useRef(false);
  const prevStreamingRef = useRef(Boolean(input.streaming));
  const panelId = useId();

  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    prevStreamingRef.current = Boolean(input.streaming);
    if (input.streaming && !wasStreaming) {
      startedAtRef.current = Date.now();
      setElapsedSec(0);
    } else if (!input.streaming && wasStreaming) {
      setElapsedSec(Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000)));
    }
    if (userToggledRef.current) return;
    if (input.streaming && !wasStreaming) setOpen(true);
    else if (!input.streaming && wasStreaming) setOpen(false);
  }, [input.streaming]);

  useEffect(() => {
    if (!input.streaming) return;
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - startedAtRef.current) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [input.streaming]);

  if (!plan) return null;

  const doneCount = plan.steps.filter((s) => s.status === "done").length;
  const pct = Math.round((doneCount / plan.steps.length) * 100);

  return (
    <div
      className={`${styles.card} ${compact ? styles.compact : ""} ${input.streaming ? styles.streaming : ""}`}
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
          {elapsedSec > 0 && (
            <span
              className={`${styles.elapsed} ${!input.streaming ? styles.elapsedDone : ""}`}
              aria-live="off"
            >
              {formatElapsed(elapsedSec)}
            </span>
          )}
          <span className={styles.progressText} aria-live="polite">
            {doneCount}/{plan.steps.length}
          </span>
          <span className={`${styles.chevron} ${open ? styles.chevronOpen : ""}`} aria-hidden="true">
            <WebIcon name="chevronDown" size={12} />
          </span>
        </span>
      </button>

      <div className={styles.barTrack} aria-hidden="true">
        <div
          className={`${styles.barFill} ${input.streaming ? styles.barFillLive : ""}`}
          style={{ transform: `translateX(${pct - 100}%)` }}
        />
      </div>

      {plan.specialists && plan.specialists.length > 0 && (
        <div
          className={styles.roster}
          data-testid="agent-progress-roster"
          role="list"
          aria-label="Active specialists"
        >
          {plan.specialists.map((sp, idx) => (
            <div key={sp.id} className={styles.rosterNode} role="listitem">
              <span className={styles.rosterPill} data-status={sp.status}>
                <span className={styles.rosterIcon} aria-hidden="true">
                  {sp.status === "done" ? (
                    <WebIcon name="check" size={10} />
                  ) : sp.status === "running" ? (
                    <span className={styles.spinnerSm} />
                  ) : (
                    <WebIcon name={sp.icon} size={10} />
                  )}
                </span>
                <span>{sp.label}</span>
              </span>
              {idx < plan.specialists!.length - 1 && (
                <span className={styles.rosterSep} aria-hidden="true">→</span>
              )}
            </div>
          ))}
        </div>
      )}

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
              {step.agent && <span className={styles.stepAgent}>{step.agent}</span>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
