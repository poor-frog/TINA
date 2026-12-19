"use client";
/** TinaCopilotProvider — Self-hosted headless CopilotKit v2 provider, tool-call GenUI renderer
 *  registry, and per-turn AG-UI runner bridge wrapping TINA's `/api/copilotkit` single-route runtime.
 *
 *  Imports only `@copilotkit/react-core/v2/context` and `@copilotkit/react-core/v2/headless` so
 *  CopilotKit's Streamdown/Lit/KaTeX UI bundle and default stylesheet are never pulled into TINA. */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { EventType, type BaseEvent, type Message } from "@ag-ui/client";
import {
  CopilotKitAgentIdContext,
  CopilotKitContext,
  CopilotKitCoreReact,
  EMPTY_SET,
  type CopilotKitContextValue,
} from "@copilotkit/react-core/v2/context";
import {
  CopilotChatConfigurationProvider,
  useAgentContext,
  useRenderToolCall,
  type ReactToolCallRenderer,
} from "@copilotkit/react-core/v2/headless";
import {
  TINA_UI_STATE_CONTEXT_DESC,
  sanitizeUiStateSnapshot,
  type TinaUiStateSnapshot,
} from "../surfaces/chatContext";
import {
  GENUI_ALLOWED_TOOLS,
  GENUI_HITL_TOOLS,
  GENUI_VIZ_TOOLS,
  TINA_TOOL_RESULT_SENTINEL,
  compactToolArgs,
  isAllowedToolUiPayload,
  normalizeUiToolName,
  parseToolResultEnvelope,
  sanitizeChatSources,
  sanitizeChatUsage,
  type ToolStepRecord,
  type ToolUiPayload,
} from "../surfaces/chatMeta";
import type {
  ChatPhase,
  ChatStreamCallbacks,
  ChatStreamRequest,
  ChatStreamResult,
  MeetingGrounding,
} from "../surfaces/chatStream";
import { parseToolApprovalRequest, parseToolApprovalResolved } from "../workbench/toolApproval";
import { ToolCardSkeleton, renderToolUiPayload } from "./ToolResultCards";
import { TinaVisualComponentsRegistry } from "./VizCards";
import { TinaHitlComponentsRegistry, ToolCardHitlContext, type ToolCardHitlContextValue } from "./HitlCards";
import cardStyles from "./ToolResultCards.module.css";

const TINA_AGENT_ID = "tina";
const COPILOT_RUNTIME_URL = "/api/copilotkit";
const GENUI_TOOL_NAMES = Array.from(GENUI_ALLOWED_TOOLS).filter(
  (n) => !GENUI_VIZ_TOOLS.has(n) && !GENUI_HITL_TOOLS.has(n),
);

const CopilotEnabledContext = createContext<boolean>(false);
const ToolCardMutationContext = createContext<(() => void) | undefined>(undefined);

interface UiStateActionsValue {
  snapshotRef: { current: TinaUiStateSnapshot | null };
  setPatch: (sourceId: string, patch: Partial<TinaUiStateSnapshot> | null) => void;
}

const UiStateActionsContext = createContext<UiStateActionsValue | null>(null);
const UiStateValueContext = createContext<TinaUiStateSnapshot | null>(null);

function mergeUiStatePatches(
  patches: Record<string, Partial<TinaUiStateSnapshot>>,
): TinaUiStateSnapshot | null {
  const merged: Record<string, unknown> = {};
  for (const key of ["shell", "knowledge", "tasks", ...Object.keys(patches).filter((k) => k !== "shell" && k !== "knowledge" && k !== "tasks")]) {
    const p = patches[key];
    if (!p) continue;
    for (const [field, value] of Object.entries(p)) {
      if (value !== undefined) merged[field] = value;
    }
  }
  return sanitizeUiStateSnapshot(merged) ?? null;
}

function TinaUiContextPublisher({ snapshot }: { snapshot: TinaUiStateSnapshot }) {
  useAgentContext({
    description: TINA_UI_STATE_CONTEXT_DESC,
    value: snapshot as unknown as Record<string, string | number | boolean | null>,
  });
  return null;
}

/** Publish a read-only UI state slice (view, active workspace/doc, tasks filter) into CopilotKit's
 *  `useAgentContext("tina.ui_state.v1")` store and fallback ref. Automatically clears on unmount. */
export function usePublishTinaUiState(
  sourceId: string,
  patch: Partial<TinaUiStateSnapshot> | null,
): void {
  const actions = useContext(UiStateActionsContext);
  const serialized = useMemo(() => (patch ? JSON.stringify(patch) : ""), [patch]);
  const latestPatchRef = useRef(patch);
  latestPatchRef.current = patch;
  useEffect(() => {
    if (!actions) return;
    actions.setPatch(sourceId, latestPatchRef.current);
  }, [actions, sourceId, serialized]);
  useEffect(() => {
    if (!actions) return;
    return () => actions.setPatch(sourceId, null);
  }, [actions, sourceId]);
}

/** Read the latest validated `TinaUiStateSnapshot` reactively (for tests/UI) + via stable ref. */
export function useTinaUiStateSnapshot(): {
  snapshot: TinaUiStateSnapshot | null;
  snapshotRef: { current: TinaUiStateSnapshot | null };
} {
  const actions = useContext(UiStateActionsContext);
  const snapshot = useContext(UiStateValueContext);
  const emptyRef = useRef<TinaUiStateSnapshot | null>(null);
  return { snapshot, snapshotRef: actions?.snapshotRef ?? emptyRef };
}

/** Non-reactive ref reader for chat stream hooks (avoids re-rendering chat on unrelated view changes). */
export function useTinaUiStateRef(): { current: TinaUiStateSnapshot | null } {
  const actions = useContext(UiStateActionsContext);
  const emptyRef = useRef<TinaUiStateSnapshot | null>(null);
  return actions?.snapshotRef ?? emptyRef;
}

/** Quietly check whether CopilotKit has already discovered & registered TINA's runtime agent
 *  without invoking `copilotkit.getAgent("tina")` (which logs `console.warn` when absent). */
export function hasReadyTinaAgent(copilotkit: CopilotKitCoreReact | null | undefined): boolean {
  if (!copilotkit) return false;
  return Boolean(copilotkit.agents?.[TINA_AGENT_ID]);
}

function getTinaAgentQuiet(copilotkit: CopilotKitCoreReact) {
  if ("agents" in copilotkit && copilotkit.agents && typeof copilotkit.agents === "object") {
    return copilotkit.agents[TINA_AGENT_ID];
  }
  return typeof copilotkit.getAgent === "function" ? copilotkit.getAgent(TINA_AGENT_ID) : undefined;
}

function CopilotToolCardRenderer({
  name,
  toolCallId,
  status,
  result,
}: {
  name: string;
  toolCallId: string;
  args: unknown;
  status: string;
  result?: string;
}): ReactElement | null {
  const onMutated = useContext(ToolCardMutationContext);
  const parsed = useMemo(
    () => (status === "complete" && typeof result === "string" && result ? parseToolResultEnvelope(result) : null),
    [result, status],
  );
  if (!parsed || parsed.ok === false || !isAllowedToolUiPayload(name, parsed.data)) return null;
  return renderToolUiPayload(parsed.data, toolCallId, { onMutated });
}

export const TINA_TOOL_RENDERERS: ReactToolCallRenderer<unknown>[] = GENUI_TOOL_NAMES.map((name) => ({
  name,
  agentId: TINA_AGENT_ID,
  render: CopilotToolCardRenderer as ReactToolCallRenderer<unknown>["render"],
}));

function keepLastMessage(messages: Message[]): Message[] {
  return messages.length > 1 ? messages.slice(-1) : messages;
}

function mintId(prefix: string): string {
  return globalThis.crypto?.randomUUID
    ? globalThis.crypto.randomUUID()
    : `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function TinaCopilotProvider({
  enabled = true,
  children,
}: {
  enabled?: boolean;
  children: ReactNode;
}) {
  // Keep a single stable provider tree & CopilotKitCoreReact instance so toggling `enabled`
  // (e.g. when workspacePilot finishes resolving) never remounts `.tina-web` or drops route state.
  const coreRef = useRef<CopilotKitCoreReact | null>(null);
  if (!coreRef.current) {
    coreRef.current = new CopilotKitCoreReact({
      runtimeUrl: enabled ? COPILOT_RUNTIME_URL : undefined,
      runtimeTransport: "single",
      deferInitialConnection: true,
      credentials: "same-origin",
      messageFilter: keepLastMessage,
      renderToolCalls: TINA_TOOL_RENDERERS,
    });
  }
  const contextValue = useMemo<CopilotKitContextValue>(
    () => ({
      copilotkit: coreRef.current!,
      showIntelligenceIndicator: false,
      executingToolCallIds: EMPTY_SET,
    }),
    [],
  );

  useEffect(() => {
    const core = coreRef.current;
    if (!core) return;
    if (enabled) {
      if (core.runtimeUrl !== COPILOT_RUNTIME_URL) {
        core.setRuntimeUrl(COPILOT_RUNTIME_URL);
      } else {
        core.connect();
      }
    } else if (core.runtimeUrl !== undefined) {
      core.setRuntimeUrl(undefined);
    }
  }, [enabled]);

  const patchesRef = useRef<Record<string, Partial<TinaUiStateSnapshot>>>({});
  const [uiSnapshot, setUiSnapshot] = useState<TinaUiStateSnapshot | null>(null);
  const uiSnapshotRef = useRef<TinaUiStateSnapshot | null>(null);
  uiSnapshotRef.current = uiSnapshot;
  const setPatch = useCallback((sourceId: string, patch: Partial<TinaUiStateSnapshot> | null) => {
    const nextPatches = { ...patchesRef.current };
    if (patch) nextPatches[sourceId] = patch;
    else delete nextPatches[sourceId];
    patchesRef.current = nextPatches;
    const merged = mergeUiStatePatches(nextPatches);
    const prevKey = uiSnapshotRef.current ? JSON.stringify(uiSnapshotRef.current) : "";
    const nextKey = merged ? JSON.stringify(merged) : "";
    if (prevKey !== nextKey) {
      uiSnapshotRef.current = merged;
      setUiSnapshot(merged);
    }
  }, []);
  const uiActionsValue = useMemo<UiStateActionsValue>(
    () => ({ snapshotRef: uiSnapshotRef, setPatch }),
    [setPatch],
  );

  return (
    <CopilotEnabledContext.Provider value={enabled}>
      <UiStateActionsContext.Provider value={uiActionsValue}>
        <UiStateValueContext.Provider value={uiSnapshot}>
          <CopilotKitAgentIdContext.Provider value={TINA_AGENT_ID}>
            <CopilotKitContext.Provider value={contextValue}>
              <CopilotChatConfigurationProvider agentId={TINA_AGENT_ID}>
                {enabled && <TinaVisualComponentsRegistry />}
                {enabled && <TinaHitlComponentsRegistry />}
                {enabled && uiSnapshot && <TinaUiContextPublisher snapshot={uiSnapshot} />}
                {children}
              </CopilotChatConfigurationProvider>
            </CopilotKitContext.Provider>
          </CopilotKitAgentIdContext.Provider>
        </UiStateValueContext.Provider>
      </UiStateActionsContext.Provider>
    </CopilotEnabledContext.Provider>
  );
}

/** Return the active CopilotKit v2 context when mounted and enabled, or `null` otherwise. */
export function useOptionalCopilotKit(): CopilotKitContextValue | null {
  const enabled = useContext(CopilotEnabledContext);
  const ctx = useContext(CopilotKitContext);
  if (!enabled || !ctx) return null;
  return ctx;
}

function selectRenderableSteps(
  steps?: ToolStepRecord[],
): Array<{ key: string; normTool: string; step: ToolStepRecord; data: ToolUiPayload }> {
  if (!steps || steps.length === 0) return [];
  const byKey = new Map<string, { key: string; normTool: string; step: ToolStepRecord; data: ToolUiPayload }>();
  steps.forEach((step, idx) => {
    if (step.status === "error" || !isAllowedToolUiPayload(step.tool, step.data)) return;
    const normTool = normalizeUiToolName(step.tool);
    const key = step.callId || `${normTool}-${idx}`;
    byKey.set(key, { key, normTool, step, data: step.data });
  });
  const all = Array.from(byKey.values());
  return all.length > 4 ? all.slice(-4) : all;
}

function selectRunningGenUiSteps(
  steps?: ToolStepRecord[],
  completedKeys?: Set<string>,
): Array<{ key: string; normTool: string }> {
  if (!steps || steps.length === 0) return [];
  const byKey = new Map<string, { key: string; normTool: string }>();
  steps.forEach((step, idx) => {
    if (step.status !== "running") return;
    const normTool = normalizeUiToolName(step.tool);
    if (!GENUI_ALLOWED_TOOLS.has(normTool)) return;
    const key = step.callId || `run-${normTool}-${idx}`;
    if (completedKeys?.has(key)) return;
    byKey.set(key, { key, normTool });
  });
  const all = Array.from(byKey.values());
  return all.length > 2 ? all.slice(-2) : all;
}

function CopilotRenderedCards({
  entries,
  running,
  onMutated,
}: {
  entries: Array<{ key: string; normTool: string; step: ToolStepRecord; data: ToolUiPayload }>;
  running: Array<{ key: string; normTool: string }>;
  onMutated?: () => void;
}) {
  const renderToolCall = useRenderToolCall();
  const nodes: ReactNode[] = [];
  for (const { key, normTool, step, data } of entries) {
    if (!isAllowedToolUiPayload(normTool, data)) continue;
    const toolArguments =
      GENUI_VIZ_TOOLS.has(normTool) || GENUI_HITL_TOOLS.has(normTool)
        ? JSON.stringify(data)
        : JSON.stringify(step.args ?? {});
    const rendered = renderToolCall({
      toolCall: {
        id: key,
        type: "function",
        function: {
          name: normTool,
          arguments: toolArguments,
        },
      },
      toolMessage: {
        id: `tr-${key}`,
        role: "tool",
        toolCallId: key,
        content: JSON.stringify({
          [TINA_TOOL_RESULT_SENTINEL]: 1,
          ok: true,
          summary: step.summary ?? "",
          data,
        }),
      },
    });
    if (rendered) {
      nodes.push(<div key={key}>{rendered}</div>);
    } else {
      const fallback = renderToolUiPayload(data, key, { onMutated });
      if (fallback) nodes.push(fallback);
    }
  }
  for (const { key, normTool } of running) {
    nodes.push(<ToolCardSkeleton key={`sk-${key}`} tool={normTool} />);
  }
  if (nodes.length === 0) return null;
  return <div className={cardStyles.stack}>{nodes}</div>;
}

/** Render up to 4 interactive GenUI cards for a message's allowlisted tool steps (via CopilotKit's
 *  `useRenderToolCall` registry when inside `TinaCopilotProvider`, or directly in isolation),
 *  plus compact shimmer skeletons while allowlisted GenUI tools are in-flight. */
export function ToolStepGenUiCards({
  toolSteps,
  onMutated,
  onHitlAnswer,
  hitlDisabled,
  isLatestAgentTurn,
  nextUserAnswer,
}: {
  toolSteps?: ToolStepRecord[];
  onMutated?: () => void;
  onHitlAnswer?: (answer: string) => void | boolean | Promise<boolean | void>;
  hitlDisabled?: boolean;
  isLatestAgentTurn?: boolean;
  nextUserAnswer?: string;
}) {
  const ctx = useOptionalCopilotKit();
  const entries = useMemo(() => selectRenderableSteps(toolSteps), [toolSteps]);
  const running = useMemo(() => {
    const doneKeys = new Set(entries.map((e) => e.key));
    const maxExtra = Math.max(0, 4 - entries.length);
    return selectRunningGenUiSteps(toolSteps, doneKeys).slice(0, maxExtra);
  }, [entries, toolSteps]);
  const hitlValue = useMemo<ToolCardHitlContextValue>(
    () => ({
      onAnswer: onHitlAnswer,
      disabled: hitlDisabled,
      isLatestAgentTurn,
      nextUserAnswer,
    }),
    [hitlDisabled, isLatestAgentTurn, nextUserAnswer, onHitlAnswer],
  );
  if (entries.length === 0 && running.length === 0) return null;
  return (
    <ToolCardMutationContext.Provider value={onMutated}>
      <ToolCardHitlContext.Provider value={hitlValue}>
        {ctx ? (
          <CopilotRenderedCards entries={entries} running={running} onMutated={onMutated} />
        ) : (
          <div className={cardStyles.stack}>
            {entries.map(({ key, data }) => renderToolUiPayload(data, key, { onMutated }))}
            {running.map(({ key, normTool }) => (
              <ToolCardSkeleton key={`sk-${key}`} tool={normTool} />
            ))}
          </div>
        )}
      </ToolCardHitlContext.Provider>
    </ToolCardMutationContext.Provider>
  );
}

async function waitForTinaAgent(copilotkit: CopilotKitCoreReact, signal: AbortSignal, timeoutMs = 1800) {
  if (signal.aborted) return undefined;
  const existing = getTinaAgentQuiet(copilotkit);
  if (existing) return existing;
  const initialStatus = copilotkit.runtimeConnectionStatus;
  if (initialStatus === "error" || (initialStatus === "disconnected" && !copilotkit.runtimeUrl)) {
    return undefined;
  }
  const deadline = Date.now() + timeoutMs;
  return new Promise<ReturnType<typeof getTinaAgentQuiet>>((resolve) => {
    let settled = false;
    const finish = (val: ReturnType<typeof getTinaAgentQuiet>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      sub?.unsubscribe();
      resolve(val);
    };
    const onAbort = () => finish(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    const sub = copilotkit.subscribe({
      onAgentsChanged: () => {
        const found = getTinaAgentQuiet(copilotkit);
        if (found) finish(found);
      },
      onRuntimeConnectionStatusChanged: ({ status }) => {
        if (status === "error" || status === "disconnected") finish(getTinaAgentQuiet(copilotkit));
      },
    });
    const timer = setTimeout(() => finish(getTinaAgentQuiet(copilotkit)), Math.max(0, deadline - Date.now()));
    const nowFound = getTinaAgentQuiet(copilotkit);
    if (nowFound) finish(nowFound);
    else if (copilotkit.runtimeConnectionStatus === "error") finish(undefined);
  });
}

function isValidPhase(raw: unknown): raw is ChatPhase | null {
  return raw === null || raw === "connecting" || raw === "working" || raw === "reconnecting" || raw === "stalled";
}

function isValidGrounding(raw: unknown): raw is MeetingGrounding {
  if (!raw || typeof raw !== "object") return false;
  const r = raw as Record<string, unknown>;
  return (
    typeof r.meetingId === "string" &&
    typeof r.title === "string" &&
    (r.source === "processed" ||
      r.source === "transcript" ||
      r.source === "saved" ||
      r.source === "empty" ||
      r.source === "prep")
  );
}

/** Execute one chat turn through CopilotKit v2 (`copilotkit.runAgent`) on a cloned per-turn agent
 *  and bridge AG-UI events into TINA's `ChatStreamCallbacks`. Returns `null` only when the runtime
 *  agent is unavailable so the caller can fall back gracefully to `/api/chat`. */
export async function runTinaCopilotTurn(
  copilotkit: CopilotKitCoreReact,
  req: ChatStreamRequest,
  cb: ChatStreamCallbacks,
  opts: { signal: AbortSignal; turnId?: string; initialLastEventId?: string | null },
): Promise<ChatStreamResult | null> {
  if (opts.signal.aborted) return { sawVisibleOutput: false, terminal: false, aborted: true };
  const sharedAgent = await waitForTinaAgent(copilotkit, opts.signal);
  if (opts.signal.aborted) return { sawVisibleOutput: false, terminal: false, aborted: true };
  if (!sharedAgent) return null;

  const runAgent = typeof sharedAgent.clone === "function" ? sharedAgent.clone() : sharedAgent;
  // Mint a unique AG-UI runId per request so reload/resume never collides in InMemoryAgentRunner;
  // pass TINA's resumable turn nonce separately via forwardedProps.turnId.
  const agUiRunId = mintId("r");
  const turnId = opts.turnId || agUiRunId;

  runAgent.threadId = req.session;
  runAgent.setMessages([
    {
      id: `u-${agUiRunId}`,
      role: "user",
      content: req.prompt,
    },
  ]);

  let sawVisibleOutput = false;
  let terminal = false;
  let runError: unknown;
  let lastHttpStatus: number | undefined;
  const toolNameById = new Map<string, string>();
  const toolArgsBuf = new Map<string, string>();
  const openToolCallIds = new Set<string>();

  const onAbort = () => {
    try {
      runAgent.abortRun();
    } catch {
      /* ignore */
    }
    try {
      const ctrl = (runAgent as unknown as { abortController?: AbortController }).abortController;
      ctrl?.abort();
    } catch {
      /* ignore */
    }
    try {
      const detach = (runAgent as unknown as { detachActiveRun?: () => Promise<void> }).detachActiveRun;
      if (typeof detach === "function") void detach.call(runAgent).catch(() => undefined);
    } catch {
      /* ignore */
    }
  };
  opts.signal.addEventListener("abort", onAbort, { once: true });

  cb.onTurnStart?.(turnId);
  cb.onStarting();
  cb.onStatus?.("connecting");

  const handleEvent = (ev: BaseEvent) => {
    if (opts.signal.aborted) return;
    const raw = ev as unknown as Record<string, unknown>;
    switch (ev.type) {
      case EventType.RUN_STARTED:
        // Wait for `tina:status` or real content before flipping connecting -> working.
        break;
      case EventType.REASONING_MESSAGE_CONTENT:
      case EventType.REASONING_MESSAGE_CHUNK: {
        const delta = typeof raw.delta === "string" ? raw.delta : "";
        if (delta) {
          sawVisibleOutput = true;
          cb.onThinking?.(delta);
        }
        break;
      }
      case EventType.TEXT_MESSAGE_CONTENT:
      case EventType.TEXT_MESSAGE_CHUNK: {
        const delta = typeof raw.delta === "string" ? raw.delta : "";
        if (delta) {
          sawVisibleOutput = true;
          cb.onDelta(delta);
        }
        break;
      }
      case EventType.TOOL_CALL_START: {
        const cid = typeof raw.toolCallId === "string" ? raw.toolCallId : "";
        const name = typeof raw.toolCallName === "string" && raw.toolCallName ? raw.toolCallName : "tool";
        if (cid) {
          openToolCallIds.add(cid);
          toolNameById.set(cid, name);
          toolArgsBuf.set(cid, "");
        }
        break;
      }
      case EventType.TOOL_CALL_ARGS: {
        const cid = typeof raw.toolCallId === "string" ? raw.toolCallId : "";
        const delta = typeof raw.delta === "string" ? raw.delta : "";
        if (cid) toolArgsBuf.set(cid, (toolArgsBuf.get(cid) ?? "") + delta);
        break;
      }
      case EventType.TOOL_CALL_END: {
        const cid = typeof raw.toolCallId === "string" ? raw.toolCallId : "";
        const name = (cid && toolNameById.get(cid)) || "tool";
        const argsRaw = cid ? toolArgsBuf.get(cid) ?? "" : "";
        let parsedArgs: Record<string, unknown> | undefined;
        if (argsRaw.trim()) {
          try {
            parsedArgs = compactToolArgs(JSON.parse(argsRaw));
          } catch {
            parsedArgs = undefined;
          }
        }
        sawVisibleOutput = true;
        cb.onToolCall?.({
          ...(cid ? { callId: cid } : {}),
          tool: name,
          ...(parsedArgs ? { args: parsedArgs } : {}),
        });
        cb.onTool(name);
        break;
      }
      case EventType.TOOL_CALL_RESULT: {
        const cid = typeof raw.toolCallId === "string" ? raw.toolCallId : "";
        if (cid) openToolCallIds.delete(cid);
        const toolName = (cid && toolNameById.get(cid)) || "";
        const decoded = parseToolResultEnvelope(raw.content);
        const ok = decoded.ok !== false;
        const safeData = ok && isAllowedToolUiPayload(toolName, decoded.data) ? decoded.data : undefined;
        sawVisibleOutput = true;
        cb.onToolResult?.({
          ...(cid ? { callId: cid } : {}),
          ok,
          ...(decoded.summary ? { summary: decoded.summary } : {}),
          ...(safeData ? { data: safeData } : {}),
        });
        break;
      }
      case EventType.CUSTOM: {
        const name = typeof raw.name === "string" ? raw.name : "";
        const val = raw.value as Record<string, unknown> | undefined;
        if (name === "tina:cursor" && val && typeof val.eventId === "string") {
          cb.onCursor?.(val.eventId);
        } else if (name === "tina:turn-start" && val && typeof val.turnId === "string") {
          cb.onTurnStart?.(val.turnId);
        } else if (name === "tina:status" && val && isValidPhase(val.phase)) {
          cb.onStatus?.(val.phase);
        } else if (name === "tina:meeting-grounding" && isValidGrounding(val)) {
          cb.onMeetingGrounding?.(val);
        } else if (name === "tina:reply" && val && typeof val.text === "string") {
          sawVisibleOutput = true;
          cb.onReply?.(val.text);
        } else if (name === "tina:approval-request") {
          const parsed = parseToolApprovalRequest(val);
          if (parsed) {
            sawVisibleOutput = true;
            cb.onApprovalRequest?.(parsed);
          }
        } else if (name === "tina:approval-resolved") {
          const parsed = parseToolApprovalResolved(val);
          if (parsed) {
            sawVisibleOutput = true;
            cb.onApprovalResolved?.(parsed);
          }
        } else if (name === "tina:commit") {
          terminal = true;
          cb.onCommit(val && typeof val.sha === "string" ? val.sha : undefined);
        } else if (name === "tina:rejected") {
          terminal = true;
          cb.onRejected();
        } else if (name === "tina:meta" && val && typeof val === "object") {
          const usage = sanitizeChatUsage(val.usage);
          const sources = sanitizeChatSources(val.sources);
          const model = typeof val.model === "string" && val.model.trim() ? val.model.trim() : undefined;
          const provider = typeof val.provider === "string" && val.provider.trim() ? val.provider.trim() : undefined;
          if (usage || sources.length > 0 || model || provider) {
            cb.onMeta?.({
              ...(usage ? { usage } : {}),
              ...(model ? { model } : {}),
              ...(provider ? { provider } : {}),
              ...(sources.length > 0 ? { sources } : {}),
            });
          }
        }
        break;
      }
      case EventType.RUN_FINISHED:
        terminal = true;
        cb.onStatus?.(null);
        if (openToolCallIds.size > 0) {
          try {
            runAgent.abortRun();
          } catch {
            /* ignore */
          }
        }
        break;
      case EventType.RUN_ERROR: {
        terminal = true;
        sawVisibleOutput = true;
        const msg = typeof raw.message === "string" && raw.message ? raw.message : "Chat request failed.";
        cb.onError(msg);
        if (openToolCallIds.size > 0) {
          try {
            runAgent.abortRun();
          } catch {
            /* ignore */
          }
        }
        break;
      }
      default:
        break;
    }
    cb.onProgress?.();
  };

  const sub = runAgent.subscribe({
    onEvent: ({ event }: { event: BaseEvent }) => handleEvent(event),
    onRunFailed: ({ error }: { error: unknown }) => {
      runError = error;
      const st = (error as { status?: unknown } | null)?.status;
      if (typeof st === "number" && Number.isFinite(st)) lastHttpStatus = st;
      if (openToolCallIds.size > 0) {
        try {
          runAgent.abortRun();
        } catch {
          /* ignore */
        }
      }
    },
  });

  try {
    const forwardedProps: Record<string, unknown> = {
      turnId,
      ...(req.active !== undefined ? { active: req.active } : {}),
      ...(req.research !== undefined ? { research: req.research } : {}),
      ...(req.context !== undefined ? { context: req.context } : {}),
      ...(opts.initialLastEventId !== undefined ? { initialLastEventId: opts.initialLastEventId } : {}),
    };
    await copilotkit.runAgent({ agent: runAgent, runId: agUiRunId, forwardedProps });
    if (opts.signal.aborted) {
      return { sawVisibleOutput, terminal: false, aborted: true };
    }
    if (!terminal && runError !== undefined && lastHttpStatus === undefined) {
      throw runError;
    }
    return {
      sawVisibleOutput,
      terminal,
      aborted: false,
      ...(lastHttpStatus !== undefined ? { lastHttpStatus } : {}),
    };
  } catch (err) {
    if (opts.signal.aborted) {
      return { sawVisibleOutput, terminal: false, aborted: true };
    }
    if (!terminal) {
      const st = (err as { status?: unknown } | null)?.status;
      if (typeof st === "number" && Number.isFinite(st)) {
        return { sawVisibleOutput, terminal: false, aborted: false, lastHttpStatus: st };
      }
      throw err;
    }
    return { sawVisibleOutput, terminal: true, aborted: false };
  } finally {
    opts.signal.removeEventListener("abort", onAbort);
    sub.unsubscribe();
  }
}
