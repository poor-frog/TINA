"use client";
/** KnowledgeCopilotDrawer — Refined inline Ask Tina AI side panel docked beside the Knowledge Hub.
 *  Streams live SSE answers grounded on the open page or space, presents tactile empty-state starter
 *  cards that collapse into compact follow-up chips during conversation, supports copyable replies,
 *  seeded prompts from uploaded files or Connections Map, and auto-refreshes on workspace commits. */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { WebIcon, type WebIconName } from "./Icons";
import { ChatAmbientGlow } from "./ChatAmbientGlow";
import { TinaPetAvatar, deriveTinaPetState } from "../ui-kit/TinaPetAvatar";
import { AgentActivitySteps, normalizeAgentToolName } from "./AgentActivitySteps";
import { ArtifactCard, ArtifactPane, extractMessageArtifact, type AskArtifact } from "./ArtifactPreview";
import { ExecutionPlanCard, deriveExecutionPlan } from "./ExecutionPlanCard";
import { hasValidSources, SourcesBarDrawer, SourcesBarTrigger } from "./SourcesBar";
import { ResponseStoppedBanner } from "./ResponseStoppedBanner";
import {
  ToolStepGenUiCards,
  hasReadyTinaAgent,
  runTinaCopilotTurn,
  useOptionalCopilotKit,
  useTinaUiStateRef,
} from "./TinaCopilotProvider";
import {
  CopilotFollowUpBar,
  buildFollowUpSuggestionsForMessages,
  hasActiveHitlQuestion,
} from "./copilotSuggestions";
import { mergeResumedToolSteps } from "./useResumableChatStream";
import { WorkspaceCommitCard, isCommitCoveredByGenUiCards } from "./WorkspaceCommitCard";
import { LucianThinkingText } from "./lucian/LucianThinkingText";
import { LucianToolApprovalCard } from "./lucian/LucianToolApprovalCard";
import {
  buildApprovalResponseBody,
  type ToolApprovalDecision,
  type ToolApprovalState,
} from "../workbench/toolApproval";
import {
  LucianMentionPopover,
  LucianMentionTriggerButton,
  compileMentionContext,
  type MentionTarget,
} from "./lucian/LucianMentionPicker";
import { LucianMentionMirror } from "./lucian/LucianMentionMirror";
import {
  LucianSlashChip,
  LucianSlashPopover,
  LucianSlashTriggerButton,
  compileSlashPrompt,
  type SlashCommandDef,
  type SlashCommandId,
} from "./lucian/LucianSlashPicker";
import { useChatComposerPickers } from "./lucian/useChatComposerPickers";
import { buildMentionCatalog, chatStreamTimeoutMessage, saveReplyToKnowledge } from "./chatComposerUtils";
import {
  extractSessionTurns,
  hydrateHistoryTurnMeta,
  isInflightCompletedInHistory,
  knowledgeAskScope,
  readScopedInflightTurn,
  readScopedSession,
  writeScopedInflightTurn,
  writeScopedSession,
  type InflightAskTurn,
} from "./askSessionPersistence";
import { emitWebToast } from "./lucian/webToast";
import { friendlyPageTitle } from "./knowledgeFriendly";
import { ChatMarkdown } from "./openui/ChatMarkdown";
import { isSessionExternalTainted, openuiToMarkdown } from "./openui/openuiGuard";
import { stripContextBlocks } from "../surfaces/chat";
import {
  streamChatTurn,
  type ChatPhase,
  type ChatStreamCallbacks,
} from "../surfaces/chatStream";
import {
  compactToolArgs,
  isAllowedToolUiPayload,
  type ChatSource,
  type ChatUsage,
  type ToolStepRecord,
} from "../surfaces/chatMeta";
import { presentError } from "../surfaces/apiClient";
import { sessionHistory } from "../surfaces/sessionsApi";
import type { FocusPayload } from "../surfaces/chatContext";
import { listWorkspaceTree, readActiveSet } from "../surfaces/workspaceApi";
import styles from "./knowledgeView.module.css";

const COPILOT_SLASH_IDS: readonly SlashCommandId[] = [
  "research",
  "ui",
  "draft",
  "tasks",
  "schedule",
  "save",
  "new",
];

interface CopilotMsg {
  id: string;
  role: "user" | "agent";
  text: string;
  thinking?: string;
  thinkingDurationSec?: number;
  ops?: string[];
  toolSteps?: ToolStepRecord[];
  approvals?: ToolApprovalState[];
  sources?: ChatSource[];
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  commit?: string;
  error?: string;
  stopped?: boolean;
  mentions?: MentionTarget[];
}

interface QuickPromptItem {
  id: string;
  icon: WebIconName;
  title: string;
  shortLabel: string;
  subtitle: string;
  prompt: string;
}

function makeSessionId(slug?: string): string {
  const safe = (slug || "personal").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 28);
  return `kb-${safe}-${Date.now().toString(36)}`;
}

const KNOWLEDGE_WRITE_TOOLS = new Set([
  "create_wiki",
  "update_wiki",
  "patch_wiki",
  "delete_wiki",
  "move_wiki",
  "create_task",
  "update_task",
  "sync_meeting_tasks",
  "Write",
  "Edit",
  "FileChange",
]);

function toolPhaseLabel(tool: string): string {
  switch (normalizeAgentToolName(tool)) {
    case "list_wiki":
    case "Glob":
      return "Browsing your library…";
    case "search_wiki":
    case "Grep":
      return "Searching your library…";
    case "read_wiki":
    case "Read":
      return "Reading page…";
    case "list_entities":
      return "Listing entities…";
    case "get_backlinks":
      return "Finding references…";
    case "list_tasks":
      return "Checking tasks…";
    case "list_meetings":
      return "Checking meetings…";
    case "get_meeting_summary":
      return "Reading meeting summary…";
    case "search_transcript":
      return "Searching transcripts…";
    case "get_transcript_window":
      return "Reading transcript…";
    case "sync_meeting_tasks":
      return "Syncing meeting tasks…";
    case "create_wiki":
    case "Write":
      return "Creating page in Knowledge…";
    case "create_task":
      return "Creating task…";
    case "update_wiki":
    case "patch_wiki":
    case "Edit":
    case "FileChange":
      return "Updating page in Knowledge…";
    case "update_task":
      return "Updating task…";
    case "delete_wiki":
      return "Deleting page in Knowledge…";
    case "move_wiki":
      return "Moving page in Knowledge…";
    case "ask_user":
      return "Waiting for your choice…";
    case "calculate":
      return "Calculating…";
    case "current_datetime":
      return "Checking date & time…";
    case "reach_web_search":
    case "WebSearch":
      return "Searching the web…";
    case "reach_web_read":
    case "WebFetch":
      return "Reading web page…";
    case "reach_github_search":
    case "reach_github_read":
      return "Checking GitHub…";
    default:
      return "Working…";
  }
}

function phaseLabel(phase: ChatPhase | null, hasText = false, activeTool?: string | null): string {
  if (hasText) return "Writing…";
  if (activeTool) return toolPhaseLabel(activeTool);
  if (phase === "working") return "Reading your library…";
  if (phase === "reconnecting") return "Reconnecting…";
  if (phase === "stalled") return "Still working…";
  return "Thinking…";
}

export function KnowledgeCopilotDrawer({
  open,
  workspaceName,
  slug,
  docPath,
  docTitle,
  isReadOnly,
  devView = false,
  initialPrompt,
  onConsumeInitialPrompt,
  onClose,
  onWorkspaceMutated,
  onOpenFullAsk,
}: {
  open: boolean;
  workspaceName: string;
  slug?: string;
  docPath: string | null;
  docTitle?: string | null;
  isReadOnly: boolean;
  devView?: boolean;
  initialPrompt?: string | null;
  onConsumeInitialPrompt?: () => void;
  onClose: () => void;
  onWorkspaceMutated: () => void;
  onOpenFullAsk?: (prompt: string) => void;
}) {
  const scope = knowledgeAskScope(slug);
  const copilotCtx = useOptionalCopilotKit();
  const copilotCtxRef = useRef(copilotCtx);
  copilotCtxRef.current = copilotCtx;
  const uiStateSnapshotRef = useTinaUiStateRef();
  const [session, setSession] = useState<string>(() => readScopedSession(scope) ?? makeSessionId(slug));
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const [messages, setMessages] = useState<CopilotMsg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<ChatPhase | null>(null);
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [savedId, setSavedId] = useState<string | null>(null);
  const [savingIds, setSavingIds] = useState<Record<string, boolean>>({});
  const [openSourcesIds, setOpenSourcesIds] = useState<Record<string, boolean>>({});
  const toggleSourcesFor = useCallback((msgId: string) => {
    setOpenSourcesIds((prev) => ({ ...prev, [msgId]: !prev[msgId] }));
  }, []);
  const [activeArtifactMsgId, setActiveArtifactMsgId] = useState<string | null>(null);
  const artifactTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [workspaceDocs, setWorkspaceDocs] = useState<string[]>([]);
  const [spaces, setSpaces] = useState<Array<{ slug: string; name?: string | null }>>([]);
  const [mentionedItems, setMentionedItems] = useState<MentionTarget[]>([]);
  const [includeSchedule, setIncludeSchedule] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const historyRef = useRef<AbortController | null>(null);
  const resumeHydrateAbortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const inflightRef = useRef<InflightAskTurn | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const onWorkspaceMutatedRef = useRef(onWorkspaceMutated);
  onWorkspaceMutatedRef.current = onWorkspaceMutated;
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const messagesRef = useRef<CopilotMsg[]>(messages);
  messagesRef.current = messages;
  const submittingApprovalsRef = useRef<Set<string>>(new Set());
  const savingIdsRef = useRef<Record<string, boolean>>({});
  const submitRef = useRef<() => void>(() => undefined);
  const instantSlashRef = useRef<(cmd: SlashCommandDef) => void>(() => undefined);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      resumeHydrateAbortRef.current?.abort();
      resumeHydrateAbortRef.current = null;
    };
  }, []);

  const mentionCatalog = useMemo(
    () =>
      buildMentionCatalog({
        spaces,
        workspaceDocs,
        includeScheduleOption: true,
        includeTasksShortcut: true,
      }),
    [spaces, workspaceDocs],
  );

  const handlePickMentionExtra = useCallback((item: MentionTarget) => {
    if (item.kind === "schedule") setIncludeSchedule(true);
  }, []);

  const handleRemoveMentionExtra = useCallback((item: MentionTarget) => {
    if (item.kind === "schedule") setIncludeSchedule(false);
  }, []);

  const hasSaveableReply = useMemo(
    () => messages.some((m) => m.role === "agent" && m.text.trim().length > 0),
    [messages],
  );
  const disabledSlashIds = useMemo(
    () => (hasSaveableReply ? undefined : (["save"] as const)),
    [hasSaveableReply],
  );
  const pickers = useChatComposerPickers({
    value: input,
    setValue: setInput,
    textareaRef: inputRef,
    mentionCatalog,
    mentionLimit: 8,
    allowedSlashIds: COPILOT_SLASH_IDS,
    disabledSlashIds,
    mentionedTargets: mentionedItems,
    setMentionedTargets: setMentionedItems,
    onPickMentionExtra: handlePickMentionExtra,
    onRemoveMentionExtra: handleRemoveMentionExtra,
    onInstantSlash: (cmd) => instantSlashRef.current(cmd),
    onSubmit: () => submitRef.current(),
  });
  const closePickers = pickers.closePickers;
  const closePickersRef = useRef(closePickers);
  closePickersRef.current = closePickers;
  const clearActiveSlashRef = useRef(pickers.clearActiveSlash);
  clearActiveSlashRef.current = pickers.clearActiveSlash;

  const runCopilotStream = useCallback(
    async (params: {
      scopeKey: string;
      sessionId: string;
      agentId: string;
      prompt: string;
      displayPrompt: string;
      active: unknown;
      context?: Parameters<typeof streamChatTurn>[0]["context"];
      research?: boolean;
      priorTurnCount: number;
      initialPartialText?: string;
      initialPartialThinking?: string;
      initialOps?: string[];
      initialToolSteps?: ToolStepRecord[];
      initialApprovals?: ToolApprovalState[];
      resumeTurnId?: string;
      initialLastEventId?: string | null;
      resumeStartedAt?: number;
    }) => {
      const {
        scopeKey,
        sessionId,
        agentId,
        prompt,
        displayPrompt,
        active,
        context,
        research,
        priorTurnCount,
        initialPartialText = "",
        initialPartialThinking = "",
        initialOps = [],
        initialToolSteps = [],
        initialApprovals = [],
        resumeTurnId,
        initialLastEventId = null,
        resumeStartedAt,
      } = params;

      setBusy(true);
      setPhase(resumeTurnId ? "reconnecting" : "connecting");
      setActiveTool(initialOps.length > 0 ? initialOps[initialOps.length - 1] : null);
      let mutatedInTurn = initialOps.some((t) => KNOWLEDGE_WRITE_TOOLS.has(normalizeAgentToolName(t)));
      let commitSeen = false;
      let sawTurnError = false;
      let thinkingSegStart: number | null = null;
      let thinkingAccumMs = 0;
      let thinkingDurationFinal: number | undefined;
      let handledCurrentToolCall = false;

      const pauseThinkingSegment = () => {
        if (thinkingSegStart !== null) {
          thinkingAccumMs += Math.max(0, Date.now() - thinkingSegStart);
          thinkingSegStart = null;
        }
      };

      const computeThinkingSec = (): number | undefined => {
        pauseThinkingSegment();
        if (thinkingAccumMs <= 0) return thinkingDurationFinal;
        const sec = Math.max(1, Math.round(thinkingAccumMs / 1000));
        thinkingDurationFinal = sec;
        return sec;
      };

      const controller = new AbortController();
      resumeHydrateAbortRef.current?.abort();
      resumeHydrateAbortRef.current = null;
      abortRef.current = controller;

      const persistInflight = (patch: Partial<InflightAskTurn>) => {
        if (controller.signal.aborted || abortRef.current !== controller) return;
        const base = inflightRef.current;
        if (!base) return;
        const nextThinking = patch.partialThinking ?? base.partialThinking;
        const nextToolSteps = patch.toolSteps ?? base.toolSteps;
        const nextApprovals = patch.approvals ?? base.approvals;
        const next: InflightAskTurn = {
          ...base,
          ...patch,
          partialText: (patch.partialText ?? base.partialText).slice(0, 120_000),
          ...(nextThinking ? { partialThinking: nextThinking.slice(0, 32_000) } : {}),
          ops: (patch.ops ?? base.ops).slice(0, 64),
          ...(nextToolSteps ? { toolSteps: nextToolSteps.slice(-32) } : {}),
          ...(nextApprovals && nextApprovals.length > 0 ? { approvals: nextApprovals.slice(-8) } : {}),
        };
        inflightRef.current = next;
        writeScopedInflightTurn(scopeKey, next);
      };

      try {
        const uiState = uiStateSnapshotRef.current;
        const mergedContext =
          context || uiState
            ? {
                ...(context ?? {}),
                ...(uiState && !context?.ui_state ? { ui_state: uiState } : {}),
              }
            : undefined;
        const streamReq = {
          prompt,
          session: sessionId,
          active,
          research,
          ...(mergedContext ? { context: mergedContext } : {}),
        };
        const streamCallbacks: ChatStreamCallbacks = {
            onTurnStart: (turnId) => {
              if (controller.signal.aborted || abortRef.current !== controller) return;
              const snapshot: InflightAskTurn = {
                session: sessionId,
                turnId,
                lastEventId: initialLastEventId,
                prompt,
                displayPrompt,
                active,
                context,
                research,
                priorTurnCount,
                partialText: initialPartialText,
                ...(initialPartialThinking ? { partialThinking: initialPartialThinking } : {}),
                ops: [...initialOps],
                ...(initialToolSteps.length > 0 ? { toolSteps: [...initialToolSteps] } : {}),
                ...(initialApprovals.length > 0 ? { approvals: [...initialApprovals] } : {}),
                startedAt: resumeStartedAt ?? Date.now(),
              };
              inflightRef.current = snapshot;
              writeScopedInflightTurn(scopeKey, snapshot);
            },
            onCursor: (eventId) => {
              persistInflight({ lastEventId: eventId });
            },
            onStarting: () => {
              if (!controller.signal.aborted) setPhase("connecting");
            },
            onStatus: (next) => {
              if (!controller.signal.aborted) setPhase(next);
            },
            onThinking: (chunk) => {
              if (controller.signal.aborted) return;
              if (thinkingSegStart === null) thinkingSegStart = Date.now();
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId ? { ...m, thinking: ((m.thinking ?? "") + chunk).slice(0, 32_000) } : m,
                ),
              );
              if (inflightRef.current) {
                persistInflight({
                  partialThinking: ((inflightRef.current.partialThinking ?? "") + chunk).slice(0, 32_000),
                });
              }
            },
            onDelta: (chunk) => {
              if (controller.signal.aborted) return;
              const elapsedSec = computeThinkingSec();
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId
                    ? {
                        ...m,
                        text: m.text + chunk,
                        ...(elapsedSec !== undefined ? { thinkingDurationSec: elapsedSec } : {}),
                      }
                    : m,
                ),
              );
              if (inflightRef.current) {
                persistInflight({ partialText: inflightRef.current.partialText + chunk });
              }
            },
            onReply: (replyText) => {
              if (controller.signal.aborted) return;
              const elapsedSec = computeThinkingSec();
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId
                    ? {
                        ...m,
                        text: replyText || m.text,
                        ...(elapsedSec !== undefined ? { thinkingDurationSec: elapsedSec } : {}),
                      }
                    : m,
                ),
              );
              if (replyText) persistInflight({ partialText: replyText });
            },
            onTool: (tool) => {
              if (controller.signal.aborted) return;
              if (handledCurrentToolCall) {
                handledCurrentToolCall = false;
                return;
              }
              pauseThinkingSegment();
              setActiveTool(tool);
              if (KNOWLEDGE_WRITE_TOOLS.has(normalizeAgentToolName(tool))) mutatedInTurn = true;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId ? { ...m, ops: [...(m.ops ?? []), tool] } : m,
                ),
              );
              if (inflightRef.current) {
                persistInflight({ ops: [...inflightRef.current.ops, tool] });
              }
            },
            onToolCall: (ev) => {
              if (controller.signal.aborted) return;
              handledCurrentToolCall = true;
              pauseThinkingSegment();
              setActiveTool(ev.tool);
              if (KNOWLEDGE_WRITE_TOOLS.has(normalizeAgentToolName(ev.tool))) mutatedInTurn = true;
              const safeArgs = compactToolArgs(ev.args);
              const rec: ToolStepRecord = {
                ...(ev.callId ? { callId: ev.callId } : {}),
                tool: ev.tool,
                ...(safeArgs ? { args: safeArgs } : {}),
                status: "running",
              };
              let duplicate = false;
              if (inflightRef.current) {
                const curSteps = inflightRef.current.toolSteps ?? [];
                duplicate = Boolean(rec.callId && curSteps.some((s) => s.callId === rec.callId));
                if (!duplicate) {
                  persistInflight({
                    ops: [...inflightRef.current.ops, ev.tool],
                    toolSteps: [...curSteps, rec].slice(-32),
                  });
                }
              }
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id !== agentId) return m;
                  const existing = m.toolSteps ?? [];
                  if (rec.callId && existing.some((s) => s.callId === rec.callId)) return m;
                  return {
                    ...m,
                    ops: [...(m.ops ?? []), ev.tool],
                    toolSteps: [...existing, rec].slice(-32),
                  };
                }),
              );
            },
            onToolResult: (ev) => {
              if (controller.signal.aborted) return;
              const applyResult = (steps: ToolStepRecord[]): ToolStepRecord[] => {
                if (!steps.length) return steps;
                let idx = ev.callId ? steps.findIndex((s) => s.callId === ev.callId) : -1;
                if (idx < 0) {
                  for (let i = steps.length - 1; i >= 0; i -= 1) {
                    if (steps[i]?.status === "running") {
                      idx = i;
                      break;
                    }
                  }
                }
                if (idx < 0) return steps;
                return steps.map((s, i) =>
                  i === idx
                    ? {
                        ...s,
                        status: ev.ok ? "done" : "error",
                        ...(ev.summary ? { summary: ev.summary } : {}),
                        ...(ev.ok && isAllowedToolUiPayload(s.tool, ev.data) ? { data: ev.data } : {}),
                      }
                    : s,
                );
              };
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId && m.toolSteps?.length
                    ? { ...m, toolSteps: applyResult(m.toolSteps) }
                    : m,
                ),
              );
              if (inflightRef.current?.toolSteps?.length) {
                persistInflight({ toolSteps: applyResult(inflightRef.current.toolSteps) });
              }
            },
            onApprovalRequest: (request) => {
              if (controller.signal.aborted) return;
              if (!openRef.current) {
                emitWebToast({
                  message: `Approval required in Knowledge Copilot: ${request.title}`,
                  tone: "info",
                });
              }
              setMessages((prev) =>
                prev.map((m) => {
                  if (m.id !== agentId) return m;
                  const existing = m.approvals ?? [];
                  if (existing.some((a) => a.approval_id === request.approval_id)) return m;
                  return { ...m, approvals: [...existing, { ...request, status: "pending" }] };
                }),
              );
              const curApprovals = inflightRef.current?.approvals ?? [];
              if (!curApprovals.some((a) => a.approval_id === request.approval_id)) {
                persistInflight({ approvals: [...curApprovals, { ...request, status: "pending" }] });
              }
            },
            onApprovalResolved: (resolved) => {
              if (controller.signal.aborted) return;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId
                    ? {
                        ...m,
                        approvals: m.approvals?.map((a) =>
                          a.approval_id === resolved.approval_id
                            ? { ...a, status: resolved.outcome, error: undefined }
                            : a,
                        ),
                      }
                    : m,
                ),
              );
              if (inflightRef.current?.approvals?.length) {
                persistInflight({
                  approvals: inflightRef.current.approvals.map((a) =>
                    a.approval_id === resolved.approval_id
                      ? { ...a, status: resolved.outcome, error: undefined }
                      : a,
                  ),
                });
              }
            },
            onMeta: (meta) => {
              if (controller.signal.aborted) return;
              const elapsedSec = computeThinkingSec();
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId
                    ? {
                        ...m,
                        ...(elapsedSec !== undefined ? { thinkingDurationSec: elapsedSec } : {}),
                        ...(meta.usage ? { usage: meta.usage } : {}),
                        ...(meta.model ? { model: meta.model } : {}),
                        ...(meta.provider ? { provider: meta.provider } : {}),
                        ...(meta.sources && meta.sources.length > 0 ? { sources: meta.sources } : {}),
                      }
                    : m,
                ),
              );
            },
            onCommit: (sha) => {
              if (controller.signal.aborted) return;
              commitSeen = true;
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, commit: sha || "saved" } : m)),
              );
              onWorkspaceMutatedRef.current();
              window.dispatchEvent(new Event("tina:tasks-changed"));
            },
            onRejected: () => {
              if (controller.signal.aborted) return;
              sawTurnError = true;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId ? { ...m, error: "This space does not allow that change." } : m,
                ),
              );
            },
            onModelFailure: (reply) => {
              if (controller.signal.aborted) return;
              sawTurnError = true;
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId ? { ...m, error: reply || "Tina could not complete that response." } : m,
                ),
              );
            },
            onError: (msg) => {
              if (controller.signal.aborted) return;
              sawTurnError = true;
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, error: msg } : m)),
              );
            },
        };
        const streamOpts = {
          signal: controller.signal,
          turnId: resumeTurnId,
          initialLastEventId,
        };
        const activeCopilot = copilotCtxRef.current?.copilotkit;
        const copilotResult = hasReadyTinaAgent(activeCopilot)
          ? await runTinaCopilotTurn(activeCopilot!, streamReq, streamCallbacks, streamOpts)
          : null;
        const result =
          copilotResult ?? (await streamChatTurn(streamReq, streamCallbacks, streamOpts));
        if (result && !result.aborted && !result.terminal && !controller.signal.aborted) {
          sawTurnError = true;
          const timeoutMsg = chatStreamTimeoutMessage(result.sawVisibleOutput, result.lastHttpStatus);
          setMessages((prev) =>
            prev.map((m) => (m.id === agentId && !m.error ? { ...m, error: timeoutMsg } : m)),
          );
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          sawTurnError = true;
          const msg = presentError(err).headline;
          setMessages((prev) =>
            prev.map((m) => (m.id === agentId ? { ...m, error: msg } : m)),
          );
        }
      } finally {
        if (abortRef.current === controller) {
          const finalThinkingSec = computeThinkingSec();
          const aborted = controller.signal.aborted;
          setMessages((prev) =>
            prev.map((m) => {
              if (m.id !== agentId) return m;
              const hasRunning = Boolean(m.toolSteps?.some((s) => s.status === "running"));
              const settledSteps = hasRunning
                ? m.toolSteps?.map((s) =>
                    s.status === "running"
                      ? {
                          ...s,
                          status: (aborted || sawTurnError ? "error" : "done") as "error" | "done",
                          ...(aborted && !s.summary ? { summary: "Stopped before completion." } : {}),
                        }
                      : s,
                  )
                : m.toolSteps;
              const markStopped = aborted && !m.error;
              const hasOpenApproval = Boolean(
                m.approvals?.some((a) => a.status === "pending" || a.status === "submitting"),
              );
              const settledApprovals = hasOpenApproval
                ? m.approvals?.map((a) =>
                    a.status === "pending" || a.status === "submitting"
                      ? { ...a, status: (aborted ? "cancelled" : "expired") as "cancelled" | "expired", error: undefined }
                      : a,
                  )
                : m.approvals;
              if (!hasRunning && !markStopped && !hasOpenApproval && finalThinkingSec === undefined) return m;
              return {
                ...m,
                ...(settledSteps ? { toolSteps: settledSteps } : {}),
                ...(settledApprovals ? { approvals: settledApprovals } : {}),
                ...(markStopped ? { stopped: true } : {}),
                ...(finalThinkingSec !== undefined ? { thinkingDurationSec: finalThinkingSec } : {}),
              };
            }),
          );
          if (mutatedInTurn && !commitSeen && !aborted) {
            onWorkspaceMutatedRef.current();
            window.dispatchEvent(new Event("tina:tasks-changed"));
          }
          abortRef.current = null;
          inflightRef.current = null;
          writeScopedInflightTurn(scopeKey, null);
          setBusy(false);
          setPhase(null);
          setActiveTool(null);
          if (resumeTurnId && initialToolSteps.length > 0 && !aborted && !sawTurnError) {
            const hydrateController = new AbortController();
            const prevHydrate = resumeHydrateAbortRef.current as AbortController | null;
            prevHydrate?.abort();
            resumeHydrateAbortRef.current = hydrateController;
            void sessionHistory(sessionId, hydrateController.signal)
              .then((res) => {
                if (!mountedRef.current || hydrateController.signal.aborted || sessionRef.current !== sessionId) {
                  return;
                }
                const turns = extractSessionTurns(res);
                if (turns.length < priorTurnCount + 2) return;
                for (let i = turns.length - 1; i >= 0; i -= 1) {
                  const t = turns[i];
                  if (t && t.role !== "user") {
                    const meta = hydrateHistoryTurnMeta(t);
                    if (meta.toolSteps && meta.toolSteps.some((s) => s.data)) {
                      setMessages((prev) =>
                        prev.map((m) => {
                          if (m.id !== agentId) return m;
                          const merged = mergeResumedToolSteps(m.toolSteps, meta.toolSteps);
                          return merged ? { ...m, toolSteps: merged } : m;
                        }),
                      );
                    }
                    break;
                  }
                }
              })
              .catch(() => undefined);
          }
          if (!aborted && !openRef.current) {
            emitWebToast({
              message: sawTurnError
                ? "Knowledge Copilot encountered an error"
                : "Tina finished replying in Knowledge Copilot",
              tone: sawTurnError ? "error" : "success",
            });
          }
        }
      }
    },
    [],
  );

  // Hydrate persisted Knowledge Copilot session for this space & seamlessly resume any in-flight SSE turn
  useEffect(() => {
    // Null abortRef before aborting so switching spaces / unmount keeps sessionStorage intact
    const prevAbort = abortRef.current;
    abortRef.current = null;
    prevAbort?.abort();
    historyRef.current?.abort();
    historyRef.current = null;
    inflightRef.current = null;

    const storedSession = readScopedSession(scope);
    const savedInflight = readScopedInflightTurn(scope);
    const activeSessionId = storedSession ?? savedInflight?.session ?? makeSessionId(slug);
    const matchingInflight = savedInflight && savedInflight.session === activeSessionId ? savedInflight : null;

    setBusy(false);
    setPhase(null);
    setActiveTool(null);
    setSession(activeSessionId);
    setMessages([]);
    setOpenSourcesIds({});
    setActiveArtifactMsgId(null);
    artifactTriggerRef.current = null;
    setMentionedItems([]);
    closePickersRef.current();
    setIncludeSchedule(false);

    if (!storedSession && !matchingInflight) return;

    const histController = new AbortController();
    historyRef.current = histController;

    void (async () => {
      let mapped: CopilotMsg[] = [];
      try {
        const res = await sessionHistory(activeSessionId, histController.signal);
        if (histController.signal.aborted) return;
        mapped = extractSessionTurns(res).map((t, idx) => ({
          id: `${activeSessionId}-${idx}`,
          role: t.role === "user" ? "user" : "agent",
          text: stripContextBlocks(t.text || ""),
          ...(t.role === "user" ? {} : hydrateHistoryTurnMeta(t)),
        }));
      } catch {
        if (histController.signal.aborted) return;
      } finally {
        if (historyRef.current === histController) historyRef.current = null;
      }
      if (histController.signal.aborted) return;

      if (matchingInflight) {
        if (isInflightCompletedInHistory(mapped, matchingInflight)) {
          setMessages(mapped);
          writeScopedInflightTurn(scope, null);
          return;
        }
        const hasTrailingUser =
          mapped.length >= matchingInflight.priorTurnCount + 1 &&
          mapped[mapped.length - 1]?.role === "user";
        const initialPartialText = matchingInflight.lastEventId ? matchingInflight.partialText : "";
        const initialPartialThinking = matchingInflight.lastEventId ? (matchingInflight.partialThinking ?? "") : "";
        const initialOps = matchingInflight.lastEventId ? [...matchingInflight.ops] : [];
        const initialToolSteps = matchingInflight.lastEventId ? [...(matchingInflight.toolSteps ?? [])] : [];
        const initialApprovals = matchingInflight.lastEventId ? [...(matchingInflight.approvals ?? [])] : [];
        const agentId = `ca-resume-${Date.now()}`;
        setMessages([
          ...mapped,
          ...(hasTrailingUser
            ? []
            : [{ id: `cu-resume-${Date.now()}`, role: "user" as const, text: matchingInflight.displayPrompt }]),
          {
            id: agentId,
            role: "agent",
            text: initialPartialText,
            ...(initialPartialThinking ? { thinking: initialPartialThinking } : {}),
            ops: [...initialOps],
            ...(initialToolSteps.length > 0 ? { toolSteps: [...initialToolSteps] } : {}),
            ...(initialApprovals.length > 0 ? { approvals: [...initialApprovals] } : {}),
          },
        ]);
        void runCopilotStream({
          scopeKey: scope,
          sessionId: activeSessionId,
          agentId,
          prompt: matchingInflight.prompt,
          displayPrompt: matchingInflight.displayPrompt,
          active: matchingInflight.active,
          context: matchingInflight.context,
          research: matchingInflight.research,
          priorTurnCount: matchingInflight.priorTurnCount,
          initialPartialText,
          initialPartialThinking,
          initialOps,
          initialToolSteps,
          initialApprovals,
          resumeTurnId: matchingInflight.turnId,
          initialLastEventId: matchingInflight.lastEventId,
          resumeStartedAt: matchingInflight.startedAt,
        });
        return;
      }

      if (mapped.length > 0) {
        setMessages(mapped);
      }
    })();

    return () => {
      histController.abort();
      if (historyRef.current === histController) historyRef.current = null;
    };
  }, [runCopilotStream, scope, slug]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void listWorkspaceTree({ slug })
      .then((files) => {
        if (alive && Array.isArray(files)) setWorkspaceDocs(files);
      })
      .catch(() => undefined);
    void readActiveSet()
      .then((res) => {
        if (alive && Array.isArray(res?.active)) {
          setSpaces(res.active.map((w) => ({ slug: w.slug, name: w.name })));
        }
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [open, slug]);

  useEffect(() => {
    endRef.current?.scrollIntoView?.({ behavior: "smooth", block: "end" });
  }, [messages, phase]);

  useEffect(() => {
    return () => {
      // Null abortRef before aborting so unmount preserves sessionStorage in-flight turn across tab switch / F5
      const active = abortRef.current;
      abortRef.current = null;
      active?.abort();
      historyRef.current?.abort();
      historyRef.current = null;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Auto-resize composer textarea cleanly up to 140px
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [input, open]);

  const saveCopilotReply = useCallback(
    async (replyText: string, msgId?: string, titleOverride?: string) => {
      if (isReadOnly) {
        emitWebToast({ message: "Space này đang ở chế độ chỉ đọc (view-only).", tone: "info" });
        return;
      }
      const lockKey = msgId || "__slash_save__";
      if (savingIdsRef.current[lockKey]) return;
      savingIdsRef.current = { ...savingIdsRef.current, [lockKey]: true };
      setSavingIds(savingIdsRef.current);
      try {
        const { path } = await saveReplyToKnowledge({
          replyText,
          titleHint: titleOverride?.trim() || docTitle || undefined,
          slug: slug && slug !== "_global" ? slug : undefined,
        });
        if (msgId) {
          setSavedId(msgId);
          window.setTimeout(() => setSavedId((cur) => (cur === msgId ? null : cur)), 2000);
        }
        emitWebToast({ message: `Đã lưu vào Knowledge: ${path}`, tone: "success" });
        onWorkspaceMutated();
      } catch (err) {
        emitWebToast({
          message: err instanceof Error ? err.message : "Could not save reply.",
          tone: "error",
        });
      } finally {
        const next = { ...savingIdsRef.current };
        delete next[lockKey];
        savingIdsRef.current = next;
        setSavingIds(next);
      }
    },
    [docTitle, isReadOnly, onWorkspaceMutated, slug],
  );

  const resetCopilotChat = useCallback(
    (showToast = false) => {
      historyRef.current?.abort();
      historyRef.current = null;
      inflightRef.current = null;
      writeScopedInflightTurn(scope, null);
      writeScopedSession(scope, null);
      const active = abortRef.current;
      abortRef.current = null;
      active?.abort();
      setMessages([]);
      setOpenSourcesIds({});
      setActiveArtifactMsgId(null);
      artifactTriggerRef.current = null;
      setSession(makeSessionId(slug));
      setBusy(false);
      setPhase(null);
      setActiveTool(null);
      setMentionedItems([]);
      setIncludeSchedule(false);
      clearActiveSlashRef.current();
      if (showToast) emitWebToast({ message: "Đã mở cuộc trò chuyện mới", tone: "info" });
    },
    [scope, slug],
  );

  const sendPrompt = useCallback(
    async (rawText: string, opts?: { mentions?: MentionTarget[]; literal?: boolean }): Promise<boolean> => {
      const prompt = rawText.trim();
      if (!prompt || abortRef.current) return false;
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

      const compiled = opts?.literal
        ? { kind: "send" as const, displayPrompt: prompt, wirePrompt: prompt, research: false, cite: false }
        : compileSlashPrompt(prompt, { tz, docPath });
      if (compiled.kind === "instant") {
        if (compiled.commandId === "new") {
          resetCopilotChat(true);
        } else if (compiled.commandId === "schedule") {
          setIncludeSchedule((cur) => {
            const next = !cur;
            if (!next) {
              setMentionedItems((prev) => prev.filter((m) => m.kind !== "schedule"));
            }
            emitWebToast({
              message: next ? "Đã bật ngữ cảnh lịch họp hôm nay" : "Đã tắt ngữ cảnh lịch họp hôm nay",
              tone: "info",
            });
            return next;
          });
        } else if (compiled.commandId === "save") {
          const lastAgent = [...messagesRef.current].reverse().find((m) => m.role === "agent" && m.text.trim());
          if (!lastAgent) {
            emitWebToast({ message: "Chưa có câu trả lời nào của Tina để lưu.", tone: "info" });
          } else {
            void saveCopilotReply(lastAgent.text, lastAgent.id);
          }
        }
        return false;
      }
      if (compiled.kind === "error") {
        emitWebToast({ message: compiled.message, tone: "error" });
        return false;
      }

      historyRef.current?.abort();
      historyRef.current = null;

      const mentionCtx = compileMentionContext(opts?.mentions ?? []);
      const priorTurnCount = messagesRef.current.length;
      const userId = `cu-${Date.now()}`;
      const agentId = `ca-${Date.now() + 1}`;
      writeScopedSession(scope, session);

      setMessages((prev) => [
        ...prev,
        {
          id: userId,
          role: "user",
          text: compiled.displayPrompt,
          mentions: opts?.mentions?.length ? opts.mentions : undefined,
        },
        { id: agentId, role: "agent", text: "", ops: [] },
      ]);

      const contextHeader = docPath
        ? `[Context: Space "${workspaceName}"${slug ? ` (slug: ${slug})` : ""}, open page "${docPath}"${isReadOnly ? " (view-only)" : ""}]`
        : `[Context: Space "${workspaceName}"${slug ? ` (slug: ${slug})` : ""}]`;
      const groundedPrompt = [contextHeader, compiled.wirePrompt, mentionCtx.contextBlock]
        .filter(Boolean)
        .join("\n\n");

      const focusPayload: FocusPayload | null = docPath
        ? { kind: "file", ref: `@file:${docPath}` }
        : slug && slug !== "_global"
          ? { kind: "workspace", slug }
          : mentionCtx.fallbackFocus;
      const effectiveIncludeSchedule = includeSchedule || mentionCtx.includeSchedule;

      await runCopilotStream({
        scopeKey: scope,
        sessionId: session,
        agentId,
        prompt: groundedPrompt,
        displayPrompt: compiled.displayPrompt,
        active: focusPayload ?? undefined,
        research: compiled.research || undefined,
        priorTurnCount,
        context: {
          tz,
          surface: { list: "files", tab: { kind: docPath ? "doc" : "workspace" } },
          focus: focusPayload,
          ...(effectiveIncludeSchedule ? { include: { schedule: true } } : {}),
        },
      });
      return true;
    },
    [docPath, workspaceName, slug, isReadOnly, session, scope, includeSchedule, resetCopilotChat, runCopilotStream, saveCopilotReply],
  );

  // Auto-send seeded prompts (e.g., "Ask Tina to summarize this file", quote selections, or Connections Map).
  // If a reply is already streaming, preserve the seeded prompt in the composer instead of dropping it silently.
  useEffect(() => {
    if (!open || !initialPrompt) return;
    const text = initialPrompt;
    onConsumeInitialPrompt?.();
    if (abortRef.current) {
      setInput((prev) => (prev.trim() ? `${prev.trimEnd()}\n\n${text}` : text));
    } else {
      void sendPrompt(text);
    }
  }, [open, initialPrompt, onConsumeInitialPrompt, sendPrompt]);

  const targetLabel = docTitle || (docPath ? friendlyPageTitle(docPath) : workspaceName);

  const quickPrompts = useMemo<QuickPromptItem[]>(
    () => [
      {
        id: "summarize",
        icon: "fileText",
        title: docPath ? "Summarize page" : "Summarize space",
        shortLabel: docPath ? "Summarize" : "Summarize space",
        subtitle: docPath
          ? "Key points, decisions & open questions"
          : "Overview of top pages and themes",
        prompt: docPath
          ? `Summarize "${targetLabel}" in clear bullet points with key decisions and open questions.`
          : `Give me an overview of the most important pages in ${workspaceName}.`,
      },
      {
        id: "actions",
        icon: "listChecks",
        title: "Find action items",
        shortLabel: "Action items",
        subtitle: docPath
          ? "Extract tasks, owners & next steps"
          : "Open tasks and follow-ups across pages",
        prompt: docPath
          ? `List all action items and owners mentioned in "${targetLabel}"${isReadOnly ? " (do not modify view-only pages)" : ""}.`
          : `List open tasks and follow-ups across ${workspaceName}.`,
      },
      {
        id: "links",
        icon: "network",
        title: "Suggest links",
        shortLabel: "Suggest links",
        subtitle: docPath
          ? "Related pages to connect & clarify"
          : "Discover pages that belong together",
        prompt: docPath
          ? `Suggest related pages in ${workspaceName} to link with "${targetLabel}" and ways to make this page clearer.`
          : `Suggest which pages in ${workspaceName} are related and should be connected.`,
      },
    ],
    [docPath, isReadOnly, targetLabel, workspaceName],
  );

  const respondToApproval = useCallback(
    async (approvalId: string, decision: ToolApprovalDecision) => {
      if (submittingApprovalsRef.current.has(approvalId)) return;
      const turn = messagesRef.current.find(
        (m) => m.role === "agent" && m.approvals?.some((a) => a.approval_id === approvalId),
      );
      const approval = turn?.approvals?.find((a) => a.approval_id === approvalId);
      if (!turn || !approval) return;
      const isResume = typeof decision === "object" && decision.decision === "resume";
      const canResume = Boolean(
        isResume &&
          approval.resumable &&
          approval.interrupt_id &&
          (approval.status === "pending" || approval.status === "expired" || approval.status === "cancelled"),
      );
      if (!isResume && approval.status !== "pending") return;
      if (isResume && !canResume) return;

      const prevStatus = approval.status;
      const targetSession = sessionRef.current;
      submittingApprovalsRef.current.add(approvalId);
      setMessages((prev) =>
        prev.map((m) =>
          m.id === turn.id
            ? {
                ...m,
                approvals: m.approvals?.map((a) =>
                  a.approval_id === approvalId ? { ...a, status: "submitting", error: undefined } : a,
                ),
              }
            : m,
        ),
      );

      try {
        const res = await fetch("/api/chat/approval", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildApprovalResponseBody(targetSession, approval, decision)),
        });
        if (res.status === 409) {
          throw new Error("Worker restarted — start a new resume turn to reopen this approval card.");
        }
        if (!res.ok) throw new Error(`Approval failed (${res.status})`);
        // Keep `submitting` until SSE delivers refreshed `tool-approval-request` or `tool-approval-resolved`.
      } catch (err) {
        if (!mountedRef.current || sessionRef.current !== targetSession) return;
        const errorMsg =
          err instanceof Error && err.message.startsWith("Worker restarted")
            ? err.message
            : "Could not send your decision. Try again.";
        setMessages((prev) =>
          prev.map((m) =>
            m.id === turn.id
              ? {
                  ...m,
                  approvals: m.approvals?.map((a) =>
                    a.approval_id === approvalId && a.status === "submitting"
                      ? { ...a, status: prevStatus, error: errorMsg }
                      : a,
                  ),
                }
              : m,
          ),
        );
      } finally {
        submittingApprovalsRef.current.delete(approvalId);
      }
    },
    [],
  );

  const handleOpenUiFollowUp = useCallback(
    (p: string) => sendPrompt(p, { literal: true }),
    [sendPrompt],
  );

  const handleCopy = useCallback(async (msgId: string, text: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(openuiToMarkdown(text));
      setCopiedId(msgId);
      emitWebToast("Copied response to clipboard");
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedId((cur) => (cur === msgId ? null : cur));
      }, 1800);
    } catch {
      /* ignore clipboard denial */
    }
  }, []);

  const submitCopilot = useCallback(() => {
    const trimmed = pickers.composeSlashPrompt(input);
    if (!trimmed || busy) return;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    const precheck = compileSlashPrompt(trimmed, { tz, docPath });
    if (precheck.kind === "error") {
      emitWebToast({ message: precheck.message, tone: "error" });
      return;
    }
    const activeMentions = mentionedItems;
    setInput("");
    closePickers();
    pickers.clearActiveSlash();
    if (precheck.kind !== "instant") {
      setMentionedItems([]);
    }
    void sendPrompt(trimmed, { mentions: activeMentions });
  }, [busy, closePickers, docPath, input, mentionedItems, pickers, sendPrompt]);

  submitRef.current = submitCopilot;
  instantSlashRef.current = (cmd) => {
    void sendPrompt(cmd.command);
  };

  const handleSubmit = (e?: FormEvent) => {
    e?.preventDefault();
    submitCopilot();
  };

  const hasContextualFollowUps = useMemo(
    () =>
      buildFollowUpSuggestionsForMessages({
        messages,
        isReadOnly,
        surface: "knowledge",
        docPath: docPath ?? undefined,
      }).length > 0,
    [docPath, isReadOnly, messages],
  );

  const lastMessageId = messages[messages.length - 1]?.id;
  const { copilotArtifacts, copilotArtifactList } = useMemo(() => {
    const map = new Map<string, AskArtifact>();
    const list: AskArtifact[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (!msg || msg.role !== "agent" || !msg.text.trim()) continue;
      let prevUser = "";
      for (let j = i - 1; j >= 0; j -= 1) {
        if (messages[j]?.role === "user") {
          prevUser = messages[j].text;
          break;
        }
      }
      const art = extractMessageArtifact({
        messageId: msg.id,
        text: msg.text,
        userPrompt: prevUser,
        sources: msg.sources,
        toolSteps: msg.toolSteps,
        streaming: busy && msg.id === lastMessageId,
      });
      if (art) {
        map.set(msg.id, art);
        list.push(art);
      }
    }
    return { copilotArtifacts: map, copilotArtifactList: list };
  }, [busy, lastMessageId, messages]);

  if (!open) return null;

  const activeCopilotArtifact = activeArtifactMsgId ? copilotArtifacts.get(activeArtifactMsgId) ?? null : null;

  return (
    <aside className={styles.copilotDrawer} aria-label="Ask Tina assistant">
      <ChatAmbientGlow
        variant="drawer"
        mode={messages.length === 0 ? "idle" : "quiet"}
        active={busy}
      />
      <header className={styles.copilotHead}>
        <div className={styles.copilotIdentity}>
          <span className={styles.copilotBrandIcon} aria-hidden="true">
            <TinaPetAvatar size={30} state={busy ? "thinking" : "idle"} animated={busy} />
          </span>
          <div className={styles.copilotHeadingMeta}>
            <div className={styles.copilotTitleRow}>
              <span className={styles.copilotTitle}>Ask Tina</span>
              {busy ? (
                <span className={styles.copilotLiveBadge}>
                  <span className={styles.copilotLiveDot} aria-hidden="true" />
                  Live
                </span>
              ) : isReadOnly ? (
                <span className={styles.copilotReadonlyPill}>View-only</span>
              ) : null}
            </div>
            <div className={styles.copilotSub} title={devView && docPath ? docPath : targetLabel}>
              <WebIcon name={docPath ? "fileText" : "layers"} size={11} />
              <span>{docPath ? `Reading ${targetLabel}` : `Space · ${workspaceName}`}</span>
            </div>
          </div>
        </div>

        <div className={styles.copilotHeadActions}>
          {onOpenFullAsk && (
            <button
              type="button"
              className={styles.copilotIconBtn}
              title="Open full-screen Ask Tina"
              aria-label="Open full-screen Ask Tina"
              onClick={() =>
                onOpenFullAsk(
                  docPath
                    ? `Help me work on "${targetLabel}" in ${workspaceName}.`
                    : `Help me explore ${workspaceName}.`,
                )
              }
            >
              <WebIcon name="externalLink" size={14} />
            </button>
          )}
          <button
            type="button"
            className={styles.copilotIconBtn}
            title="Start a new chat"
            aria-label="Start a new chat"
            disabled={messages.length === 0 && !busy}
            onClick={() => resetCopilotChat(false)}
          >
            <WebIcon name="refresh" size={14} />
          </button>
          <button
            type="button"
            className={styles.copilotIconBtn}
            title="Close Ask Tina"
            aria-label="Close Ask Tina"
            onClick={onClose}
          >
            <WebIcon name="close" size={15} />
          </button>
        </div>
      </header>

      <div className={styles.copilotFeed}>
        {messages.length === 0 ? (
          <div className={styles.copilotEmpty}>
            <h3 className={styles.copilotHeroTitle}>
              {docPath ? `Ask about ${targetLabel}` : `How can I help with ${workspaceName}?`}
            </h3>
            <p className={styles.copilotHeroDesc}>
              {isReadOnly
                ? `Explore ${targetLabel}, cross-check past meetings, and surface answers instantly.`
                : `Compare notes with past meetings, find decisions, or draft edits — updates sync here automatically.`}
            </p>

            <div className={styles.copilotStarterList} role="group" aria-label="Suggested prompts">
              {quickPrompts.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={styles.copilotStarterCard}
                  disabled={busy}
                  onClick={() => void sendPrompt(item.prompt)}
                >
                  <span className={styles.copilotStarterIcon} aria-hidden="true">
                    <WebIcon name={item.icon} size={15} />
                  </span>
                  <span className={styles.copilotStarterCopy}>
                    <span className={styles.copilotStarterTitle}>{item.title}</span>
                    <span className={styles.copilotStarterSub}>{item.subtitle}</span>
                  </span>
                  <span className={styles.copilotStarterArrow} aria-hidden="true">
                    <WebIcon name="chevronRight" size={14} />
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className={styles.copilotThread}>
            {messages.map((m, idx) => {
              const isStreamingThis = busy && m.role === "agent" && m.id === lastMessageId;

              if (m.role === "user") {
                const extraMentions = m.mentions?.filter((mt) => !m.text.includes(`@${mt.label}`)) ?? [];
                return (
                  <div key={m.id} className={styles.copilotTurnUser}>
                    {extraMentions.length > 0 && (
                      <div className="ux u451-sent-mentions" aria-label="Message context">
                        {extraMentions.map((mt) => (
                          <span key={mt.id} className="u451-sent-m" title={`${mt.role}: ${mt.docPath || mt.label}`}>
                            @{mt.label}
                          </span>
                        ))}
                      </div>
                    )}
                    <div className={styles.copilotBubbleUser}>{m.text}</div>
                  </div>
                );
              }

              const retryPreviousPrompt = () => {
                if (busy) return;
                for (let i = idx - 1; i >= 0; i--) {
                  const userMsg = messages[i];
                  if (userMsg?.role === "user") {
                    void sendPrompt(userMsg.text, { mentions: userMsg.mentions });
                    return;
                  }
                }
              };

              const hasSources = hasValidSources(m.sources);
              const sourcesOpen = Boolean(openSourcesIds[m.id]);
              const sourcesListId = `copilot-sources-${m.id}`;

              return (
                <div key={m.id} className={styles.copilotTurnAgent}>
                  <div className={styles.copilotAgentMeta}>
                    <span className={styles.copilotAgentAvatar} aria-hidden="true">
                      <TinaPetAvatar
                        size={24}
                        state={deriveTinaPetState({
                          streaming: isStreamingThis,
                          hasError: Boolean(m.error),
                          hasText: Boolean(m.text),
                          isCommitted: Boolean(m.commit),
                        })}
                        animated={m.id === lastMessageId}
                      />
                    </span>
                    <span className={styles.copilotAgentName}>Tina</span>
                    {isStreamingThis && (
                      <span className={styles.copilotPhaseHint}>{phaseLabel(phase, Boolean(m.text), activeTool)}</span>
                    )}
                  </div>

                  <div className={styles.copilotAgentBody}>
                    {(() => {
                      let prevUserPrompt = "";
                      for (let j = idx - 1; j >= 0; j -= 1) {
                        if (messages[j]?.role === "user") {
                          prevUserPrompt = messages[j].text;
                          break;
                        }
                      }
                      const hasPlan = Boolean(
                        deriveExecutionPlan({
                          userPrompt: prevUserPrompt,
                          toolSteps: m.toolSteps,
                          ops: m.ops,
                          hasThinking: Boolean(m.thinking?.trim()),
                          hasAnswerText: Boolean(m.text),
                          hasCommit: Boolean(m.commit),
                          streaming: isStreamingThis,
                          hasError: Boolean(m.error),
                          stopped: Boolean(m.stopped),
                        }),
                      );
                      if (hasPlan) {
                        return (
                          <ExecutionPlanCard
                            compact
                            userPrompt={prevUserPrompt}
                            toolSteps={m.toolSteps}
                            ops={m.ops}
                            thinking={m.thinking}
                            thinkingDurationSec={m.thinkingDurationSec}
                            sources={m.sources}
                            hasThinking={Boolean(m.thinking?.trim())}
                            hasAnswerText={Boolean(m.text)}
                            hasCommit={Boolean(m.commit)}
                            streaming={isStreamingThis}
                            hasError={Boolean(m.error)}
                            stopped={Boolean(m.stopped)}
                            showRawToolNames={devView}
                          />
                        );
                      }
                      return (
                        ((m.ops && m.ops.length > 0) ||
                          (m.toolSteps && m.toolSteps.length > 0) ||
                          Boolean(m.thinking?.trim())) && (
                          <AgentActivitySteps
                            ops={m.ops}
                            toolSteps={m.toolSteps}
                            thinking={m.thinking}
                            thinkingDurationSec={m.thinkingDurationSec}
                            sources={m.sources}
                            streaming={isStreamingThis}
                            hasAnswerText={Boolean(m.text)}
                            compact
                            showRawToolNames={devView}
                          />
                        )
                      );
                    })()}

                    {m.text ? (
                      <div className={`${styles.docProse} ${styles.copilotProse}`}>
                        <ChatMarkdown
                          sources={m.sources}
                          hideWebSourcesBlock={Boolean(m.sources && m.sources.length > 0) || isStreamingThis}
                          isStreaming={isStreamingThis}
                          interactive={!busy}
                          allowFollowUp={idx === messages.length - 1}
                          canSave={!busy && !isReadOnly && slug !== "_global"}
                          canMutate={!busy && !isReadOnly && slug !== "_global"}
                          tainted={isSessionExternalTainted(messages, idx)}
                          saveSlug={slug && slug !== "_global" ? slug : undefined}
                          onCanvasSaved={onWorkspaceMutated}
                          onWorkspaceMutated={onWorkspaceMutated}
                          onFollowUp={handleOpenUiFollowUp}
                        >
                          {m.text}
                        </ChatMarkdown>
                      </div>
                    ) : isStreamingThis &&
                      !m.error &&
                      !m.thinking?.trim() &&
                      !(m.ops && m.ops.length > 0) &&
                      !(m.toolSteps && m.toolSteps.length > 0) &&
                      !m.approvals?.some((a) => a.status === "pending" || a.status === "submitting") ? (
                      <LucianThinkingText
                        compact
                        label={phaseLabel(phase, false, activeTool)}
                        lines={[
                          docPath ? `Reading ${targetLabel}` : `Grounding on ${workspaceName}`,
                          phase === "reconnecting"
                            ? "Reconnecting stream…"
                            : "Reviewing linked pages & meetings",
                        ]}
                      />
                    ) : null}

                    {!isStreamingThis && m.stopped && !m.error && (
                      <ResponseStoppedBanner
                        compact
                        disabled={busy}
                        canContinue={m.id === lastMessageId && Boolean(m.text.trim())}
                        onContinue={() =>
                          void sendPrompt("Continue from where you left off.", { literal: true })
                        }
                        onRetry={retryPreviousPrompt}
                      />
                    )}

                    {m.text && copilotArtifacts.has(m.id) && (
                      <ArtifactCard
                        artifact={copilotArtifacts.get(m.id)!}
                        active={activeArtifactMsgId === m.id}
                        compact
                        onOpen={(el) => {
                          if (el) artifactTriggerRef.current = el;
                          setActiveArtifactMsgId((cur) => (cur === m.id ? null : m.id));
                        }}
                      />
                    )}

                    {m.toolSteps && m.toolSteps.length > 0 && (() => {
                      let nextUserAnswer: string | undefined;
                      for (let k = idx + 1; k < messages.length; k += 1) {
                        if (messages[k]?.role === "user") {
                          nextUserAnswer = messages[k].text;
                          break;
                        }
                      }
                      const hasPendingApproval = Boolean(
                        m.approvals?.some((a) => a.status === "pending" || a.status === "submitting"),
                      );
                      return (
                        <ToolStepGenUiCards
                          toolSteps={m.toolSteps}
                          streaming={isStreamingThis}
                          hasAnswerText={Boolean(m.text.trim())}
                          answerText={m.text}
                          hasActivitySteps
                          hasPendingApproval={hasPendingApproval}
                          onMutated={onWorkspaceMutated}
                          onHitlAnswer={(answer) => sendPrompt(answer, { literal: true })}
                          hitlDisabled={busy}
                          isLatestAgentTurn={idx === messages.length - 1 && nextUserAnswer === undefined}
                          nextUserAnswer={nextUserAnswer}
                        />
                      );
                    })()}

                    {m.commit &&
                      !isCommitCoveredByGenUiCards(m.toolSteps, {
                        streaming: isStreamingThis,
                        hasAnswerText: Boolean(m.text.trim()),
                        answerText: m.text,
                        hasPendingApproval: Boolean(
                          m.approvals?.some((a) => a.status === "pending" || a.status === "submitting"),
                        ),
                      }) && (
                      <WorkspaceCommitCard
                        key={m.commit}
                        commit={m.commit}
                        toolSteps={m.toolSteps}
                        slug={slug}
                        compact
                        summaryLabel={
                          devView
                            ? "Updated workspace · refreshed"
                            : "Updated space · refreshed"
                        }
                      />
                    )}

                    {m.approvals && m.approvals.length > 0 && (
                      <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 8 }}>
                        {m.approvals.map((approval) => (
                          <LucianToolApprovalCard
                            key={approval.approval_id}
                            approval={approval}
                            onDecision={(id, decision) => void respondToApproval(id, decision)}
                          />
                        ))}
                      </div>
                    )}

                    {m.error && (
                      <div className={styles.copilotErr} role="alert">
                        <WebIcon name="alertTriangle" size={13} />
                        <span>{m.error}</span>
                        {!busy && (
                          <button type="button" className={styles.copilotRetryInline} onClick={retryPreviousPrompt}>
                            <WebIcon name="refresh" size={11} />
                            <span>Retry</span>
                          </button>
                        )}
                      </div>
                    )}

                    {(m.text || hasSources) && !isStreamingThis && (
                      <div className={styles.copilotActionsWrap}>
                        <div className={styles.copilotActions} role="group" aria-label="Response actions">
                          {m.text && (
                            <>
                              <button
                                type="button"
                                className={styles.copilotActBtn}
                                aria-label="Copy response"
                                title={copiedId === m.id ? "Copied" : "Copy response"}
                                onClick={() => void handleCopy(m.id, m.text)}
                              >
                                <WebIcon name={copiedId === m.id ? "check" : "copy"} size={12} />
                                <span>{copiedId === m.id ? "Copied" : "Copy"}</span>
                              </button>
                              {!isReadOnly && (
                                <button
                                  type="button"
                                  className={styles.copilotActBtn}
                                  aria-label="Save response to Knowledge"
                                  title="Save response as a Knowledge page"
                                  disabled={Boolean(savingIds[m.id])}
                                  onClick={() => void saveCopilotReply(m.text, m.id)}
                                >
                                  <WebIcon name={savedId === m.id ? "check" : "fileText"} size={12} />
                                  <span>
                                    {savingIds[m.id] ? "Saving…" : savedId === m.id ? "Saved" : "Save"}
                                  </span>
                                </button>
                              )}
                              <button
                                type="button"
                                className={styles.copilotActBtn}
                                aria-label="Retry response"
                                title="Regenerate response"
                                disabled={busy}
                                onClick={retryPreviousPrompt}
                              >
                                <WebIcon name="refresh" size={12} />
                                <span>Retry</span>
                              </button>
                            </>
                          )}
                          {hasSources && (
                            <>
                              {m.text && <span className={styles.copilotActionSep} aria-hidden="true" />}
                              <SourcesBarTrigger
                                sources={m.sources}
                                open={sourcesOpen}
                                listId={sourcesListId}
                                inline
                                compact
                                onToggle={() => toggleSourcesFor(m.id)}
                              />
                            </>
                          )}
                        </div>
                        {hasSources && (
                          <SourcesBarDrawer
                            sources={m.sources}
                            open={sourcesOpen}
                            listId={sourcesListId}
                            compact
                          />
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div ref={endRef} />
      </div>

      <div className={styles.copilotDock}>
        {messages.length > 0 && !hasContextualFollowUps && !hasActiveHitlQuestion(messages) && (
          <div className={styles.copilotQuickStrip} role="group" aria-label="Quick follow-up prompts">
            {quickPrompts.map((item) => (
              <button
                key={item.id}
                type="button"
                className={styles.copilotQuickPill}
                disabled={busy}
                onClick={() => void sendPrompt(item.prompt)}
              >
                <WebIcon name={item.icon} size={12} />
                <span>{item.shortLabel}</span>
              </button>
            ))}
          </div>
        )}

        {messages.length > 0 && hasContextualFollowUps && (
          <CopilotFollowUpBar
            messages={messages}
            active={open}
            disabled={busy}
            isReadOnly={isReadOnly}
            surface="knowledge"
            docPath={docPath ?? undefined}
            variant="dock"
            onSelect={(promptText) => void sendPrompt(promptText)}
          />
        )}

        <form className={styles.copilotComposer} onSubmit={handleSubmit}>
          <LucianMentionPopover
            open={pickers.mentionOpen}
            listboxId={pickers.mentionListboxId}
            query={pickers.mentionMatch?.query ?? ""}
            items={pickers.filteredMentions}
            activeIndex={pickers.mentionActiveIdx}
            onHoverIndex={pickers.setMentionActiveIdx}
            onPick={pickers.pickMention}
            onFilterKind={pickers.setMentionFilterPrefix}
          />
          <LucianSlashPopover
            open={pickers.slashOpen}
            listboxId={pickers.slashListboxId}
            query={pickers.slashMatch?.query ?? ""}
            items={pickers.filteredSlashCommands}
            activeIndex={pickers.slashActiveIdx}
            disabledIds={disabledSlashIds}
            onHoverIndex={pickers.setSlashActiveIdx}
            onPick={pickers.pickSlashCommand}
          />
          <div className="ux u451-inline-row">
            <LucianMentionMirror
              value={input}
              mentions={mentionedItems}
              textareaRef={inputRef}
              leading={pickers.activeSlash ? <LucianSlashChip command={pickers.activeSlash} onRemove={pickers.clearActiveSlash} /> : null}
            >
              <textarea
                ref={inputRef}
                className={styles.copilotInput}
                rows={1}
                spellCheck={mentionedItems.length === 0}
                role="combobox"
                aria-label="Ask Tina a question"
                aria-autocomplete="list"
                aria-expanded={pickers.mentionOpen || pickers.slashOpen}
                aria-controls={
                  pickers.mentionOpen
                    ? pickers.mentionListboxId
                    : pickers.slashOpen
                      ? pickers.slashListboxId
                      : undefined
                }
                aria-activedescendant={pickers.activeDescendantId}
                placeholder={
                  pickers.activeSlash?.placeholder ??
                  `Ask about ${targetLabel}… (@ mention, / commands)`
                }
                value={input}
                onChange={(e) => {
                  const next = e.target.value;
                  setInput(next);
                  pickers.syncPickers(next, e.target.selectionStart ?? next.length);
                }}
                onClick={(e) => pickers.syncPickers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0)}
                onKeyUp={(e) => {
                  if (/^(ArrowLeft|ArrowRight|Home|End)$/.test(e.key)) {
                    pickers.syncPickers(e.currentTarget.value, e.currentTarget.selectionStart ?? 0);
                  }
                }}
                onBlur={pickers.handleBlur}
                onKeyDown={pickers.handleKeyDown}
              />
            </LucianMentionMirror>
          </div>
          <div className={styles.copilotComposerBar}>
            <div className={styles.copilotTriggerGroup}>
              <LucianMentionTriggerButton
                onClick={pickers.triggerMention}
                disabled={busy}
                expanded={pickers.mentionOpen}
              />
              <LucianSlashTriggerButton
                onClick={pickers.triggerSlash}
                disabled={busy}
                expanded={pickers.slashOpen}
              />
              {includeSchedule && !mentionedItems.some((m) => m.kind === "schedule") ? (
                <button
                  type="button"
                  className={styles.copilotSchedBadge}
                  title="Today's schedule attached (click to remove)"
                  onClick={() => {
                    setIncludeSchedule(false);
                    setMentionedItems((prev) => prev.filter((m) => m.kind !== "schedule"));
                  }}
                >
                  <span>Today</span>
                  <span aria-hidden="true">×</span>
                </button>
              ) : (
                <div className={styles.copilotComposerContext} title={targetLabel}>
                  <span className={styles.copilotContextDot} aria-hidden="true" />
                  <span className={styles.copilotContextText}>
                    {busy ? "Tina is writing…" : targetLabel}
                  </span>
                </div>
              )}
            </div>

            <div className={styles.copilotComposerActions}>
              {!busy && (
                <span className={styles.copilotKeyHint} aria-hidden="true">
                  ↵
                </span>
              )}
              {busy ? (
                <button
                  type="button"
                  className={styles.copilotStopBtn}
                  aria-label="Stop"
                  title="Stop generating"
                  onClick={() => {
                    inflightRef.current = null;
                    writeScopedInflightTurn(scope, null);
                    abortRef.current?.abort();
                  }}
                >
                  <WebIcon name="stop" size={12} />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  type="submit"
                  className={styles.copilotSendBtn}
                  aria-label="Send"
                  title="Send message (Enter)"
                  disabled={!input.trim() && !pickers.activeSlash}
                >
                  <WebIcon name="sendUp" size={14} strokeWidth={2.2} />
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
      {activeCopilotArtifact && (
        <ArtifactPane
          artifact={activeCopilotArtifact}
          artifacts={copilotArtifactList}
          variant="overlay"
          saving={Boolean(savingIds[activeCopilotArtifact.messageId])}
          saved={savedId === activeCopilotArtifact.messageId}
          onSelectArtifact={(msgId) => setActiveArtifactMsgId(msgId)}
          onSaveToKnowledge={
            isReadOnly
              ? undefined
              : (art) => void saveCopilotReply(art.content, art.messageId, art.title)
          }
          onCopyResult={(ok) =>
            emitWebToast(
              ok
                ? "Copied artifact Markdown to clipboard"
                : { message: "Copy unavailable", tone: "error" },
            )
          }
          onClose={() => {
            setActiveArtifactMsgId(null);
            const el = artifactTriggerRef.current;
            artifactTriggerRef.current = null;
            if (el && el.isConnected && typeof window !== "undefined") {
              window.requestAnimationFrame(() => el.focus({ preventScroll: true }));
            }
          }}
        />
      )}
    </aside>
  );
}
