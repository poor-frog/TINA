"use client";
/** Shared resumable SSE chat-stream hook for Ask Tina, MeetingSidePanel, and BriefAssistantRail.
 *  Centralizes turn resume persistence, `persistedTurnCountRef` accounting, MCP tool-approval
 *  handshake (`/api/chat/approval`), abort-preserving unmount semantics, and timeout/error states. */
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import {
  streamChatTurn,
  type ChatPhase,
  type ChatSource,
  type ChatStreamCallbacks,
  type ChatUsage,
  type MeetingGrounding,
  type ToolStepRecord,
} from "../surfaces/chatStream";
import { compactToolArgs, isAllowedToolUiPayload, normalizeUiToolName } from "../surfaces/chatMeta";
import { presentError } from "../surfaces/apiClient";
import { sessionHistory } from "../surfaces/sessionsApi";
import {
  buildApprovalResponseBody,
  type ToolApprovalDecision,
  type ToolApprovalRequest,
  type ToolApprovalResolved,
  type ToolApprovalState,
} from "../workbench/toolApproval";
import {
  extractSessionTurns,
  hydrateHistoryTurnMeta,
  writeScopedInflightTurn,
  type InflightAskTurn,
} from "./askSessionPersistence";
import { chatStreamTimeoutMessage } from "./chatComposerUtils";
import {
  hasReadyTinaAgent,
  runTinaCopilotTurn,
  useOptionalCopilotKit,
  useTinaUiStateRef,
} from "./TinaCopilotProvider";

/** Safely backfill GenUI `.data` onto resumed `toolSteps` from persisted `sessionHistory`.
 *  Requires overlapping `callId`s when present (or matching tool-name prefix otherwise) so a
 *  stale prior turn from an unflushed JSONL file can never clobber the current message's cards. */
export function mergeResumedToolSteps(
  existing: ToolStepRecord[] | undefined,
  hydrated: ToolStepRecord[] | undefined,
): ToolStepRecord[] | null {
  if (!existing || existing.length === 0 || !hydrated || hydrated.length === 0) return null;
  if (!hydrated.some((s) => s.data)) return null;

  const dataByCallId = new Map<string, ToolStepRecord>();
  for (const step of hydrated) {
    if (step.callId) dataByCallId.set(step.callId, step);
  }
  const existingCallIds = existing.map((s) => s.callId).filter((id): id is string => Boolean(id));
  if (existingCallIds.length > 0 && dataByCallId.size > 0) {
    const hasOverlap = existingCallIds.some((id) => dataByCallId.has(id));
    if (!hasOverlap) return null;
    let changed = false;
    const merged = existing.map((step) => {
      if (step.data || !step.callId) return step;
      const match = dataByCallId.get(step.callId);
      if (match?.data && isAllowedToolUiPayload(step.tool, match.data)) {
        changed = true;
        return { ...step, data: match.data };
      }
      return step;
    });
    return changed ? merged : null;
  }

  if (existingCallIds.length > 0 || hydrated.length < existing.length) return null;
  for (let i = 0; i < existing.length; i += 1) {
    if (normalizeUiToolName(existing[i].tool) !== normalizeUiToolName(hydrated[i].tool)) {
      return null;
    }
  }
  let changed = false;
  const merged = existing.map((step, idx) => {
    if (step.data) return step;
    const match = hydrated[idx];
    if (match?.data && isAllowedToolUiPayload(step.tool, match.data)) {
      changed = true;
      return { ...step, data: match.data };
    }
    return step;
  });
  return changed ? merged : null;
}

export interface ResumableChatMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  thinking?: string;
  thinkingDurationSec?: number;
  ops?: string[];
  toolSteps?: ToolStepRecord[];
  sources?: ChatSource[];
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  approvals?: ToolApprovalState[];
  commit?: string;
  grounding?: MeetingGrounding;
  error?: string;
  stopped?: boolean;
}

export interface RunResumableStreamParams {
  scopeKey: string;
  session: string;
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
  resumeStartedAt?: number;
  initialLastEventId?: string | null;
}

export interface ResumableChatStreamOptions<TMessage extends ResumableChatMessage> {
  setMessages: Dispatch<SetStateAction<TMessage[]>>;
  messagesRef: RefObject<TMessage[]>;
  writeInflight?: (scopeKey: string, snapshot: InflightAskTurn | null) => void;
  rejectedMessage?: string;
  modelFailureFallback?: string;
  onApprovalRequest?: (request: ToolApprovalRequest) => void;
  onApprovalResolved?: (resolved: ToolApprovalResolved) => void;
  onCommit?: (sha: string | undefined, agentId: string) => void;
  onReply?: (info: { reply: string; sawTools: boolean; sawCommit: boolean }) => void;
  onTurnComplete?: (info: {
    sawTurnError: boolean;
    aborted: boolean;
    terminal: boolean;
    sawTools: boolean;
    sawCommit: boolean;
    session: string;
    scopeKey: string;
  }) => void;
  /** Optional guard checked before applying error recovery state in `respondToApproval`. */
  isScopeStillActive?: (expectedScopeKey?: string) => boolean;
}

export function useResumableChatStream<TMessage extends ResumableChatMessage>(
  options: ResumableChatStreamOptions<TMessage>,
) {
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<ChatPhase | null>(null);

  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const resumeHydrateAbortRef = useRef<AbortController | null>(null);
  const inflightRef = useRef<InflightAskTurn | null>(null);
  const activeScopeKeyRef = useRef<string | null>(null);
  const activeSessionRef = useRef<string | null>(null);
  const inflightFlushTimerRef = useRef<number | null>(null);
  const inflightDirtyRef = useRef(false);
  const persistedTurnCountRef = useRef(0);
  const submittingApprovalsRef = useRef<Set<string>>(new Set());

  const copilotCtx = useOptionalCopilotKit();
  const copilotCtxRef = useRef(copilotCtx);
  copilotCtxRef.current = copilotCtx;
  const uiStateSnapshotRef = useTinaUiStateRef();

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const clearInflightTimer = useCallback(() => {
    if (inflightFlushTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(inflightFlushTimerRef.current);
    }
    inflightFlushTimerRef.current = null;
  }, []);

  const flushInflightNow = useCallback(() => {
    clearInflightTimer();
    if (!inflightDirtyRef.current) return;
    inflightDirtyRef.current = false;
    const scopeKey = activeScopeKeyRef.current;
    const snapshot = inflightRef.current;
    if (scopeKey && snapshot) {
      const writer = optionsRef.current.writeInflight ?? writeScopedInflightTurn;
      writer(scopeKey, snapshot);
    }
  }, [clearInflightTimer]);

  useEffect(() => {
    mountedRef.current = true;
    const onPageHide = () => flushInflightNow();
    if (typeof window !== "undefined") {
      window.addEventListener("pagehide", onPageHide);
    }
    return () => {
      mountedRef.current = false;
      resumeHydrateAbortRef.current?.abort();
      resumeHydrateAbortRef.current = null;
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onPageHide);
      }
      flushInflightNow();
    };
  }, [flushInflightNow]);

  const abortPreservingInflight = useCallback(() => {
    // Flush the latest buffered partialText/cursor and null abortRef BEFORE aborting
    // so unmount / scope switch preserves an up-to-date sessionStorage in-flight turn.
    resumeHydrateAbortRef.current?.abort();
    resumeHydrateAbortRef.current = null;
    flushInflightNow();
    const active = abortRef.current;
    abortRef.current = null;
    active?.abort();
  }, [flushInflightNow]);

  const stopStream = useCallback((scopeKey: string) => {
    resumeHydrateAbortRef.current?.abort();
    resumeHydrateAbortRef.current = null;
    clearInflightTimer();
    inflightDirtyRef.current = false;
    inflightRef.current = null;
    const writer = optionsRef.current.writeInflight ?? writeScopedInflightTurn;
    writer(scopeKey, null);
    abortRef.current?.abort();
  }, [clearInflightTimer]);

  const runStream = useCallback(async (params: RunResumableStreamParams) => {
    const {
      scopeKey,
      session,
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
      resumeStartedAt,
      initialLastEventId = null,
    } = params;

    const writer = optionsRef.current.writeInflight ?? writeScopedInflightTurn;
    setBusy(true);
    setPhase(resumeTurnId ? "reconnecting" : "connecting");

    const controller = new AbortController();
    resumeHydrateAbortRef.current?.abort();
    resumeHydrateAbortRef.current = null;
    abortRef.current = controller;
    activeScopeKeyRef.current = scopeKey;
    activeSessionRef.current = session;
    clearInflightTimer();
    inflightDirtyRef.current = false;

    let sawTurnError = false;
    let sawTools = initialOps.length > 0 || initialToolSteps.length > 0;
    let sawCommit = false;
    let isTerminal = false;
    let thinkingAccumMs = 0;
    let thinkingSegStart: number | null = initialPartialThinking ? (resumeStartedAt ?? Date.now()) : null;
    let handledCurrentToolCall = false;
    const seenToolCallIds = new Set<string>(
      initialToolSteps.map((s) => s.callId).filter((id): id is string => Boolean(id)),
    );

    const pauseThinkingSegment = (): number | undefined => {
      if (thinkingSegStart !== null) {
        thinkingAccumMs += Math.max(0, Date.now() - thinkingSegStart);
        thinkingSegStart = null;
      }
      if (thinkingAccumMs <= 0) return undefined;
      return Math.max(1, Math.round(thinkingAccumMs / 1000));
    };

    const persistInflight = (patch: Partial<InflightAskTurn>, immediate = false) => {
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
        ops: (patch.ops ?? base.ops).slice(-64),
        ...(nextToolSteps && nextToolSteps.length > 0 ? { toolSteps: nextToolSteps.slice(-32) } : {}),
        ...(nextApprovals && nextApprovals.length > 0 ? { approvals: nextApprovals.slice(-8) } : {}),
      };
      inflightRef.current = next;
      inflightDirtyRef.current = true;
      if (immediate || typeof window === "undefined") {
        flushInflightNow();
      } else if (inflightFlushTimerRef.current === null) {
        inflightFlushTimerRef.current = window.setTimeout(() => {
          flushInflightNow();
        }, 350);
      }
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
        session,
        active,
        ...(research !== undefined ? { research } : {}),
        ...(mergedContext ? { context: mergedContext } : {}),
      };
      const streamCallbacks: ChatStreamCallbacks = {
          onTurnStart: (turnId) => {
            if (controller.signal.aborted || abortRef.current !== controller) return;
            const snapshot: InflightAskTurn = {
              session,
              turnId,
              lastEventId: initialLastEventId,
              prompt,
              displayPrompt,
              active,
              context,
              ...(research !== undefined ? { research } : {}),
              priorTurnCount,
              partialText: initialPartialText,
              ...(initialPartialThinking ? { partialThinking: initialPartialThinking } : {}),
              ops: [...initialOps],
              ...(initialToolSteps.length > 0 ? { toolSteps: [...initialToolSteps] } : {}),
              ...(initialApprovals.length > 0 ? { approvals: [...initialApprovals] } : {}),
              startedAt: resumeStartedAt ?? Date.now(),
            };
            inflightRef.current = snapshot;
            inflightDirtyRef.current = false;
            clearInflightTimer();
            writer(scopeKey, snapshot);
          },
          onCursor: (eventId) => {
            const isFirstCursor = !inflightRef.current?.lastEventId;
            persistInflight({ lastEventId: eventId }, isFirstCursor);
          },
          onStarting: () => {
            if (!controller.signal.aborted) setPhase("connecting");
          },
          onStatus: (nextPhase) => {
            if (!controller.signal.aborted) setPhase(nextPhase);
          },
          onThinking: (chunk) => {
            if (controller.signal.aborted) return;
            if (thinkingSegStart === null) {
              thinkingSegStart = Date.now();
            }
            optionsRef.current.setMessages((prev) =>
              prev.map((m) =>
                m.id === agentId ? { ...m, thinking: ((m.thinking ?? "") + chunk).slice(0, 32_000) } : m,
              ),
            );
            if (inflightRef.current) {
              persistInflight(
                { partialThinking: (inflightRef.current.partialThinking ?? "") + chunk },
                false,
              );
            }
          },
          onDelta: (chunk) => {
            if (controller.signal.aborted) return;
            const dur = pauseThinkingSegment();
            optionsRef.current.setMessages((prev) =>
              prev.map((m) =>
                m.id === agentId
                  ? {
                      ...m,
                      text: m.text + chunk,
                      ...(dur !== undefined ? { thinkingDurationSec: dur } : {}),
                    }
                  : m,
              ),
            );
            if (inflightRef.current) {
              persistInflight({ partialText: inflightRef.current.partialText + chunk }, false);
            }
          },
          onMeetingGrounding: (grounding) => {
            if (controller.signal.aborted) return;
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, grounding } : m)),
            );
          },
          onTool: (op) => {
            sawTools = true;
            if (handledCurrentToolCall) {
              handledCurrentToolCall = false;
              return;
            }
            if (controller.signal.aborted) return;
            const dur = pauseThinkingSegment();
            optionsRef.current.setMessages((prev) =>
              prev.map((m) =>
                m.id === agentId
                  ? {
                      ...m,
                      ops: [...(m.ops ?? []), op],
                      ...(dur !== undefined ? { thinkingDurationSec: dur } : {}),
                    }
                  : m,
              ),
            );
            if (inflightRef.current) {
              persistInflight({ ops: [...inflightRef.current.ops, op] }, true);
            }
          },
          onToolCall: (ev) => {
            sawTools = true;
            handledCurrentToolCall = true;
            if (controller.signal.aborted) return;
            const dur = pauseThinkingSegment();
            if (ev.callId && seenToolCallIds.has(ev.callId)) return;
            if (ev.callId) seenToolCallIds.add(ev.callId);
            const compacted = compactToolArgs(ev.args);
            const record: ToolStepRecord = {
              ...(ev.callId ? { callId: ev.callId } : {}),
              tool: ev.tool,
              ...(compacted ? { args: compacted } : {}),
              status: "running",
            };
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== agentId) return m;
                const existing = m.toolSteps ?? [];
                if (record.callId && existing.some((s) => s.callId === record.callId)) {
                  return m;
                }
                return {
                  ...m,
                  ops: [...(m.ops ?? []), ev.tool],
                  toolSteps: [...existing, record],
                  ...(dur !== undefined ? { thinkingDurationSec: dur } : {}),
                };
              }),
            );
            if (inflightRef.current) {
              const cur = inflightRef.current.toolSteps ?? [];
              if (!(record.callId && cur.some((s) => s.callId === record.callId))) {
                persistInflight(
                  { ops: [...inflightRef.current.ops, ev.tool], toolSteps: [...cur, record] },
                  true,
                );
              }
            }
          },
          onToolResult: (ev) => {
            if (controller.signal.aborted) return;
            const applyResult = (steps: ToolStepRecord[] | undefined): ToolStepRecord[] | undefined => {
              if (!steps || steps.length === 0) return steps;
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
                      ...(ev.summary ? { summary: ev.summary.slice(0, 600) } : {}),
                      ...(ev.ok && isAllowedToolUiPayload(s.tool, ev.data) ? { data: ev.data } : {}),
                    }
                  : s,
              );
            };
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, toolSteps: applyResult(m.toolSteps) } : m)),
            );
            if (inflightRef.current?.toolSteps) {
              persistInflight({ toolSteps: applyResult(inflightRef.current.toolSteps) }, true);
            }
          },
          onMeta: (meta) => {
            if (controller.signal.aborted) return;
            const dur = pauseThinkingSegment();
            optionsRef.current.setMessages((prev) =>
              prev.map((m) =>
                m.id === agentId
                  ? {
                      ...m,
                      ...(meta.usage ? { usage: meta.usage } : {}),
                      ...(meta.model ? { model: meta.model } : {}),
                      ...(meta.provider ? { provider: meta.provider } : {}),
                      ...(meta.sources && meta.sources.length > 0 ? { sources: meta.sources } : {}),
                      ...(dur !== undefined ? { thinkingDurationSec: dur } : {}),
                    }
                  : m,
              ),
            );
          },
          onApprovalRequest: (request) => {
            if (controller.signal.aborted) return;
            const dur = pauseThinkingSegment();
            const upsertApproval = (list: ToolApprovalState[] | undefined): ToolApprovalState[] => {
              const cur = list ?? [];
              const idx = cur.findIndex((a) => a.approval_id === request.approval_id);
              if (idx >= 0) {
                const next = cur.slice();
                next[idx] = { ...cur[idx], ...request, status: "pending", error: undefined };
                return next;
              }
              return [...cur, { ...request, status: "pending" }];
            };
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== agentId) return m;
                return {
                  ...m,
                  ...(dur !== undefined ? { thinkingDurationSec: dur } : {}),
                  approvals: upsertApproval(m.approvals),
                };
              }),
            );
            persistInflight({ approvals: upsertApproval(inflightRef.current?.approvals) }, true);
            optionsRef.current.onApprovalRequest?.(request);
          },
          onApprovalResolved: (resolved) => {
            if (controller.signal.aborted) return;
            optionsRef.current.setMessages((prev) =>
              prev.map((m) =>
                m.id === agentId
                  ? {
                      ...m,
                      approvals: m.approvals?.map((a) =>
                        a.approval_id === resolved.approval_id
                          ? {
                              ...a,
                              status: resolved.outcome,
                              error: undefined,
                              ...(resolved.reason ? { reason: resolved.reason } : {}),
                            }
                          : a,
                      ),
                    }
                  : m,
              ),
            );
            if (inflightRef.current?.approvals?.length) {
              persistInflight(
                {
                  approvals: inflightRef.current.approvals.map((a) =>
                    a.approval_id === resolved.approval_id
                      ? {
                          ...a,
                          status: resolved.outcome,
                          error: undefined,
                          ...(resolved.reason ? { reason: resolved.reason } : {}),
                        }
                      : a,
                  ),
                },
                true,
              );
            }
            optionsRef.current.onApprovalResolved?.(resolved);
          },
          onCommit: (sha) => {
            sawCommit = true;
            if (controller.signal.aborted) return;
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, commit: sha || "saved" } : m)),
            );
            optionsRef.current.onCommit?.(sha, agentId);
          },
          onRejected: () => {
            if (controller.signal.aborted) return;
            sawTurnError = true;
            const msg = optionsRef.current.rejectedMessage ?? "Request was rejected by workspace policy.";
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, error: msg } : m)),
            );
          },
          onModelFailure: (reply) => {
            if (controller.signal.aborted) return;
            sawTurnError = true;
            const fallback = optionsRef.current.modelFailureFallback ?? "Model inference failed.";
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, error: reply || fallback } : m)),
            );
          },
          onReply: (reply) => {
            if (controller.signal.aborted) return;
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, text: reply || m.text } : m)),
            );
            if (reply) persistInflight({ partialText: reply }, true);
            optionsRef.current.onReply?.({ reply, sawTools, sawCommit });
          },
          onError: (message) => {
            if (controller.signal.aborted) return;
            sawTurnError = true;
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, error: message } : m)),
            );
          },
      };
      const streamOpts = {
        signal: controller.signal,
        turnId: resumeTurnId,
        initialLastEventId,
      };
      const activeCopilot = copilotCtxRef.current?.copilotkit;
      // Only await CopilotKit when its `tina` agent is already registered (handshake completes in a
      // few ms on mount); otherwise fall back synchronously to `/api/chat` so cold-start submits
      // and F5 resumes never block on `/info` or drop a microtask before starting the SSE turn.
      const copilotResult =
        hasReadyTinaAgent(activeCopilot)
          ? await runTinaCopilotTurn(activeCopilot!, streamReq, streamCallbacks, streamOpts)
          : null;
      const result = copilotResult ?? (await streamChatTurn(streamReq, streamCallbacks, streamOpts));

      if (result && !result.aborted && !result.terminal && !controller.signal.aborted) {
        sawTurnError = true;
        const timeoutMsg = chatStreamTimeoutMessage(result.sawVisibleOutput, result.lastHttpStatus);
        optionsRef.current.setMessages((prev) =>
          prev.map((m) => (m.id === agentId && !m.error ? { ...m, error: timeoutMsg } : m)),
        );
      } else if (result?.terminal && !controller.signal.aborted) {
        isTerminal = true;
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        sawTurnError = true;
        const msg = presentError(err).headline;
        optionsRef.current.setMessages((prev) =>
          prev.map((m) => (m.id === agentId ? { ...m, error: msg } : m)),
        );
      }
    } finally {
      if (abortRef.current === controller) {
        clearInflightTimer();
        inflightDirtyRef.current = false;
        const resolveApprovals = (
          approvals: ToolApprovalState[] | undefined,
          outcome: "cancelled" | "expired",
        ): ToolApprovalState[] | undefined => {
          if (!approvals || approvals.length === 0) return approvals;
          let changed = false;
          const next = approvals.map((a) => {
            if (a.status === "pending" || a.status === "submitting") {
              changed = true;
              return { ...a, status: outcome, error: undefined };
            }
            return a;
          });
          return changed ? next : approvals;
        };

        if (controller.signal.aborted) {
          if (mountedRef.current) {
            const abortDur = pauseThinkingSegment();
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== agentId) return m;
                const nextApprovals = resolveApprovals(m.approvals, "cancelled");
                const hasRunning = Boolean(m.toolSteps?.some((s) => s.status === "running"));
                const settledSteps = hasRunning
                  ? m.toolSteps?.map((s) =>
                      s.status === "running"
                        ? { ...s, status: "error" as const, summary: s.summary || "Stopped before completion." }
                        : s,
                    )
                  : m.toolSteps;
                const markStopped = !m.error;
                if (
                  !markStopped &&
                  nextApprovals === m.approvals &&
                  settledSteps === m.toolSteps &&
                  abortDur === undefined
                ) {
                  return m;
                }
                return {
                  ...m,
                  ...(markStopped ? { stopped: true } : {}),
                  approvals: nextApprovals,
                  ...(settledSteps ? { toolSteps: settledSteps } : {}),
                  ...(abortDur !== undefined ? { thinkingDurationSec: abortDur } : {}),
                };
              }),
            );
          }
        } else {
          if (mountedRef.current) {
            const finalDur = pauseThinkingSegment();
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== agentId) return m;
                const nextApprovals =
                  sawTurnError || !isTerminal ? resolveApprovals(m.approvals, "expired") : m.approvals;
                const hasRunning = Boolean(m.toolSteps?.some((s) => s.status === "running"));
                const settledSteps = hasRunning
                  ? m.toolSteps?.map((s) =>
                      s.status === "running" ? { ...s, status: sawTurnError ? ("error" as const) : ("done" as const) } : s,
                    )
                  : m.toolSteps;
                if (
                  nextApprovals === m.approvals &&
                  settledSteps === m.toolSteps &&
                  finalDur === undefined
                ) {
                  return m;
                }
                return {
                  ...m,
                  approvals: nextApprovals,
                  ...(settledSteps ? { toolSteps: settledSteps } : {}),
                  ...(finalDur !== undefined ? { thinkingDurationSec: finalDur } : {}),
                };
              }),
            );
          }
          if (!sawTurnError) {
            persistedTurnCountRef.current = Math.max(persistedTurnCountRef.current, priorTurnCount) + 2;
          }
        }
        abortRef.current = null;
        inflightRef.current = null;
        activeScopeKeyRef.current = null;
        writer(scopeKey, null);
        if (mountedRef.current) {
          setBusy(false);
          setPhase(null);
        }
        if (resumeTurnId && initialToolSteps.length > 0 && !controller.signal.aborted && !sawTurnError) {
          const hydrateController = new AbortController();
          const prevHydrate = resumeHydrateAbortRef.current as AbortController | null;
          prevHydrate?.abort();
          resumeHydrateAbortRef.current = hydrateController;
          void sessionHistory(session, hydrateController.signal)
            .then((res) => {
              if (!mountedRef.current || hydrateController.signal.aborted || activeSessionRef.current !== session) {
                return;
              }
              const turns = extractSessionTurns(res);
              if (turns.length < priorTurnCount + 2) return;
              for (let i = turns.length - 1; i >= 0; i -= 1) {
                const t = turns[i];
                if (t && t.role !== "user") {
                  const meta = hydrateHistoryTurnMeta(t);
                  if (meta.toolSteps && meta.toolSteps.some((s) => s.data)) {
                    optionsRef.current.setMessages((prev) =>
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
        optionsRef.current.onTurnComplete?.({
          sawTurnError,
          aborted: controller.signal.aborted,
          terminal: isTerminal,
          sawTools,
          sawCommit,
          session,
          scopeKey,
        });
      }
    }
  }, [clearInflightTimer, flushInflightNow]);

  const respondToApproval = useCallback(
    async (
      approvalId: string,
      decision: ToolApprovalDecision,
      session: string,
      expectedScopeKey?: string,
    ) => {
      if (submittingApprovalsRef.current.has(approvalId)) return;
      const turn = optionsRef.current.messagesRef.current?.find(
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
      submittingApprovalsRef.current.add(approvalId);
      optionsRef.current.setMessages((prev) =>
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
        const response = await fetch("/api/chat/approval", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(buildApprovalResponseBody(session, approval, decision)),
        });
        if (response.status === 409) {
          throw new Error("Worker restarted — start a new resume turn to reopen this approval card.");
        }
        if (!response.ok) throw new Error(`Approval failed (${response.status})`);
        // Never optimistically mark `resume` as resolved/green: keep `submitting` until the live
        // worker emits a refreshed `tool-approval-request` (or `tool-approval-resolved`) over SSE.
      } catch (err) {
        if (!mountedRef.current) return;
        if (optionsRef.current.isScopeStillActive && !optionsRef.current.isScopeStillActive(expectedScopeKey)) {
          return;
        }
        const errorMsg =
          err instanceof Error && err.message.startsWith("Worker restarted")
            ? err.message
            : "Could not send your decision. Try again.";
        optionsRef.current.setMessages((prev) =>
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

  return {
    busy,
    setBusy,
    phase,
    setPhase,
    abortRef,
    inflightRef,
    persistedTurnCountRef,
    runStream,
    respondToApproval,
    stopStream,
    abortPreservingInflight,
  };
}
