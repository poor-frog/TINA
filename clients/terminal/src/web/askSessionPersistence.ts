/** askSessionPersistence — URL + sessionStorage persistence for Ask Tina's active conversation
 *  and in-flight resumable SSE turn across tab navigation and full page reloads (F5). */
import type { ChatContext } from "../surfaces/chatContext";
import {
  compactToolArgs,
  isAllowedToolUiPayload,
  sanitizeChatSources,
  sanitizeChatUsage,
  sanitizeToolUiPayload,
  type ChatSource,
  type ChatUsage,
  type ToolStepRecord,
} from "../surfaces/chatMeta";
import type { SessionTurn } from "../surfaces/sessionsApi";
import type { ToolApprovalState } from "../workbench/toolApproval";

export const ACTIVE_ASK_SESSION_KEY = "tina.ask.activeSession.v1";
export const INFLIGHT_ASK_TURN_KEY = "tina.ask.inflightTurn.v1";
export const SCOPED_SESSION_PREFIX = "tina.ask.scopedSession.v1.";
export const SCOPED_INFLIGHT_PREFIX = "tina.ask.scopedInflight.v1.";
export const KNOWLEDGE_COPILOT_OPEN_KEY = "tina.knowledge.copilotOpen.v1";

/** Stay well inside agent-api's 900s CHAT_TURN_HEAD_TTL_SEC so stale records never re-dispatch. */
export const INFLIGHT_TURN_MAX_AGE_MS = 10 * 60_000;

export interface InflightAskTurn {
  session: string;
  turnId: string;
  lastEventId: string | null;
  prompt: string;
  displayPrompt: string;
  active?: unknown;
  context?: ChatContext;
  research?: boolean;
  priorTurnCount: number;
  partialText: string;
  partialThinking?: string;
  ops: string[];
  toolSteps?: ToolStepRecord[];
  approvals?: ToolApprovalState[];
  startedAt: number;
}

export function meetingAskScope(meetingId: string): string {
  return `meeting:${meetingId}`;
}

export function prepAskScope(meetingId: string): string {
  return `prep:${meetingId}`;
}

export function knowledgeAskScope(slug?: string): string {
  return `knowledge:${slug || "personal"}`;
}

export function sanitizeToolSteps(
  raw: unknown,
  opts: { includeData?: boolean } = { includeData: true },
): ToolStepRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolStepRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const tool = typeof rec.tool === "string" && rec.tool.trim() ? rec.tool.trim().slice(0, 120) : "";
    if (!tool) continue;
    const callId = typeof rec.callId === "string" && rec.callId.trim() ? rec.callId.trim().slice(0, 128) : undefined;
    const args = compactToolArgs(rec.args);
    const summary = typeof rec.summary === "string" && rec.summary.trim() ? rec.summary.trim().slice(0, 600) : undefined;
    const status: ToolStepRecord["status"] =
      rec.status === "running" || rec.status === "done" || rec.status === "error"
        ? rec.status
        : rec.ok === false
          ? "error"
          : "done";
    const cleanData =
      opts.includeData === false || status === "error" ? undefined : sanitizeToolUiPayload(rec.data);
    const data = cleanData && isAllowedToolUiPayload(tool, cleanData) ? cleanData : undefined;
    out.push({
      ...(callId ? { callId } : {}),
      tool,
      ...(args && Object.keys(args).length > 0 ? { args } : {}),
      status,
      ...(summary ? { summary } : {}),
      ...(data ? { data } : {}),
    });
    if (out.length >= 32) break;
  }
  return out;
}

const VALID_APPROVAL_STATUSES = new Set<ToolApprovalState["status"]>([
  "pending",
  "submitting",
  "approved",
  "denied",
  "transformed",
  "resumed",
  "expired",
  "cancelled",
]);

export function sanitizeInflightApprovals(raw: unknown): ToolApprovalState[] {
  if (!Array.isArray(raw)) return [];
  const out: ToolApprovalState[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const approval_id = typeof rec.approval_id === "string" ? rec.approval_id.trim().slice(0, 128) : "";
    const turn_id = typeof rec.turn_id === "string" ? rec.turn_id.trim().slice(0, 128) : "";
    const server = typeof rec.server === "string" ? rec.server.trim().slice(0, 64) : "";
    const tool = typeof rec.tool === "string" ? rec.tool.trim().slice(0, 128) : "";
    const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 160) : "";
    const description = typeof rec.description === "string" ? rec.description.slice(0, 500) : "";
    const message = typeof rec.message === "string" ? rec.message.slice(0, 500) : "";
    const rawStatus = rec.status as ToolApprovalState["status"];
    if (!approval_id || !turn_id || !server || !tool || !title || !VALID_APPROVAL_STATUSES.has(rawStatus)) continue;
    const parameters: ToolApprovalState["parameters"] = [];
    if (Array.isArray(rec.parameters)) {
      for (const p of rec.parameters.slice(0, 20)) {
        if (!p || typeof p !== "object") continue;
        const pr = p as Record<string, unknown>;
        const name = typeof pr.name === "string" ? pr.name.slice(0, 128) : "";
        const display_name = typeof pr.display_name === "string" ? pr.display_name.slice(0, 128) : name;
        const value = typeof pr.value === "string" ? pr.value.slice(0, 1000) : "";
        if (!name) continue;
        parameters.push({
          name,
          display_name,
          value,
          ...(typeof pr.editable === "boolean" ? { editable: pr.editable } : {}),
          ...(typeof pr.redacted === "boolean" ? { redacted: pr.redacted } : {}),
        });
      }
    }
    let editable_arguments: Record<string, unknown> | undefined;
    if (
      rec.editable_arguments &&
      typeof rec.editable_arguments === "object" &&
      !Array.isArray(rec.editable_arguments) &&
      Object.keys(rec.editable_arguments as Record<string, unknown>).length <= 64
    ) {
      try {
        const encoded = JSON.stringify(rec.editable_arguments);
        if (encoded && encoded.length <= 16 * 1024) {
          editable_arguments = JSON.parse(encoded) as Record<string, unknown>;
        }
      } catch {
        editable_arguments = undefined;
      }
    }
    const interrupt_id =
      typeof rec.interrupt_id === "string" && rec.interrupt_id.trim()
        ? rec.interrupt_id.trim().slice(0, 256)
        : undefined;
    const resumable = typeof rec.resumable === "boolean" ? rec.resumable : undefined;
    const reason = typeof rec.reason === "string" && rec.reason.trim() ? rec.reason.trim().slice(0, 240) : undefined;
    // If reload interrupted an in-flight POST, revert "submitting" to "pending" so the user can retry.
    const status: ToolApprovalState["status"] = rawStatus === "submitting" ? "pending" : rawStatus;
    const expires_at =
      typeof rec.expires_at === "number" && Number.isInteger(rec.expires_at)
        ? rec.expires_at
        : Date.now() + 120_000;
    out.push({
      type: "tool-approval-request",
      ...(rec.version === 2 ? { version: 2 as const } : {}),
      approval_id,
      turn_id,
      server,
      tool,
      title,
      description,
      message,
      parameters,
      ...(editable_arguments ? { editable_arguments } : {}),
      ...(interrupt_id ? { interrupt_id } : {}),
      ...(resumable !== undefined ? { resumable } : {}),
      ...(reason ? { reason } : {}),
      expires_at,
      status,
    });
    if (out.length >= 8) break;
  }
  return out;
}

export interface HydratedHistoryFields {
  ops?: string[];
  thinking?: string;
  toolSteps?: ToolStepRecord[];
  sources?: ChatSource[];
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  commit?: string;
}

export function hydrateHistoryTurnMeta(turn: SessionTurn): HydratedHistoryFields {
  const out: HydratedHistoryFields = {};
  if (typeof turn.commit === "string" && turn.commit) out.commit = turn.commit;
  if (typeof turn.thinking === "string" && turn.thinking.trim()) {
    out.thinking = turn.thinking.slice(0, 16_000);
  }
  const toolSteps = sanitizeToolSteps(turn.tool_steps);
  if (toolSteps.length > 0) {
    out.toolSteps = toolSteps;
    out.ops = toolSteps.map((s) => s.tool);
  } else if (Array.isArray(turn.ops) && turn.ops.length > 0) {
    const names = turn.ops
      .map((op) => {
        if (typeof op === "string") return op;
        if (op && typeof op === "object") {
          const rec = op as Record<string, unknown>;
          if (typeof rec.tool === "string" && rec.tool) return rec.tool;
          if (typeof rec.label === "string" && rec.label) return rec.label;
        }
        return "";
      })
      .filter(Boolean);
    if (names.length > 0) out.ops = names;
  }
  const sources = sanitizeChatSources(turn.sources);
  if (sources.length > 0) out.sources = sources;
  const usage = sanitizeChatUsage(turn.usage);
  if (usage) out.usage = usage;
  if (typeof turn.model === "string" && turn.model.trim()) out.model = turn.model.trim();
  if (typeof turn.provider === "string" && turn.provider.trim()) out.provider = turn.provider.trim();
  return out;
}

export function extractSessionTurns(raw: unknown): SessionTurn[] {
  if (Array.isArray(raw)) {
    return raw as SessionTurn[];
  }
  if (raw && typeof raw === "object" && Array.isArray((raw as { turns?: unknown }).turns)) {
    return (raw as { turns: SessionTurn[] }).turns;
  }
  return [];
}

export function isInflightCompletedInHistory(
  mapped: ReadonlyArray<{ role: string; text: string }>,
  inflight: InflightAskTurn,
): boolean {
  const lastTurn = mapped[mapped.length - 1];
  return (
    mapped.length >= inflight.priorTurnCount + 2 &&
    lastTurn?.role === "agent" &&
    Boolean(lastTurn.text.trim())
  );
}

export function readAskSessionFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const sp = new URLSearchParams(window.location.search);
    if (sp.get("nav") !== "ask") return null;
    const raw = (sp.get("session") || "").trim();
    return raw ? raw.slice(0, 128) : null;
  } catch {
    return null;
  }
}

export function readStoredAskSession(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = (window.sessionStorage.getItem(ACTIVE_ASK_SESSION_KEY) || "").trim();
    return raw ? raw.slice(0, 128) : null;
  } catch {
    return null;
  }
}

export function writeStoredAskSession(sessionId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (sessionId && sessionId.trim()) {
      window.sessionStorage.setItem(ACTIVE_ASK_SESSION_KEY, sessionId.trim().slice(0, 128));
    } else {
      window.sessionStorage.removeItem(ACTIVE_ASK_SESSION_KEY);
    }
  } catch {
    /* ignore storage errors */
  }
}

export function syncAskSessionUrl(sessionId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (url.pathname !== "/" || url.searchParams.get("nav") !== "ask") return;
    if (sessionId && sessionId.trim()) {
      url.searchParams.set("session", sessionId.trim().slice(0, 128));
    } else {
      url.searchParams.delete("session");
    }
    const next = `${url.pathname}?${url.searchParams.toString()}${url.hash}`;
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (current !== next) {
      window.history.replaceState(window.history.state, "", next);
    }
  } catch {
    /* ignore sandboxed history */
  }
}

function readInflightByKey(storageKey: string, nowMs: number = Date.now()): InflightAskTurn | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<InflightAskTurn> | null;
    if (
      !parsed ||
      typeof parsed.session !== "string" ||
      !parsed.session.trim() ||
      typeof parsed.turnId !== "string" ||
      !parsed.turnId.trim() ||
      typeof parsed.prompt !== "string" ||
      !parsed.prompt.trim() ||
      typeof parsed.startedAt !== "number" ||
      !Number.isFinite(parsed.startedAt) ||
      nowMs - parsed.startedAt > INFLIGHT_TURN_MAX_AGE_MS ||
      nowMs - parsed.startedAt < -60_000
    ) {
      window.sessionStorage.removeItem(storageKey);
      return null;
    }
    return {
      session: parsed.session,
      turnId: parsed.turnId,
      lastEventId: typeof parsed.lastEventId === "string" && parsed.lastEventId ? parsed.lastEventId : null,
      prompt: parsed.prompt,
      displayPrompt: typeof parsed.displayPrompt === "string" && parsed.displayPrompt ? parsed.displayPrompt : parsed.prompt,
      active: parsed.active,
      context: parsed.context,
      research: Boolean(parsed.research),
      priorTurnCount: typeof parsed.priorTurnCount === "number" && parsed.priorTurnCount >= 0 ? parsed.priorTurnCount : 0,
      partialText: typeof parsed.partialText === "string" ? parsed.partialText : "",
      ...(typeof parsed.partialThinking === "string" && parsed.partialThinking
        ? { partialThinking: parsed.partialThinking.slice(0, 32_000) }
        : {}),
      ops: Array.isArray(parsed.ops) ? parsed.ops.filter((v): v is string => typeof v === "string") : [],
      ...(Array.isArray(parsed.toolSteps) && parsed.toolSteps.length > 0
        ? { toolSteps: sanitizeToolSteps(parsed.toolSteps, { includeData: false }) }
        : {}),
      ...(Array.isArray(parsed.approvals) && parsed.approvals.length > 0
        ? { approvals: sanitizeInflightApprovals(parsed.approvals) }
        : {}),
      startedAt: parsed.startedAt,
    };
  } catch {
    try {
      window.sessionStorage.removeItem(storageKey);
    } catch {
      /* ignore */
    }
    return null;
  }
}

function writeInflightByKey(storageKey: string, turn: InflightAskTurn | null): void {
  if (typeof window === "undefined") return;
  try {
    if (!turn) {
      window.sessionStorage.removeItem(storageKey);
      return;
    }
    const sanitized: InflightAskTurn = {
      ...turn,
      partialText: turn.partialText.slice(0, 120_000),
      ...(turn.partialThinking ? { partialThinking: turn.partialThinking.slice(0, 32_000) } : {}),
      ops: turn.ops.slice(-64),
      ...(turn.toolSteps && turn.toolSteps.length > 0
        ? { toolSteps: sanitizeToolSteps(turn.toolSteps.slice(-32), { includeData: false }) }
        : {}),
      ...(turn.approvals && turn.approvals.length > 0
        ? { approvals: sanitizeInflightApprovals(turn.approvals.slice(-8)) }
        : {}),
    };
    window.sessionStorage.setItem(storageKey, JSON.stringify(sanitized));
  } catch {
    // Quota fallback: preserve cursor & turnId by dropping large args/thinking/partialText
    if (turn) {
      try {
        const slim: InflightAskTurn = {
          session: turn.session,
          turnId: turn.turnId,
          lastEventId: turn.lastEventId,
          prompt: turn.prompt.slice(0, 8_000),
          displayPrompt: turn.displayPrompt.slice(0, 4_000),
          active: turn.active,
          context: turn.context,
          research: turn.research,
          priorTurnCount: turn.priorTurnCount,
          partialText: turn.partialText.slice(0, 8_000),
          ops: turn.ops.slice(-24),
          ...(turn.toolSteps && turn.toolSteps.length > 0
            ? {
                toolSteps: turn.toolSteps.slice(-16).map((s) => ({
                  ...(s.callId ? { callId: s.callId } : {}),
                  tool: s.tool,
                  status: s.status,
                })),
              }
            : {}),
          startedAt: turn.startedAt,
        };
        window.sessionStorage.setItem(storageKey, JSON.stringify(slim));
      } catch {
        /* ignore unrecoverable storage quota errors */
      }
    }
  }
}

export function readInflightAskTurn(nowMs: number = Date.now()): InflightAskTurn | null {
  return readInflightByKey(INFLIGHT_ASK_TURN_KEY, nowMs);
}

export function writeInflightAskTurn(turn: InflightAskTurn | null): void {
  writeInflightByKey(INFLIGHT_ASK_TURN_KEY, turn);
}

export function readScopedSession(scope: string): string | null {
  if (typeof window === "undefined" || !scope) return null;
  try {
    const raw = (window.sessionStorage.getItem(`${SCOPED_SESSION_PREFIX}${scope}`) || "").trim();
    return raw ? raw.slice(0, 128) : null;
  } catch {
    return null;
  }
}

export function writeScopedSession(scope: string, sessionId: string | null): void {
  if (typeof window === "undefined" || !scope) return;
  const key = `${SCOPED_SESSION_PREFIX}${scope}`;
  try {
    if (sessionId && sessionId.trim()) {
      window.sessionStorage.setItem(key, sessionId.trim().slice(0, 128));
    } else {
      window.sessionStorage.removeItem(key);
    }
  } catch {
    /* ignore storage errors */
  }
}

export function readScopedInflightTurn(scope: string, nowMs: number = Date.now()): InflightAskTurn | null {
  if (!scope) return null;
  return readInflightByKey(`${SCOPED_INFLIGHT_PREFIX}${scope}`, nowMs);
}

export function writeScopedInflightTurn(scope: string, turn: InflightAskTurn | null): void {
  if (!scope) return;
  writeInflightByKey(`${SCOPED_INFLIGHT_PREFIX}${scope}`, turn);
}

export function readKnowledgeCopilotOpen(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.sessionStorage.getItem(KNOWLEDGE_COPILOT_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeKnowledgeCopilotOpen(open: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (open) window.sessionStorage.setItem(KNOWLEDGE_COPILOT_OPEN_KEY, "1");
    else window.sessionStorage.removeItem(KNOWLEDGE_COPILOT_OPEN_KEY);
  } catch {
    /* ignore storage errors */
  }
}
