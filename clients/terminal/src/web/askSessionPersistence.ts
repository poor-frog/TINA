/** askSessionPersistence — URL + sessionStorage persistence for Ask Tina's active conversation
 *  and in-flight resumable SSE turn across tab navigation and full page reloads (F5). */
import type { ChatContext } from "../surfaces/chatContext";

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
  ops: string[];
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

export function extractSessionTurns(
  raw: unknown,
): Array<{ role: string; text: string; ops?: unknown[]; commit?: unknown }> {
  if (Array.isArray(raw)) {
    return raw as Array<{ role: string; text: string; ops?: unknown[]; commit?: unknown }>;
  }
  if (raw && typeof raw === "object" && Array.isArray((raw as { turns?: unknown }).turns)) {
    return (raw as { turns: Array<{ role: string; text: string; ops?: unknown[]; commit?: unknown }> }).turns;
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
      ops: Array.isArray(parsed.ops) ? parsed.ops.filter((v): v is string => typeof v === "string") : [],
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
    } else {
      window.sessionStorage.setItem(storageKey, JSON.stringify(turn));
    }
  } catch {
    /* ignore storage errors */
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
