"use client";
/** ExecutionPlanCard — Claude-inspired quiet collapsible progress block crafted with
 *  Beautiful UI primitives (3×3 Pixel-Grid live pulse, smooth CSS-grid vertical trace rail,
 *  specialist role accents, and expandable Task Rows with real tool summaries). */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Loader2 } from "lucide-react";
import { ThinkingOrb, type OrbState } from "thinking-orbs";
import { WebIcon, type WebIconName } from "./Icons";
import { AgentActivitySteps, normalizeAgentToolName } from "./AgentActivitySteps";
import { WebSearchTrail, extractWebSearchTrail } from "./WebSearchTrail";
import { deriveThinkingOrbState } from "./lucian/LucianThinkingText";
import type { ChatSource, ToolStepRecord } from "../surfaces/chatMeta";
import styles from "./ExecutionPlanCard.module.css";

export type PlanStepStatus = "pending" | "running" | "done" | "error";
export type SpecialistTone = "architect" | "product" | "critic" | "research" | "neutral";

export interface ExecutionPlanStep {
  id: string;
  label: string;
  status: PlanStepStatus;
  agent?: string;
  icon?: WebIconName;
  tone?: SpecialistTone;
  detail?: string;
}

export interface MultiAgentSpecialist {
  id: string;
  label: string;
  icon: WebIconName;
  status: PlanStepStatus;
  tone: SpecialistTone;
  summary?: string;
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

const SPECIALIST_META: Record<string, { id: string; label: string; icon: WebIconName; tone: SpecialistTone }> = {
  agent_planner: { id: "planner", label: "Planner", icon: "layers", tone: "neutral" },
  agent_internal_gatherer: { id: "wiki", label: "Wiki Researcher", icon: "bookOpen", tone: "research" },
  consult_wiki_researcher: { id: "wiki", label: "Wiki Researcher", icon: "bookOpen", tone: "research" },
  consult_meeting_analyst: { id: "meetings", label: "Meeting Analyst", icon: "video", tone: "product" },
  agent_public_gatherer: { id: "web", label: "Web Researcher", icon: "globeSearch", tone: "architect" },
  consult_web_researcher: { id: "web", label: "Web Researcher", icon: "globeSearch", tone: "architect" },
  agent_citation_verifier: { id: "verifier", label: "Citation Verifier", icon: "shield", tone: "critic" },
  agent_note_writer: { id: "writer", label: "Note Writer", icon: "edit", tone: "product" },
  agent_architect_agent: { id: "architect", label: "Architect", icon: "cpu", tone: "architect" },
  agent_product_agent: { id: "product", label: "Product", icon: "users", tone: "product" },
  agent_critic_agent: { id: "critic", label: "Critic", icon: "shield", tone: "critic" },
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

const BOILERPLATE_SUMMARY_RE = /^(?:agent_)?[a-z0-9_]+\s+(?:completed|ended\s*\(.*\)|stopped\s+early)\.?$/i;

const PLAN_INTERNAL_TOOLS = new Set([
  "swarm_handoff",
  "agent_architect_agent",
  "agent_product_agent",
  "agent_critic_agent",
  "agent_planner",
  "agent_internal_gatherer",
  "agent_public_gatherer",
  "agent_citation_verifier",
  "agent_note_writer",
  "consult_wiki_researcher",
  "consult_meeting_analyst",
  "consult_web_researcher",
]);

function cleanStepSummary(raw?: string): string | undefined {
  if (!raw) return undefined;
  const compact = raw.replace(/\s+/g, " ").trim();
  if (!compact || BOILERPLATE_SUMMARY_RE.test(compact)) return undefined;
  return compact.length > 220 ? `${compact.slice(0, 219)}…` : compact;
}

/** Extract deduplicated multi-agent specialist statuses and summaries from structured toolSteps. */
export function extractMultiAgentRoster(toolSteps?: ToolStepRecord[]): MultiAgentSpecialist[] {
  if (!toolSteps || toolSteps.length === 0) return [];
  const byId = new Map<string, MultiAgentSpecialist>();
  for (const step of toolSteps) {
    const norm = normalizeAgentToolName(step.tool);
    const meta = SPECIALIST_META[norm];
    if (!meta) continue;
    const mappedStatus: PlanStepStatus =
      step.status === "running" ? "running" : step.status === "error" ? "error" : "done";
    const summary = cleanStepSummary(step.summary);
    const existing = byId.get(meta.id);
    if (!existing) {
      byId.set(meta.id, {
        id: meta.id,
        label: meta.label,
        icon: meta.icon,
        tone: meta.tone,
        status: mappedStatus,
        ...(summary ? { summary } : {}),
      });
    } else {
      if (statusRank(mappedStatus) >= statusRank(existing.status)) {
        existing.status = mappedStatus;
      }
      if (summary) existing.summary = summary;
    }
  }
  return Array.from(byId.values());
}

function findSpecialistStepInfo(
  toolSteps: ToolStepRecord[] | undefined,
  toolName: string,
): { status: PlanStepStatus; summary?: string } | null {
  if (!toolSteps) return null;
  let bestStatus: PlanStepStatus | null = null;
  let summary: string | undefined;
  for (const step of toolSteps) {
    if (normalizeAgentToolName(step.tool) !== toolName) continue;
    const next: PlanStepStatus =
      step.status === "running" ? "running" : step.status === "error" ? "error" : "done";
    if (!bestStatus || statusRank(next) >= statusRank(bestStatus)) bestStatus = next;
    const cleaned = cleanStepSummary(step.summary);
    if (cleaned) summary = cleaned;
  }
  return bestStatus ? { status: bestStatus, summary } : null;
}

function formatElapsed(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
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

  // Non-slash turns only surface an automatic Multi-Agent progress card when 2+ specialists collaborate;
  // a single specialist (e.g. Web Researcher) is already summarized cleanly by AgentActivitySteps + WebSearchTrail.
  if (!cmd) {
    if (specialists.length < 2) return null;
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
    const chainTitle =
      specialists.length <= 3
        ? specialists.map((sp) => sp.label).join(" → ")
        : `${specialists.length} specialists`;
    return {
      title: chainTitle,
      command: "Agents",
      specialists,
      steps: [
        ...specialists.map((sp) => ({
          id: `sp-${sp.id}`,
          label: sp.summary ? sp.summary : "Completed specialist review",
          status: sp.status,
          agent: sp.label,
          icon: sp.icon,
          tone: sp.tone,
          ...(sp.summary ? { detail: sp.summary } : {}),
        })),
        {
          id: "sp-synth",
          label: "Synthesize final answer",
          status: synthStatus,
          icon: "sparkleSmall",
          tone: "neutral",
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
        { id: "search", label: "Search Workspace & Web sources", status: s1, agent: "Gatherers", icon: "globe", tone: "research" },
        { id: "verify", label: "Read & cross-check evidence", status: s2, agent: "Verifier", icon: "shield", tone: "critic" },
        { id: "synthesize", label: "Synthesize cited findings", status: s3, icon: "sparkleSmall", tone: "neutral" },
        { id: "save", label: "Save or update Knowledge note", status: s4, agent: "Note Writer", icon: "edit", tone: "product" },
      ],
    };
  }

  if (cmd === "council") {
    const archInfo = findSpecialistStepInfo(input.toolSteps, "agent_architect_agent");
    const prodInfo = findSpecialistStepInfo(input.toolSteps, "agent_product_agent");
    const critInfo = findSpecialistStepInfo(input.toolSteps, "agent_critic_agent");
    const hasCouncilSpecialists = Boolean(archInfo || prodInfo || critInfo);

    const step1: PlanStepStatus =
      archInfo?.status ??
      (completedCleanly || hasAnswer ? "done" : input.streaming ? "running" : "pending");
    const step2: PlanStepStatus =
      prodInfo?.status ??
      (completedCleanly || hasAnswer
        ? "done"
        : !hasCouncilSpecialists && step1 === "done" && input.streaming
          ? "running"
          : "pending");
    const step3: PlanStepStatus =
      critInfo?.status ??
      (completedCleanly && (hasAnswer || hasCommit)
        ? "done"
        : done && input.hasError
          ? "error"
          : hasAnswer && input.streaming
            ? "running"
            : "pending");

    const councilRoster: MultiAgentSpecialist[] = [
      { id: "architect", label: "Architect", icon: "cpu", tone: "architect", status: step1, ...(archInfo?.summary ? { summary: archInfo.summary } : {}) },
      { id: "product", label: "Product", icon: "users", tone: "product", status: step2, ...(prodInfo?.summary ? { summary: prodInfo.summary } : {}) },
      { id: "critic", label: "Critic", icon: "shield", tone: "critic", status: step3, ...(critInfo?.summary ? { summary: critInfo.summary } : {}) },
    ];

    return {
      title: "Council review plan",
      command: "/council",
      specialists: councilRoster,
      steps: [
        {
          id: "s1",
          label: "Technical trade-offs & architecture",
          status: step1,
          agent: "Architect",
          icon: "cpu",
          tone: "architect",
          ...(archInfo?.summary ? { detail: archInfo.summary } : {}),
        },
        {
          id: "s2",
          label: "Goals, meetings & open tasks",
          status: step2,
          agent: "Product",
          icon: "users",
          tone: "product",
          ...(prodInfo?.summary ? { detail: prodInfo.summary } : {}),
        },
        {
          id: "s3",
          label: "Risks audit & final verdict",
          status: step3,
          agent: "Critic",
          icon: "shield",
          tone: "critic",
          ...(critInfo?.summary ? { detail: critInfo.summary } : {}),
        },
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
  /** Optional reasoning / sources / raw-tool settings folded INSIDE this single block (Claude 1-tier pattern). */
  thinking?: string;
  thinkingDurationSec?: number;
  sources?: ChatSource[];
  showRawToolNames?: boolean;
}

export function ExecutionPlanCard({
  compact = false,
  thinking,
  thinkingDurationSec,
  sources,
  showRawToolNames = false,
  ...input
}: ExecutionPlanCardProps) {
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
  const [expandedDetailId, setExpandedDetailId] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [isLight, setIsLight] = useState<boolean>(
    () => typeof document !== "undefined" && document.documentElement.getAttribute("data-theme") === "light",
  );
  const startedAtRef = useRef<number>(Date.now());
  const userToggledRef = useRef(false);
  const prevStreamingRef = useRef(Boolean(input.streaming));
  const panelId = useId();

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

  const isLive = Boolean(input.streaming);

  // Keep all hooks above the early return so transitions between null and active plans stay hook-safe.
  // Filter out internal swarm/specialist orchestration noise already represented by the plan rail.
  const supportingToolSteps = useMemo(() => {
    if (!input.toolSteps?.length) return undefined;
    const filtered = input.toolSteps.filter((s) => !PLAN_INTERNAL_TOOLS.has(normalizeAgentToolName(s.tool)));
    return filtered.length > 0 ? filtered : undefined;
  }, [input.toolSteps]);

  const supportingOps = useMemo(() => {
    if (!input.ops?.length) return undefined;
    const filtered = input.ops.filter((o) => !PLAN_INTERNAL_TOOLS.has(normalizeAgentToolName(o)));
    return filtered.length > 0 ? filtered : undefined;
  }, [input.ops]);

  // Surface WebSearchTrail inline beneath the collapsed plan only when web searches ran and drawer is closed
  const webTrail = useMemo(
    () => extractWebSearchTrail(input.toolSteps, sources, isLive),
    [input.toolSteps, sources, isLive],
  );

  if (!plan) return null;

  const doneCount = plan.steps.filter((s) => s.status === "done").length;
  const hasFailedStep = Boolean(input.hasError) || plan.steps.some((s) => s.status === "error");
  const isCollapsedDone = !input.streaming && !open;
  const hasSpecialists = Boolean(plan.specialists && plan.specialists.length > 0);
  const isSpecialistDrivenSteps =
    hasSpecialists &&
    (plan.command === "/council" || plan.command === "Agents");
  const showSeparateRoster = Boolean(
    hasSpecialists &&
    !isSpecialistDrivenSteps &&
    (input.streaming || open),
  );

  const trimmedThinking = (thinking ?? "").trim();
  const hasSupportingActivity = Boolean(
    trimmedThinking ||
      (supportingToolSteps && supportingToolSteps.length > 0) ||
      (supportingOps && supportingOps.length > 0),
  );

  return (
    <div
      className={`${styles.root} ${compact ? styles.compact : ""} ${isLive ? styles.streaming : ""} ${open ? styles.isOpen : ""} ${isCollapsedDone ? styles.isQuiet : ""}`.trim()}
      data-testid="execution-plan-card"
      data-compact-done={isCollapsedDone ? "true" : undefined}
    >
      <button
        type="button"
        className={styles.trigger}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={() => {
          userToggledRef.current = true;
          setOpen((v) => !v);
        }}
      >
        <span className={styles.triggerLeft}>
          <span
            className={`${styles.leadMark} ${
              isLive
                ? styles.leadMarkLive
                : hasFailedStep
                  ? styles.leadMarkErr
                  : styles.leadMarkDone
            }`}
            aria-hidden="true"
          >
            {hasFailedStep && !isLive ? (
              "!"
            ) : (
              (() => {
                const activeOrbState: OrbState = !isLive
                  ? "breathing"
                  : plan.command === "/research"
                    ? "searching"
                    : plan.command === "/council" || plan.command === "Agents"
                      ? "weaving"
                      : deriveThinkingOrbState(plan.title);
                const orbTheme = isLight ? "light" : "dark";
                return (
                  <ThinkingOrb
                    className={styles.leadOrb}
                    state={activeOrbState}
                    size={20}
                    theme={orbTheme}
                    paused={!isLive}
                    aria-hidden="true"
                    data-testid="plan-thinking-orb"
                    data-orb-state={activeOrbState}
                    data-orb-theme={orbTheme}
                    data-paused={!isLive ? "true" : "false"}
                  />
                );
              })()
            )}
          </span>
          <span className={styles.cmdBadge}>{plan.command}</span>
          <span className={`${styles.title} ${isLive ? styles.titleShimmer : ""}`}>{plan.title}</span>
        </span>
        <span className={styles.triggerMeta}>
          {elapsedSec > 0 && (
            <span className={styles.metaNum} aria-live="off">
              {formatElapsed(elapsedSec)}
            </span>
          )}
          <span className={styles.metaSep} aria-hidden="true">·</span>
          <span className={styles.metaNum} aria-live="polite">
            {doneCount}/{plan.steps.length}
          </span>
          <span className={`${styles.chevron} ${open ? styles.chevronOpen : ""}`} aria-hidden="true">
            <WebIcon name="chevronDown" size={12} />
          </span>
        </span>
      </button>

      {open && (
        <div id={panelId} className={styles.drawer}>
          {showSeparateRoster && plan.specialists && (
            <div
              className={styles.roster}
              data-testid="agent-progress-roster"
              role="list"
              aria-label="Active specialists"
            >
              {plan.specialists.map((sp, idx) => (
                <div key={sp.id} className={styles.rosterNode} role="listitem">
                  <span
                    className={styles.rosterChip}
                    data-status={sp.status}
                    data-tone={sp.tone}
                  >
                    <span className={styles.rosterIcon} aria-hidden="true">
                      {sp.status === "running" ? (
                        <Loader2 size={11} strokeWidth={1.9} className={styles.spinIcon} />
                      ) : (
                        <WebIcon name={sp.icon} size={11} />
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

          <ol
            className={styles.rail}
            data-testid={isSpecialistDrivenSteps ? "agent-progress-roster" : undefined}
            aria-label={plan.title}
          >
            {plan.steps.map((step) => {
              const hasDetail = Boolean(step.detail);
              const detailOpen = expandedDetailId === step.id;
              return (
                <li
                  key={step.id}
                  className={styles.row}
                  data-status={step.status}
                  data-tone={step.tone ?? "neutral"}
                  aria-current={step.status === "running" ? "step" : undefined}
                >
                  <span className={styles.nodeCol} aria-hidden="true">
                    <span className={styles.nodeDot}>
                      {step.status === "done" ? (
                        <WebIcon name="check" size={11} />
                      ) : step.status === "running" ? (
                        <Loader2 size={12} strokeWidth={1.9} className={styles.spinIcon} />
                      ) : step.status === "error" ? (
                        "!"
                      ) : (
                        <span className={styles.pendingDot} />
                      )}
                    </span>
                  </span>

                  <div className={styles.rowBody}>
                    {hasDetail ? (
                      <button
                        type="button"
                        className={styles.rowBtn}
                        aria-expanded={detailOpen}
                        onClick={() => setExpandedDetailId((cur) => (cur === step.id ? null : step.id))}
                      >
                        <span className={styles.rowHead}>
                          {step.agent && (
                            <>
                              <span className={styles.roleTag} data-tone={step.tone ?? "neutral"}>
                                {step.icon && <WebIcon name={step.icon} size={11} />}
                                <span>{step.agent}</span>
                              </span>{" "}
                            </>
                          )}
                          <span className={styles.stepLabel}>
                            {step.label}
                            <span className={styles.srOnly}> ({STEP_STATUS_LABEL[step.status]})</span>
                          </span>
                          <span className={`${styles.rowChevron} ${detailOpen ? styles.rowChevronOpen : ""}`} aria-hidden="true">
                            <WebIcon name="chevronRight" size={11} />
                          </span>
                        </span>
                      </button>
                    ) : (
                      <div className={styles.rowStatic}>
                        <span className={styles.rowHead}>
                          {step.agent && (
                            <>
                              <span className={styles.roleTag} data-tone={step.tone ?? "neutral"}>
                                {step.icon && <WebIcon name={step.icon} size={11} />}
                                <span>{step.agent}</span>
                              </span>{" "}
                            </>
                          )}
                          <span className={styles.stepLabel}>
                            {step.label}
                            <span className={styles.srOnly}> ({STEP_STATUS_LABEL[step.status]})</span>
                          </span>
                        </span>
                      </div>
                    )}

                    {hasDetail && (
                      <p className={`${styles.stepDetail} ${detailOpen ? styles.stepDetailFull : ""}`}>
                        {step.detail}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>

          {hasSupportingActivity && (
            <div className={styles.nestedActivity} data-testid="plan-nested-activity">
              <AgentActivitySteps
                ops={supportingOps}
                toolSteps={supportingToolSteps}
                thinking={thinking}
                thinkingDurationSec={thinkingDurationSec}
                sources={sources}
                streaming={isLive}
                hasAnswerText={Boolean(input.hasAnswerText)}
                compact
                subtleWhenDone
                showRawToolNames={showRawToolNames}
              />
            </div>
          )}
        </div>
      )}

      {!open && webTrail && (
        <div className={styles.collapsedWebTrail}>
          <WebSearchTrail trail={webTrail} embedded />
        </div>
      )}
    </div>
  );
}
