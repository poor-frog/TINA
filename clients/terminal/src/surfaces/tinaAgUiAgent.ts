/** TinaAgUiAgent — AG-UI AbstractAgent adapter bridging CopilotKit Runtime (v2) directly to
 *  TINA's gateway `/agent/chat` endpoint via `streamChatTurn`.
 *
 *  Reuses TINA's resumable SSE reader (`Last-Event-ID`, `turn_id` nonce, cold-start reconnect
 *  backoff, idle stall detection, and approval wait extension) while emitting standard AG-UI
 *  `EventType` frames so `@copilotkit/react-core` hooks (`useAgent`, `useRenderTool`,
 *  `useRenderToolCall`, `useAgentContext`, `useFrontendTool`) drive TINA natively with zero
 *  Python-side CopilotKit SDK dependencies. */
import { AbstractAgent, type BaseEvent, EventType, type RunAgentInput } from "@ag-ui/client";
import { Observable } from "rxjs";
import type { ChatContext } from "./chatContext";
import {
  normalizeUiToolName,
  sanitizeUiStateSnapshot,
  TINA_TOOL_RESULT_SENTINEL,
  TINA_UI_STATE_CONTEXT_DESC,
  type TinaUiStateSnapshot,
} from "./chatMeta";
import { streamChatTurn } from "./chatStream";

function normalizeToolName(raw: string): string {
  return normalizeUiToolName(raw) || "tool";
}

function extractLastUserPrompt(messages: RunAgentInput["messages"]): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "user") continue;
    const content = (msg as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const part of content) {
        if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
          const text = (part as { text?: unknown }).text;
          if (typeof text === "string") parts.push(text);
        }
      }
      if (parts.length > 0) return parts.join("\n");
    }
  }
  return "";
}

const MAX_AGENT_CONTEXT_BYTES = 4096;

/** Extract ONLY TINA's schema-validated read-only UI state entry from CopilotKit `input.context`.
 *  Arbitrary descriptions/values from untrusted callers are dropped to prevent prompt injection. */
function extractUiStateFromAgentContext(rawContext: RunAgentInput["context"]): TinaUiStateSnapshot | undefined {
  if (!Array.isArray(rawContext)) return undefined;
  for (let i = rawContext.length - 1; i >= 0; i -= 1) {
    const entry = rawContext[i];
    if (!entry || typeof entry !== "object") continue;
    if ((entry as { description?: unknown }).description !== TINA_UI_STATE_CONTEXT_DESC) continue;
    const rawVal = (entry as { value?: unknown }).value;
    if (typeof rawVal !== "string" || !rawVal || rawVal.length > MAX_AGENT_CONTEXT_BYTES) continue;
    try {
      const parsed = JSON.parse(rawVal);
      const valid = sanitizeUiStateSnapshot(parsed);
      if (valid) return valid;
    } catch {
      continue;
    }
  }
  return undefined;
}

function extractForwarded(raw: unknown): {
  active?: unknown;
  research?: boolean;
  context?: ChatContext;
  initialLastEventId?: string | null;
  turnId?: string;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: {
    active?: unknown;
    research?: boolean;
    context?: ChatContext;
    initialLastEventId?: string | null;
    turnId?: string;
  } = {};
  if (obj.active !== undefined) out.active = obj.active;
  if (typeof obj.research === "boolean") out.research = obj.research;
  if (obj.context && typeof obj.context === "object" && !Array.isArray(obj.context)) {
    out.context = obj.context as ChatContext;
  }
  if (typeof obj.initialLastEventId === "string" || obj.initialLastEventId === null) {
    out.initialLastEventId = obj.initialLastEventId;
  }
  if (typeof obj.turnId === "string") {
    const trimmed = obj.turnId.trim();
    if (trimmed && trimmed.length <= 128) out.turnId = trimmed;
  }
  return out;
}

export interface TinaAgUiAgentConfig {
  gatewayUrl: string;
  apiKey?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  agentId?: string;
  threadId?: string;
  description?: string;
}

export class TinaAgUiAgent extends AbstractAgent {
  private readonly gatewayUrl: string;
  private readonly apiKey: string;
  private readonly outerSignal?: AbortSignal;
  private readonly fetchImpl?: typeof fetch;
  private activeAbort?: AbortController;

  constructor(config: TinaAgUiAgentConfig) {
    super({
      agentId: config.agentId ?? "tina",
      threadId: config.threadId,
      description: config.description ?? "TINA Workspace & Meeting Agent",
    });
    this.gatewayUrl = config.gatewayUrl.replace(/\/$/, "");
    this.apiKey = config.apiKey ?? "";
    this.outerSignal = config.signal;
    this.fetchImpl = config.fetchImpl;
  }

  override clone(): TinaAgUiAgent {
    const copy = new TinaAgUiAgent({
      gatewayUrl: this.gatewayUrl,
      apiKey: this.apiKey,
      signal: this.outerSignal,
      fetchImpl: this.fetchImpl,
      agentId: this.agentId,
      threadId: this.threadId,
      description: this.description,
    });
    copy.middlewares = [...this.middlewares];
    copy.messages = [...this.messages];
    copy.state = this.state;
    return copy;
  }

  override abortRun(): void {
    this.activeAbort?.abort();
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((subscriber) => {
      const threadId = input.threadId || this.threadId || `tina-${Date.now().toString(36)}`;
      const runId = input.runId || `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const prompt = extractLastUserPrompt(input.messages);
      const forwarded = extractForwarded(input.forwardedProps);
      const agentUiState = extractUiStateFromAgentContext(input.context);
      const forwardedUiState = sanitizeUiStateSnapshot(forwarded.context?.ui_state);
      const resolvedUiState = agentUiState ?? forwardedUiState;
      const mergedContext: ChatContext | undefined =
        forwarded.context || resolvedUiState
          ? {
              ...(forwarded.context ?? {}),
              ...(resolvedUiState ? { ui_state: resolvedUiState } : {}),
            }
          : undefined;

      const ctrl = new AbortController();
      this.activeAbort = ctrl;
      const onOuterAbort = () => ctrl.abort(this.outerSignal?.reason);
      if (this.outerSignal) {
        if (this.outerSignal.aborted) ctrl.abort(this.outerSignal.reason);
        else this.outerSignal.addEventListener("abort", onOuterAbort, { once: true });
      }

      const cleanupOuter = () => {
        if (this.outerSignal) {
          this.outerSignal.removeEventListener("abort", onOuterAbort);
        }
        if (this.activeAbort === ctrl) this.activeAbort = undefined;
      };

      const emit = (ev: BaseEvent) => {
        if (!subscriber.closed) subscriber.next(ev);
      };

      let textSeq = 0;
      let reasoningSeq = 0;
      let currentTextMsgId = `msg-${runId}-1`;
      let currentReasoningMsgId = `rsn-${runId}-1`;
      let textOpen = false;
      let textBuffer = "";
      let reasoningOpen = false;
      let reasoningStarted = false;
      let finished = false;
      let openToolSeq = 0;
      const startedToolIds: string[] = [];
      const seenToolIds = new Set<string>();
      const activeToolIds = new Set<string>();
      let handledToolCall = false;

      const closeReasoning = () => {
        if (reasoningOpen) {
          emit({ type: EventType.REASONING_MESSAGE_END, messageId: currentReasoningMsgId } as BaseEvent);
          reasoningOpen = false;
        }
        if (reasoningStarted) {
          emit({ type: EventType.REASONING_END, messageId: currentReasoningMsgId } as BaseEvent);
          reasoningStarted = false;
        }
      };

      const closeText = () => {
        if (textOpen) {
          emit({ type: EventType.TEXT_MESSAGE_END, messageId: currentTextMsgId } as BaseEvent);
          textOpen = false;
        }
      };

      const ensureTextOpen = () => {
        closeReasoning();
        if (!textOpen) {
          textSeq += 1;
          currentTextMsgId = `msg-${runId}-${textSeq}`;
          emit({ type: EventType.TEXT_MESSAGE_START, messageId: currentTextMsgId, role: "assistant" } as BaseEvent);
          textOpen = true;
        }
      };

      const closeActiveTools = (reason: string) => {
        if (activeToolIds.size === 0) return;
        for (const callId of Array.from(activeToolIds)) {
          activeToolIds.delete(callId);
          emit({
            type: EventType.TOOL_CALL_RESULT,
            messageId: `tr-${callId}-aborted`,
            toolCallId: callId,
            role: "tool",
            content: JSON.stringify({ [TINA_TOOL_RESULT_SENTINEL]: 1, ok: false, summary: reason }),
          } as BaseEvent);
        }
      };

      const finishError = (message: string, code?: string) => {
        if (finished) return;
        finished = true;
        closeReasoning();
        closeText();
        closeActiveTools(message || "Interrupted before tool result.");
        emit({
          type: EventType.RUN_ERROR,
          message,
          ...(code ? { code } : {}),
        } as BaseEvent);
        subscriber.complete();
      };

      const finishSuccess = (result?: unknown) => {
        if (finished) return;
        finished = true;
        closeReasoning();
        closeText();
        closeActiveTools("Stream ended before tool result.");
        emit({
          type: EventType.RUN_FINISHED,
          threadId,
          runId,
          ...(result !== undefined ? { result } : {}),
        } as BaseEvent);
        subscriber.complete();
      };

      if (!prompt.trim() && !forwarded.initialLastEventId) {
        cleanupOuter();
        finishError("Empty prompt.", "EMPTY_PROMPT");
        return;
      }

      emit({ type: EventType.RUN_STARTED, threadId, runId } as BaseEvent);

      void streamChatTurn(
        {
          prompt,
          session: threadId,
          active: forwarded.active,
          research: forwarded.research,
          context: mergedContext,
        },
        {
          onTurnStart: (turnId) => {
            emit({ type: EventType.CUSTOM, name: "tina:turn-start", value: { turnId } } as BaseEvent);
          },
          onCursor: (eventId) => {
            emit({ type: EventType.CUSTOM, name: "tina:cursor", value: { eventId } } as BaseEvent);
          },
          onStarting: () => {
            emit({ type: EventType.CUSTOM, name: "tina:status", value: { phase: "connecting" } } as BaseEvent);
          },
          onStatus: (phase) => {
            emit({ type: EventType.CUSTOM, name: "tina:status", value: { phase } } as BaseEvent);
          },
          onMeetingGrounding: (grounding) => {
            emit({ type: EventType.CUSTOM, name: "tina:meeting-grounding", value: grounding } as BaseEvent);
          },
          onThinking: (chunk) => {
            if (!chunk) return;
            closeText();
            if (!reasoningStarted) {
              reasoningSeq += 1;
              currentReasoningMsgId = `rsn-${runId}-${reasoningSeq}`;
              emit({ type: EventType.REASONING_START, messageId: currentReasoningMsgId } as BaseEvent);
              reasoningStarted = true;
            }
            if (!reasoningOpen) {
              emit({
                type: EventType.REASONING_MESSAGE_START,
                messageId: currentReasoningMsgId,
                role: "reasoning",
              } as BaseEvent);
              reasoningOpen = true;
            }
            emit({
              type: EventType.REASONING_MESSAGE_CONTENT,
              messageId: currentReasoningMsgId,
              delta: chunk,
            } as BaseEvent);
          },
          onDelta: (chunk) => {
            if (!chunk) return;
            ensureTextOpen();
            textBuffer += chunk;
            emit({
              type: EventType.TEXT_MESSAGE_CONTENT,
              messageId: currentTextMsgId,
              delta: chunk,
            } as BaseEvent);
          },
          onReply: (replyText) => {
            if (typeof replyText !== "string") return;
            if (!textBuffer && replyText) {
              ensureTextOpen();
              textBuffer = replyText;
              emit({
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: currentTextMsgId,
                delta: replyText,
              } as BaseEvent);
            } else if (replyText && replyText !== textBuffer) {
              emit({ type: EventType.CUSTOM, name: "tina:reply", value: { text: replyText } } as BaseEvent);
            }
          },
          onToolCall: (ev) => {
            handledToolCall = true;
            closeReasoning();
            closeText();
            const callId = ev.callId || `tc-${runId}-${++openToolSeq}`;
            if (seenToolIds.has(callId)) return;
            const normName = normalizeToolName(ev.tool);
            startedToolIds.push(callId);
            seenToolIds.add(callId);
            activeToolIds.add(callId);
            emit({
              type: EventType.TOOL_CALL_START,
              toolCallId: callId,
              toolCallName: normName,
              parentMessageId: currentTextMsgId,
            } as BaseEvent);
            const argsJson = JSON.stringify(ev.args ?? {});
            emit({
              type: EventType.TOOL_CALL_ARGS,
              toolCallId: callId,
              delta: argsJson,
            } as BaseEvent);
            emit({
              type: EventType.TOOL_CALL_END,
              toolCallId: callId,
            } as BaseEvent);
          },
          onTool: (tool) => {
            if (handledToolCall) {
              handledToolCall = false;
              return;
            }
            closeReasoning();
            closeText();
            const callId = `tc-${runId}-${++openToolSeq}`;
            const normName = normalizeToolName(tool);
            startedToolIds.push(callId);
            seenToolIds.add(callId);
            activeToolIds.add(callId);
            emit({
              type: EventType.TOOL_CALL_START,
              toolCallId: callId,
              toolCallName: normName,
              parentMessageId: currentTextMsgId,
            } as BaseEvent);
            emit({ type: EventType.TOOL_CALL_END, toolCallId: callId } as BaseEvent);
          },
          onToolResult: (ev) => {
            const callId = ev.callId || startedToolIds.find((id) => activeToolIds.has(id)) || `tc-${runId}-${++openToolSeq}`;
            activeToolIds.delete(callId);
            const envelope: Record<string, unknown> = { [TINA_TOOL_RESULT_SENTINEL]: 1, ok: ev.ok };
            if (ev.summary) envelope.summary = ev.summary;
            if (ev.data) envelope.data = ev.data;
            emit({
              type: EventType.TOOL_CALL_RESULT,
              messageId: `tr-${callId}`,
              toolCallId: callId,
              role: "tool",
              content: JSON.stringify(envelope),
            } as BaseEvent);
          },
          onApprovalRequest: (request) => {
            emit({ type: EventType.CUSTOM, name: "tina:approval-request", value: request } as BaseEvent);
          },
          onApprovalResolved: (approval) => {
            emit({ type: EventType.CUSTOM, name: "tina:approval-resolved", value: approval } as BaseEvent);
          },
          onMeta: (meta) => {
            emit({ type: EventType.CUSTOM, name: "tina:meta", value: meta } as BaseEvent);
          },
          onCommit: (sha) => {
            emit({ type: EventType.CUSTOM, name: "tina:commit", value: { sha } } as BaseEvent);
          },
          onRejected: () => {
            emit({ type: EventType.CUSTOM, name: "tina:rejected", value: {} } as BaseEvent);
          },
          onModelFailure: (reply) => {
            finishError(reply || "Model inference failed.", "MODEL_FAILURE");
          },
          onError: (message) => {
            finishError(message || "Chat service error.", "CHAT_ERROR");
          },
        },
        {
          endpoint: `${this.gatewayUrl}/agent/chat`,
          extraHeaders: this.apiKey ? { "X-API-Key": this.apiKey } : undefined,
          fetchImpl: this.fetchImpl,
          signal: ctrl.signal,
          turnId: forwarded.turnId || runId,
          initialLastEventId: forwarded.initialLastEventId ?? null,
        },
      )
        .then((res) => {
          if (finished || ctrl.signal.aborted) {
            if (!subscriber.closed) subscriber.complete();
            return;
          }
          if (!res.terminal && !res.aborted) {
            finishError(
              res.lastHttpStatus
                ? `Chat service error (${res.lastHttpStatus}) — please try again in a moment.`
                : "Chat stream timed out before completing.",
              res.lastHttpStatus ? `HTTP_${res.lastHttpStatus}` : "STREAM_TIMEOUT",
            );
            return;
          }
          finishSuccess({ sawVisibleOutput: res.sawVisibleOutput });
        })
        .catch((err) => {
          if (ctrl.signal.aborted || subscriber.closed) {
            if (!subscriber.closed) subscriber.complete();
            return;
          }
          finishError(err instanceof Error && err.message ? err.message : "Chat stream failed.", "STREAM_ERROR");
        })
        .finally(cleanupOuter);

      return () => {
        ctrl.abort();
        cleanupOuter();
      };
    });
  }
}
