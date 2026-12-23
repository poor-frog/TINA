import {
  parseToolApprovalRequest,
  parseToolApprovalResolved,
  type ToolApprovalRequest,
  type ToolApprovalResolved,
} from "../workbench/toolApproval";
import type { ChatContext } from "./chatContext";

/** chatStream — the resumable SSE reader for a chat turn (POST /api/chat).
 *
 *  Why this exists as its own unit: a chat turn spawns a FRESH per-dispatch agent worker (docker
 *  backend) that takes several seconds to boot before its first token. If the SSE closes during that
 *  cold-start window — or drops mid-turn on a transient proxy/network blip — the turn is NOT lost: the
 *  worker completes + commits, and its output Stream is DURABLE and id-addressable (agent-api surfaces
 *  each event's Stream cursor as the SSE `id:`). So instead of declaring "No chat output arrived before
 *  the stream closed" the moment a stream ends early, we RESUME from the last-seen cursor (Last-Event-ID)
 *  and keep rendering — gapless, mirroring /api/meeting/stream. Only a genuinely stuck turn (no output
 *  and no clean end well past a normal cold start) or a real upstream error surfaces a failure.
 *
 *  Extracted from Chat.send so the robustness logic is unit-testable against a faked fetch/SSE. */

import {
  compactToolArgs,
  sanitizeChatSources,
  sanitizeChatUsage,
  sanitizeToolUiPayload,
  type ChatSource,
  type ChatTurnMeta,
  type ChatUsage,
  type ToolCallEvent,
  type ToolResultEvent,
  type ToolStepRecord,
  type ToolStepStatus,
  type ToolUiPayload,
} from "./chatMeta";

export {
  compactToolArgs,
  sanitizeChatSources,
  sanitizeChatUsage,
  type ChatSource,
  type ChatTurnMeta,
  type ChatUsage,
  type ToolCallEvent,
  type ToolResultEvent,
  type ToolStepRecord,
  type ToolStepStatus,
  type ToolUiPayload,
};

/** A parsed SSE event off the chat stream. `type` is the discriminator; other fields are per-type. */
export type ChatStreamEvent = {
  type: string;
  text?: string;
  tool?: string;
  callId?: string;
  args?: Record<string, unknown>;
  summary?: string;
  data?: unknown;
  sha?: string;
  ok?: boolean;
  reply?: string;
  message?: string;
  meeting_id?: string;
  title?: string;
  source?: string;
  sources?: unknown[];
  usage?: unknown;
  model?: string;
  provider?: string;
};

export type MeetingGrounding = {
  meetingId: string;
  title: string;
  source: "processed" | "transcript" | "saved" | "empty" | "prep";
};

/** The live phase of a turn, surfaced so the pane is VERBOSE about what's happening instead of going
 *  silently stale: `connecting` (cold-starting the worker, no output yet) · `working` (output seen, but
 *  quiet right now — the agent is thinking / a tool is running) · `reconnecting` (the stream dropped, we
 *  are resuming from the cursor) · `stalled` (the stream is open but sending nothing — we're forcing a
 *  reconnect). `null` clears the indicator (real output is flowing or the turn ended). */
export type ChatPhase = "connecting" | "working" | "reconnecting" | "stalled";

export type ChatStreamCallbacks = {
  /** an agent message-delta with non-empty text (the first one clears the "starting" placeholder) */
  onDelta: (text: string) => void;
  /** incremental visible chain-of-thought reasoning chunk */
  onThinking?: (text: string) => void;
  /** Authoritative final text, including resolved citation links. */
  onReply?: (text: string) => void;
  /** Evidence the server selected for this turn, after checking access. */
  onMeetingGrounding?: (grounding: MeetingGrounding) => void;
  /** a tool-call step to show as an operation */
  onTool: (tool: string) => void;
  /** structured tool-call invocation with optional callId and sanitized arguments */
  onToolCall?: (ev: ToolCallEvent) => void;
  /** structured tool-result completion paired to a prior tool-call */
  onToolResult?: (ev: ToolResultEvent) => void;
  /** turn completion metadata: token usage, active model/provider, and structured web sources */
  onMeta?: (meta: ChatTurnMeta) => void;
  /** the turn committed to the workspace (terminal) */
  onCommit: (sha: string | undefined) => void;
  /** the turn was rejected by workspace.v1 governance (terminal) */
  onRejected: () => void;
  /** a done event with ok=false — model inference failed (terminal, surfaced) */
  onModelFailure: (reply: string | undefined) => void;
  /** a hard upstream error the proxy folded into the stream (terminal, surfaced) */
  onError: (message: string) => void;
  /** a TINA-gated MCP tool needs an explicit per-call owner decision */
  onApprovalRequest?: (request: ToolApprovalRequest) => void;
  /** the worker received a decision or expired the pending approval */
  onApprovalResolved?: (approval: ToolApprovalResolved) => void;
  /** we are (re)connecting and no output has shown yet — show/keep a "starting agent…" affordance */
  onStarting: () => void;
  /** the live phase changed (or a heartbeat fired while quiet) — drive a verbose status line. `null`
   *  clears it. Optional so existing callers/tests need not implement it. */
  onStatus?: (phase: ChatPhase | null) => void;
  /** a chunk was consumed — a hook for autoscroll */
  onProgress?: () => void;
  /** fired once at turn start with the turn_id nonce (minted or resumed) */
  onTurnStart?: (turnId: string) => void;
  /** fired whenever an SSE `id:` cursor arrives so callers can persist resume state across reloads */
  onCursor?: (eventId: string) => void;
};

export type ChatStreamRequest = {
  /** the built prompt for this turn */
  prompt: string;
  /** the chat session/thread id (the warm unit keys on subject+session) */
  session: string;
  /** the active center-tab grounding (legacy mirror), or undefined */
  active: unknown;
  /** the terminal-state context bundle {tz, surface, focus, include}, or undefined */
  context?: ChatContext;
  research?: boolean;
  /** Server-enforced ephemeral read-only lookup mode for Live Assist. */
  lookup_mode?: "internal" | "web";
};

/** One nonce per user turn, constant across that turn's reconnect attempts. It lets agent-api tell a
 *  NO-CURSOR retry (the stream dropped before any `id:` arrived, so Last-Event-ID is empty) from a new
 *  turn with identical text — a matching nonce re-attaches to the same turn instead of dispatching a
 *  second one. */
function mintTurnId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export type ChatStreamOptions = {
  /** injected for tests; defaults to global fetch */
  fetchImpl?: typeof fetch;
  /** override upstream POST URL (defaults to "/api/chat"; used by server-side TinaAgUiAgent) */
  endpoint?: string;
  /** extra request headers (e.g. X-API-Key when called server-side from TinaAgUiAgent) */
  extraHeaders?: Record<string, string>;
  /** cancels the in-flight fetch + the resume loop */
  signal: AbortSignal;
  /** hard cap well beyond a cold start — a turn quiet this long is genuinely stuck */
  hardTimeoutMs?: number;
  /** allow a bounded human approval window beyond the normal turn cap */
  approvalWaitMs?: number;
  /** delay between resume attempts after an early close (base for exponential backoff) */
  reconnectBackoffMs?: number;
  /** cap for exponential reconnect backoff between resume attempts */
  maxReconnectBackoffMs?: number;
  /** consecutive HTTP 5xx responses before surfacing a terminal server error instead of retrying until hardTimeoutMs */
  maxConsecutiveServerErrors?: number;
  /** while a read is outstanding, emit a `working`/`connecting` heartbeat every this-many ms so the pane
   *  never looks frozen during a long think / tool run */
  heartbeatMs?: number;
  /** no bytes for this long on an OPEN stream ⇒ treat it as STALLED and reconnect from the cursor (the
   *  fix for a silently-broken SSE that would otherwise freeze until the hard cap) */
  idleReconnectMs?: number;
  /** cap on waiting for initial HTTP response headers before aborting the attempt and retrying */
  connectTimeoutMs?: number;
  /** injected for tests so a fake clock/no real wait is possible */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** reuse an existing turn_id nonce when re-attaching after a page reload */
  turnId?: string;
  /** seed the SSE Last-Event-ID cursor when resuming an in-flight turn after a reload */
  initialLastEventId?: string | null;
};

export type ChatStreamResult = {
  /** any renderable output arrived (delta text / tool / a surfaced failure) */
  sawVisibleOutput: boolean;
  /** the turn reached a genuine end (turn-complete / commit / done / rejected / error) */
  terminal: boolean;
  /** aborted by the caller (stop button / unmount) */
  aborted: boolean;
  /** last HTTP >= 500 status seen on an unsuccessful attempt, if any */
  lastHttpStatus?: number;
};

const DEFAULT_HARD_TIMEOUT_MS = 90000;   // >> a normal cold start
const DEFAULT_APPROVAL_WAIT_MS = 135000; // the worker's 120s approval wait plus relay margin
const DEFAULT_RECONNECT_BACKOFF_MS = 800;
const DEFAULT_MAX_RECONNECT_BACKOFF_MS = 8000;
const DEFAULT_MAX_CONSECUTIVE_SERVER_ERRORS = 5;
const DEFAULT_HEARTBEAT_MS = 3500;       // "still working…" cadence during a quiet read
const DEFAULT_IDLE_RECONNECT_MS = 18000; // an OPEN-but-silent stream this long ⇒ stalled → reconnect
const DEFAULT_CONNECT_TIMEOUT_MS = 25000; // cap waiting for response headers before retrying

/** Split accumulated SSE text into complete lines, returning [lines, remainder]. */
function takeLines(buf: string): [string[], string] {
  const lines = buf.split("\n");
  const remainder = lines.pop() ?? "";
  return [lines, remainder];
}

/**
 * Stream a chat turn, resuming across early closes. Resolves when the turn genuinely ends, the caller
 * aborts, or the hard timeout elapses with no output. Throws only on a fetch/reader error that is NOT an
 * abort (the caller maps that to a visible message).
 */
export async function streamChatTurn(
  req: ChatStreamRequest,
  cb: ChatStreamCallbacks,
  opts: ChatStreamOptions,
): Promise<ChatStreamResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const endpoint = opts.endpoint ?? "/api/chat";
  const extraHeaders = opts.extraHeaders ?? {};
  const now = opts.now ?? (() => Date.now());
  const signal = opts.signal;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        if (signal.aborted || ms <= 0) {
          resolve();
          return;
        }
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
      }));
  const hardTimeoutMs = opts.hardTimeoutMs ?? (req.research ? 600000 : DEFAULT_HARD_TIMEOUT_MS);
  const approvalWaitMs = opts.approvalWaitMs ?? DEFAULT_APPROVAL_WAIT_MS;
  const backoffMs = opts.reconnectBackoffMs ?? DEFAULT_RECONNECT_BACKOFF_MS;
  const maxBackoffMs = Math.max(backoffMs, opts.maxReconnectBackoffMs ?? DEFAULT_MAX_RECONNECT_BACKOFF_MS);
  const maxConsecutiveServerErrors = Math.max(1, opts.maxConsecutiveServerErrors ?? DEFAULT_MAX_CONSECUTIVE_SERVER_ERRORS);
  const heartbeatMs = opts.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const idleReconnectMs = opts.idleReconnectMs ?? DEFAULT_IDLE_RECONNECT_MS;
  const connectTimeoutMs = opts.connectTimeoutMs ?? Math.max(idleReconnectMs, DEFAULT_CONNECT_TIMEOUT_MS);

  let sawVisibleOutput = false;
  let terminal = false;
  let lastEventId: string | null = opts.initialLastEventId ?? null;
  let consecutiveRetries = 0;
  let consecutiveServerErrors = 0;
  let lastHttpStatus: number | undefined;
  const turnId = opts.turnId || mintTurnId();
  const startedAt = now();
  let hardDeadline = startedAt + hardTimeoutMs;

  cb.onTurnStart?.(turnId);
  cb.onStarting();
  cb.onStatus?.("connecting");

  /** Read the next chunk, but never block forever: emit a `working`/`connecting` heartbeat every
   *  `heartbeatMs` while waiting, and if an OPEN stream sends NOTHING for `idleReconnectMs`, return
   *  `"stalled"` so the caller reconnects from the cursor (recovers a silently-broken SSE). Uses real
   *  timers — in tests the faked reads resolve immediately, so the timers are set-then-cleared and never
   *  fire. */
  const readOrStall = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<{ done: boolean; value?: Uint8Array } | "stalled"> => {
    let hb: ReturnType<typeof setInterval> | undefined;
    let to: ReturnType<typeof setTimeout> | undefined;
    const readPromise = reader.read();
    // Prevent unhandled promise rejection if the idle timeout wins before reader.cancel() settles.
    readPromise.catch(() => { /* handled via race or cancelled on stall */ });
    try {
      const guard = new Promise<"stalled">((resolve) => {
        hb = setInterval(() => cb.onStatus?.(sawVisibleOutput ? "working" : "connecting"), heartbeatMs);
        to = setTimeout(() => resolve("stalled"), idleReconnectMs);
      });
      return await Promise.race([readPromise, guard]);
    } finally {
      if (hb !== undefined) clearInterval(hb);
      if (to !== undefined) clearTimeout(to);
    }
  };

  const drainOnce = async (): Promise<"closed" | "terminal"> => {
    // On a RECONNECT, Last-Event-ID makes agent-api re-attach to the SAME warm unit and resume from the
    // cursor — NO second turn is dispatched. The first attempt sends no cursor (fresh dispatch).
    const attemptCtrl = new AbortController();
    const onOuterAbort = () => attemptCtrl.abort(signal.reason);
    if (signal.aborted) {
      attemptCtrl.abort(signal.reason);
    } else {
      signal.addEventListener("abort", onOuterAbort, { once: true });
    }

    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let connectTimedOut = false;
    try {
      let r: Response;
      try {
        if (connectTimeoutMs > 0) {
          connectTimer = setTimeout(() => {
            connectTimedOut = true;
            attemptCtrl.abort();
          }, connectTimeoutMs);
        }
        const reqHeaders = new Headers(extraHeaders);
        reqHeaders.set("Content-Type", "application/json");
        if (lastEventId) reqHeaders.set("Last-Event-ID", lastEventId);
        else reqHeaders.delete("Last-Event-ID");
        r = await fetchImpl(endpoint, {
          method: "POST",
          headers: reqHeaders,
          body: JSON.stringify({
            prompt: req.prompt,
            session: req.session,
            active: req.active,
            context: req.context,
            research: req.research,
            ...(req.lookup_mode ? { lookup_mode: req.lookup_mode } : {}),
            turn_id: turnId,
          }),
          signal: attemptCtrl.signal,
        });
      } catch (e) {
        if (signal.aborted) throw e;      // user stop → propagate
        if (connectTimedOut) cb.onStatus?.("stalled");
        return "closed";                  // the POST itself failed / timed out → resume from the cursor
      } finally {
        if (connectTimer !== undefined) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
      }
      if (!r.ok) {
        // 4xx is a real client/terminal error — surface it, don't retry for the whole hard cap.
        // A 5xx may be a transient gateway/upstream blip — retry with exponential backoff up to a
        // bounded consecutive-5xx cap so deterministic server failures surface promptly with status.
        if (r.status < 500) {
          terminal = true;
          const msg =
            r.status === 429
              ? "Too many requests — please wait a moment and try again. (429)"
              : `Chat request failed (${r.status})`;
          cb.onError(msg);
          return "terminal";
        }
        lastHttpStatus = r.status;
        consecutiveServerErrors += 1;
        if (consecutiveServerErrors >= maxConsecutiveServerErrors) {
          terminal = true;
          sawVisibleOutput = true;
          cb.onError(`Chat service error (${r.status}) — please try again in a moment.`);
          return "terminal";
        }
        return "closed";
      }
      consecutiveServerErrors = 0;
      lastHttpStatus = undefined;
      const reader = r.body?.getReader();
      if (!reader) return "closed";
      const dec = new TextDecoder();
      let buf = "";
      let pendingEventId: string | null = null;

      const commitPendingCursor = () => {
        if (pendingEventId) {
          lastEventId = pendingEventId;
          cb.onCursor?.(pendingEventId);
          pendingEventId = null;
        }
      };

      const processLine = (rawLine: string) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (line === "") {
          commitPendingCursor();
          return;
        }
        if (line.startsWith("id: ")) {
          const nextId = line.slice(4).trim();
          if (nextId) {
            pendingEventId = nextId;
          }
          return;
        }
        if (!line.startsWith("data: ")) return;
        let ev: ChatStreamEvent;
        try { ev = JSON.parse(line.slice(6)); } catch { return; }
        switch (ev.type) {
          case "meeting-grounding":
            if (typeof ev.meeting_id === "string" && typeof ev.title === "string" &&
                (ev.source === "processed" || ev.source === "transcript" || ev.source === "saved" ||
                 ev.source === "empty" || ev.source === "prep")) {
              cb.onMeetingGrounding?.({ meetingId: ev.meeting_id, title: ev.title, source: ev.source });
            }
            break;
          // The worker's liveness ack — emitted the moment a turn is picked up (warm or cold), long
          // before the first model token. Flips the heartbeat "Starting agent" → "Working"
          // honestly: the agent IS working, it just hasn't produced output yet.
          case "turn-accepted":
            sawVisibleOutput = true;
            cb.onStatus?.("working");
            break;
          case "message-delta":
            if (ev.text) { sawVisibleOutput = true; cb.onDelta(ev.text); }
            break;
          case "thinking-delta":
            if (ev.text) { sawVisibleOutput = true; cb.onThinking?.(ev.text); }
            break;
          case "tool-call": {
            const toolName = ev.tool ?? "tool";
            sawVisibleOutput = true;
            const compactedArgs = compactToolArgs(ev.args);
            cb.onToolCall?.({
              callId: typeof ev.callId === "string" && ev.callId ? ev.callId : undefined,
              tool: toolName,
              ...(compactedArgs ? { args: compactedArgs } : {}),
            });
            cb.onTool(toolName);
            break;
          }
          case "tool-result": {
            sawVisibleOutput = true;
            const uiData = ev.ok === false ? undefined : sanitizeToolUiPayload(ev.data);
            cb.onToolResult?.({
              callId: typeof ev.callId === "string" && ev.callId ? ev.callId : undefined,
              ok: ev.ok !== false,
              summary: typeof ev.summary === "string" && ev.summary ? ev.summary.slice(0, 600) : undefined,
              ...(uiData ? { data: uiData } : {}),
            });
            break;
          }
          case "tool-approval-request": {
            const approval = parseToolApprovalRequest(ev);
            if (approval) {
              sawVisibleOutput = true;
              hardDeadline = Math.max(hardDeadline, now() + approvalWaitMs);
              cb.onApprovalRequest?.(approval);
            }
            break;
          }
          case "tool-approval-resolved": {
            const approval = parseToolApprovalResolved(ev);
            if (approval) {
              sawVisibleOutput = true;
              cb.onApprovalResolved?.(approval);
            }
            break;
          }
          case "commit":
            terminal = true; cb.onCommit(ev.sha);
            break;
          case "rejected":
            terminal = true; cb.onRejected();
            break;
          case "turn-complete":
            terminal = true;
            break;
          case "done": {
            terminal = true;
            if (ev.ok === false) {
              sawVisibleOutput = true;
              cb.onModelFailure(ev.reply);
            } else {
              const usage = sanitizeChatUsage(ev.usage);
              const sources = sanitizeChatSources(ev.sources);
              const model = typeof ev.model === "string" && ev.model.trim() ? ev.model.trim() : undefined;
              const provider = typeof ev.provider === "string" && ev.provider.trim() ? ev.provider.trim() : undefined;
              if (usage || sources.length > 0 || model || provider) {
                cb.onMeta?.({
                  ...(usage ? { usage } : {}),
                  ...(model ? { model } : {}),
                  ...(provider ? { provider } : {}),
                  ...(sources.length > 0 ? { sources } : {}),
                });
              }
              if (typeof ev.reply === "string") {
                sawVisibleOutput = true;
                cb.onReply?.(ev.reply);
              }
            }
            break;
          }
          // A hard upstream error the proxy folded into the stream: the turn genuinely failed — surface
          // it (do NOT treat as a cold-start close to resume).
          case "error":
          case "stream-error":
            terminal = true; sawVisibleOutput = true; cb.onError(ev.message || "Chat request failed.");
            break;
          default:
            break;
        }
        // Commit the SSE `id:` cursor AFTER the event payload has been applied to caller state so
        // an immediate reload never advances Last-Event-ID past an unpersisted delta.
        commitPendingCursor();
      };

      for (;;) {
        let res: { done: boolean; value?: Uint8Array } | "stalled";
        try {
          res = await readOrStall(reader);
        } catch (e) {
          if (signal.aborted) throw e;    // user stop → propagate
          // A mid-stream read/network error (reader.read() rejected) is NOT the end of the turn — the worker
          // is still running server-side and its output Stream is durable. Reconnect from the cursor instead
          // of surfacing a raw "network error"; the outer loop's hard cap bounds the retries.
          cb.onStatus?.("reconnecting");
          try { await reader.cancel("stream-error"); } catch { /* ignore */ }
          attemptCtrl.abort();
          return terminal ? "terminal" : "closed";
        }
        if (res === "stalled") {
          // Open stream, no bytes for idleReconnectMs → force a reconnect from the cursor rather than hang.
          cb.onStatus?.("stalled");
          try { await reader.cancel("idle"); } catch { /* ignore */ }
          attemptCtrl.abort();
          return terminal ? "terminal" : "closed";
        }
        const { value: chunk, done } = res;
        if (done) {
          buf += dec.decode();
          if (buf) {
            for (const tailLine of buf.split("\n")) processLine(tailLine);
            buf = "";
            cb.onProgress?.();
          }
          commitPendingCursor();
          return terminal ? "terminal" : "closed";
        }
        if (chunk && chunk.byteLength > 0) consecutiveRetries = 0;
        buf += dec.decode(chunk, { stream: true });
        const [lines, remainder] = takeLines(buf);
        buf = remainder;
        for (const line of lines) {
          processLine(line);
        }
        cb.onProgress?.();
      }
    } finally {
      if (connectTimer !== undefined) clearTimeout(connectTimer);
      signal.removeEventListener("abort", onOuterAbort);
    }
  };

  while (!signal.aborted) {
    const outcome = await drainOnce();
    if (outcome === "terminal" || terminal) break;
    if (now() > hardDeadline) break;
    cb.onStarting();  // still waiting on the worker — keep the pane honest between attempts
    cb.onStatus?.("reconnecting");
    const delayMs = backoffMs <= 0 ? 0 : Math.min(maxBackoffMs, backoffMs * 2 ** Math.min(consecutiveRetries, 6));
    consecutiveRetries += 1;
    await sleep(delayMs);
  }

  cb.onStatus?.(null);  // turn ended (or gave up) — drop the live indicator
  return {
    sawVisibleOutput,
    terminal,
    aborted: signal.aborted,
    ...(lastHttpStatus !== undefined ? { lastHttpStatus } : {}),
  };
}
