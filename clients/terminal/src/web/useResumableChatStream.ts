"use client";
/** Shared resumable SSE chat-stream hook for Ask Tina, MeetingSidePanel, and BriefAssistantRail.
 *  Centralizes turn resume persistence, `persistedTurnCountRef` accounting, MCP tool-approval
 *  handshake (`/api/chat/approval`), abort-preserving unmount semantics, and timeout/error states. */
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { streamChatTurn, type ChatPhase, type MeetingGrounding } from "../surfaces/chatStream";
import { presentError } from "../surfaces/apiClient";
import type {
  ToolApprovalDecision,
  ToolApprovalRequest,
  ToolApprovalResolved,
  ToolApprovalState,
} from "../workbench/toolApproval";
import { writeScopedInflightTurn, type InflightAskTurn } from "./askSessionPersistence";
import { chatStreamTimeoutMessage } from "./chatComposerUtils";

export interface ResumableChatMessage {
  id: string;
  role: "user" | "agent";
  text: string;
  ops?: string[];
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
  initialOps?: string[];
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
  const inflightRef = useRef<InflightAskTurn | null>(null);
  const activeScopeKeyRef = useRef<string | null>(null);
  const inflightFlushTimerRef = useRef<number | null>(null);
  const inflightDirtyRef = useRef(false);
  const persistedTurnCountRef = useRef(0);
  const submittingApprovalsRef = useRef<Set<string>>(new Set());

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
      if (typeof window !== "undefined") {
        window.removeEventListener("pagehide", onPageHide);
      }
      flushInflightNow();
    };
  }, [flushInflightNow]);

  const abortPreservingInflight = useCallback(() => {
    // Flush the latest buffered partialText/cursor and null abortRef BEFORE aborting
    // so unmount / scope switch preserves an up-to-date sessionStorage in-flight turn.
    flushInflightNow();
    const active = abortRef.current;
    abortRef.current = null;
    active?.abort();
  }, [flushInflightNow]);

  const stopStream = useCallback((scopeKey: string) => {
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
      initialOps = [],
      resumeTurnId,
      resumeStartedAt,
      initialLastEventId = null,
    } = params;

    const writer = optionsRef.current.writeInflight ?? writeScopedInflightTurn;
    setBusy(true);
    setPhase(resumeTurnId ? "reconnecting" : "connecting");

    const controller = new AbortController();
    abortRef.current = controller;
    activeScopeKeyRef.current = scopeKey;
    clearInflightTimer();
    inflightDirtyRef.current = false;

    let sawTurnError = false;
    let sawTools = initialOps.length > 0;
    let sawCommit = false;
    let isTerminal = false;

    const persistInflight = (patch: Partial<InflightAskTurn>, immediate = false) => {
      if (controller.signal.aborted || abortRef.current !== controller) return;
      const base = inflightRef.current;
      if (!base) return;
      const next: InflightAskTurn = {
        ...base,
        ...patch,
        partialText: (patch.partialText ?? base.partialText).slice(0, 120_000),
        ops: (patch.ops ?? base.ops).slice(0, 64),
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
      const result = await streamChatTurn(
        {
          prompt,
          session,
          active,
          ...(research !== undefined ? { research } : {}),
          context,
        },
        {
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
              ops: [...initialOps],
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
          onDelta: (chunk) => {
            if (controller.signal.aborted) return;
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, text: m.text + chunk } : m)),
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
            if (controller.signal.aborted) return;
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => (m.id === agentId ? { ...m, ops: [...(m.ops ?? []), op] } : m)),
            );
            if (inflightRef.current) {
              persistInflight({ ops: [...inflightRef.current.ops, op] }, true);
            }
          },
          onApprovalRequest: (request) => {
            if (controller.signal.aborted) return;
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== agentId) return m;
                if (m.approvals?.some((a) => a.approval_id === request.approval_id)) return m;
                return {
                  ...m,
                  approvals: [...(m.approvals ?? []), { ...request, status: "pending" }],
                };
              }),
            );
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
                          ? { ...a, status: resolved.outcome, error: undefined }
                          : a,
                      ),
                    }
                  : m,
              ),
            );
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
        },
        {
          signal: controller.signal,
          turnId: resumeTurnId,
          initialLastEventId,
        },
      );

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
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== agentId) return m;
                const nextApprovals = resolveApprovals(m.approvals, "cancelled");
                const hasApprovals = Boolean(nextApprovals && nextApprovals.length > 0);
                if (!m.text && !m.error && !(m.ops && m.ops.length > 0) && !hasApprovals) {
                  return { ...m, stopped: true };
                }
                return nextApprovals !== m.approvals ? { ...m, approvals: nextApprovals } : m;
              }),
            );
          }
        } else {
          if (mountedRef.current && (sawTurnError || !isTerminal)) {
            optionsRef.current.setMessages((prev) =>
              prev.map((m) => {
                if (m.id !== agentId) return m;
                const nextApprovals = resolveApprovals(m.approvals, "expired");
                return nextApprovals !== m.approvals ? { ...m, approvals: nextApprovals } : m;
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
      if (!turn || !approval || approval.status !== "pending") return;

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
          body: JSON.stringify({
            session,
            approval_id: approvalId,
            turn_id: approval.turn_id,
            decision,
          }),
        });
        if (!response.ok) throw new Error(`Approval failed (${response.status})`);
      } catch {
        if (!mountedRef.current) return;
        if (optionsRef.current.isScopeStillActive && !optionsRef.current.isScopeStillActive(expectedScopeKey)) {
          return;
        }
        optionsRef.current.setMessages((prev) =>
          prev.map((m) =>
            m.id === turn.id
              ? {
                  ...m,
                  approvals: m.approvals?.map((a) =>
                    a.approval_id === approvalId && a.status === "submitting"
                      ? { ...a, status: "pending", error: "Could not send your decision. Try again." }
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
