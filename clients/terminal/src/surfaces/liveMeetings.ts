"use client";
/** meetings feed — the terminal's REAL meetings list (live AND past), sourced from meeting-api via the
 *  gateway: `GET /api/meetings` → gateway → meeting-api `GET /meetings`. Each row is shaped
 *  {id, platform, native_meeting_id, status, start_time, end_time, data:{recordings:[...]}}, newest-first.
 *  Live meetings carry a `session_uid` so the tab subscribes to the copilot stream; past meetings open a
 *  recorded view whose transcript is fetched on demand from `GET /api/transcripts/{platform}/{native}`. */
import { useSyncExternalStore } from "react";
import type { MeetingActionItemRecord, MeetingAudioRecording, MeetingAutoRetry, MeetingChapterRecord, MeetingDecisionRecord, MeetingMock, MeetingQuestionRecord, MeetingSentimentMoment, MeetingSentimentSummary, MeetingSummaryClaimRecord, MeetingTypePreset, TranscriptLine } from "./meetingModel";
import { onGatewayWSConnected, onMeetingStatus } from "./gatewayWS";
import { ApiError, getJson } from "./apiClient";
import { platformDisplayLabel } from "./meetingId";

/** A row from meeting-api GET /meetings (live AND past). */
interface MeetingRowDTO {
  id: number | string;
  platform: string;
  native_meeting_id: string | null;   // null on a link-less PLANNED meeting (platform 'unknown')
  status: string;
  shared?: boolean;   // surfaced via a share/membership (not owned by the caller)
  start_time?: string | null;
  end_time?: string | null;
  constructed_meeting_url?: string | null;
  data?: {
    recordings?: unknown[];
    docs?: { workspace: string; path: string; title?: string; kind?: string }[];
    participants?: string[];
    notes?: string;
    metadata?: {
      tina_summary?: string;
      tina_summary_claims?: unknown[];
      tina_chapters?: unknown[];
      tina_decisions?: unknown[];
      tina_action_items?: unknown[];
      tina_questions?: unknown[];
      tina_sentiment?: unknown;
      tina_meeting_type?: unknown;
      tina_personal_notes?: unknown;
    };
    summary?: string;
    languages?: string[];
    calendar_sources?: { name?: string }[];
    status_transition?: { from?: string; to?: string; timestamp?: string; reason?: string }[];
    artifact_deletion?: { state?: string };
    scheduled_at?: string;
    stop_requested?: boolean;
    // planned-meeting keys (POST /meetings / calendar sync)
    title?: string;
    workspace_id?: string;
    calendar_uid?: string;
    auto_join?: boolean;
    voice_agent_enabled?: boolean;
    auto_join_error?: string;
    auto_retry?: MeetingAutoRetry;
    join_failure_summary?: string;
    constructed_meeting_url?: string;
    attendees?: { email: string; name?: string; partstat?: string }[];
  } | null;
}

/** `stopped` is not a DB enum value — it's derived from a terminal `completed` row that the user stopped
 *  (data.stop_requested, per the design doc §A). Resolve the display status from the raw row. */
function displayStatus(d: MeetingRowDTO): string {
  if (d.status === "completed" && d.data?.stop_requested) return "stopped";
  return d.status;
}

/** A transcript segment from meeting-api GET /transcripts/{platform}/{native}. */
interface SegmentDTO {
  segment_id?: string;
  revision?: number;
  speaker_id?: string; speaker_key?: string; speaker_status?: "unknown" | "observed" | "confirmed"; speaker_revision?: number;
  speaker_avatar_url?: string | null;
  start?: number | null;
  end?: number | null;
  session_uid?: string | null;
  speaker?: string | null;
  text?: string | null;
  completed?: boolean;
}

/** A persisted processed note from the durable store (`data.processed.views[].doc.notes[]`,
 *  written by meeting-api's db-writer from the copilot's proc stream). SAME producer and shape as
 *  the live SSE `note` event payload — {id, speaker, chapter, text, t?, pass, frozen}. */
export interface ProcessedNoteDTO {
  id: string;
  speaker?: string;
  chapter?: string;
  text: string;
  t?: number;
  tsMs?: number;   // absent in the durable store (live-only anchor); optional so the merged union renders
  pass?: number;
  frozen?: boolean;
  stale?: boolean;
  withdrawn?: boolean;
  publication_revision?: number;
  source?: Record<string, unknown>;
  evidence?: unknown[];
}

/** The copilot view id inside data.processed.views[] (mirrors meeting-api's PROC_VIEW_ID). */
const COPILOT_NOTES_VIEW_ID = "copilot-notes";

interface ProcessedViewDTO { id?: string; status?: string; doc?: { notes?: unknown[] } | null }
interface TranscriptResponseDTO {
  segments?: SegmentDTO[];
  recordings?: MeetingAudioRecording[];
  data?: { processed?: { views?: ProcessedViewDTO[] } | null } | null;
}

/** Both durable halves of a meeting's transcript response: the raw segments (mapped for the
 *  transcript pane) and the copilot's persisted processed notes. */
export interface DurableTranscript {
  lines: TranscriptLine[];
  notes: ProcessedNoteDTO[];
  recordings?: MeetingAudioRecording[];
  processingStatus?: string;
}

/** Pull the copilot-notes view's notes out of a transcript response body. Exported for tests. */
export function processedNotesOf(body: TranscriptResponseDTO | null | undefined): ProcessedNoteDTO[] {
  const views = body?.data?.processed?.views;
  if (!Array.isArray(views)) return [];
  const view = views.find((v) => v?.id === COPILOT_NOTES_VIEW_ID);
  const raw = view?.doc?.notes;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((n): n is Record<string, unknown> => !!n && typeof n === "object")
    .map((n) => ({
      id: String(n.id ?? "").trim(),
      speaker: typeof n.speaker === "string" ? n.speaker : undefined,
      chapter: typeof n.chapter === "string" ? n.chapter : undefined,
      text: typeof n.text === "string" ? n.text : "",
      t: typeof n.t === "number" && Number.isFinite(n.t) ? n.t : undefined,
      ...(typeof n.t === 'number' && Number.isFinite(n.t) && n.t >= 1_000_000_000 ? { tsMs: n.t * 1000 } : {}),
      pass: typeof n.pass === "number" ? n.pass : undefined,
      frozen: typeof n.frozen === "boolean" ? n.frozen : undefined,
      ...(typeof n.stale === 'boolean' ? { stale: n.stale } : {}),
      ...(typeof n.withdrawn === 'boolean' ? { withdrawn: n.withdrawn } : {}),
      ...(typeof n.publication_revision === 'number' ? { publication_revision: n.publication_revision } : {}),
      ...(n.source && typeof n.source === 'object' ? { source: n.source as Record<string, unknown> } : {}),
      ...(Array.isArray(n.evidence) ? { evidence: n.evidence } : {}),
    }))
    .filter((n) => n.id && (n.text.trim() || n.withdrawn));
}

/** Merge live note deltas OVER a durable seed by note id (the backend's own merge rule — a live
 *  re-emit of a persisted note updates it in place, never duplicates). Seed order is preserved;
 *  notes only seen live append in arrival order. Exported for tests. */
export function mergeNotesById<T extends { id: string; publication_revision?: number }>(seed: T[], live: T[]): T[] {
  if (!seed.length) return live;
  if (!live.length) return seed;
  const seedIds = new Set(seed.map((n) => n.id));
  const liveById = new Map(live.map((n) => [n.id, n]));
  const out: T[] = seed.map((n) => {
    const incoming = liveById.get(n.id);
    return incoming && (incoming.publication_revision ?? 0) >= (n.publication_revision ?? 0) ? incoming : n;
  });
  for (const n of live) if (!seedIds.has(n.id)) out.push(n);
  return out;
}

function formatTranscriptTime(start?: number | null): string {
  if (start == null || !Number.isFinite(start)) return "";
  const date = new Date(start * 1000);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

// Statuses where the bot is in/heading-to the room — these map to the list's "live" bucket and carry a
// session_uid so the tab subscribes to the copilot stream. awaiting_admission/needs_help are live too.
const LIVE_STATUSES = new Set(["active", "joining", "requested", "awaiting_admission", "needs_help", "stopping"]);

let meetings: MeetingMock[] = [];
let loaded = false;        // a snapshot has come back at least once — an id absent from the list is then
                           // genuinely unknown (not merely not-fetched-yet), which is what lets a meeting
                           // route render a not-found state instead of a forever-"Connecting…" shell.
let wsConnected = false;   // the live meeting.status stream's connection state — part of the store's external state
const subs = new Set<() => void>();
let started = false;
let wsUnsub: (() => void) | null = null;
let connUnsub: (() => void) | null = null;
let storeRevision = 0;

function whenLabel(d: MeetingRowDTO, live: boolean): string {
  if (live) return d.status === "active" ? "Now · live" : "Bot session in progress";
  // a PLANNED meeting's row shows its planned time, not "Recorded"
  if ((d.status === "scheduled" || d.status === "idle") && !d.start_time) {
    const at = d.data?.scheduled_at;
    if (!at) return "No time set";
    try { return new Date(at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
    catch { return "Scheduled"; }
  }
  if (!d.start_time) return "Recorded";
  try { return new Date(d.start_time).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
  catch { return "Recorded"; }
}

function parseMeetingChapters(raw: unknown): MeetingChapterRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const chapters: MeetingChapterRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === "string" ? rec.title.trim() : "";
    const summary = typeof rec.summary === "string" ? rec.summary.trim() : "";
    if (!title || !summary) continue;
    const startMs =
      typeof rec.start_ms === "number" && Number.isFinite(rec.start_ms) && rec.start_ms >= 0
        ? rec.start_ms
        : undefined;
    const segmentId =
      typeof rec.segment_id === "string" && rec.segment_id.trim()
        ? rec.segment_id.trim()
        : undefined;
    chapters.push({
      title,
      summary,
      ...(startMs !== undefined ? { start_ms: startMs } : {}),
      ...(segmentId ? { segment_id: segmentId } : {}),
    });
    if (chapters.length >= 12) break;
  }
  return chapters.length > 0 ? chapters : undefined;
}

export function parseMeetingDecisions(raw: unknown): MeetingDecisionRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const decisions: MeetingDecisionRecord[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const owner = typeof rec.owner === "string" && rec.owner.trim() ? rec.owner.trim() : undefined;
    const startMs =
      typeof rec.start_ms === "number" && Number.isFinite(rec.start_ms) && rec.start_ms >= 0
        ? rec.start_ms
        : undefined;
    const segmentId =
      typeof rec.segment_id === "string" && rec.segment_id.trim()
        ? rec.segment_id.trim()
        : undefined;
    decisions.push({
      text,
      ...(owner ? { owner } : {}),
      ...(startMs !== undefined ? { start_ms: startMs } : {}),
      ...(segmentId ? { segment_id: segmentId } : {}),
    });
    if (decisions.length >= 12) break;
  }
  return decisions.length > 0 ? decisions : undefined;
}

export function parseMeetingActionItems(raw: unknown): MeetingActionItemRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items: MeetingActionItemRecord[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const owner = typeof rec.owner === "string" && rec.owner.trim() ? rec.owner.trim() : undefined;
    const due = typeof rec.due === "string" && rec.due.trim() ? rec.due.trim() : undefined;
    const startMs =
      typeof rec.start_ms === "number" && Number.isFinite(rec.start_ms) && rec.start_ms >= 0
        ? rec.start_ms
        : undefined;
    const segmentId =
      typeof rec.segment_id === "string" && rec.segment_id.trim()
        ? rec.segment_id.trim()
        : undefined;
    items.push({
      text,
      ...(owner ? { owner } : {}),
      ...(due ? { due } : {}),
      ...(startMs !== undefined ? { start_ms: startMs } : {}),
      ...(segmentId ? { segment_id: segmentId } : {}),
    });
    if (items.length >= 12) break;
  }
  return items.length > 0 ? items : undefined;
}

export function parseMeetingSummaryClaims(raw: unknown): MeetingSummaryClaimRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const claims: MeetingSummaryClaimRecord[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim() : undefined;
    const startMs =
      typeof rec.start_ms === "number" && Number.isFinite(rec.start_ms) && rec.start_ms >= 0
        ? rec.start_ms
        : undefined;
    const segmentId =
      typeof rec.segment_id === "string" && rec.segment_id.trim()
        ? rec.segment_id.trim()
        : undefined;
    claims.push({
      ...(title ? { title } : {}),
      text,
      ...(startMs !== undefined ? { start_ms: startMs } : {}),
      ...(segmentId ? { segment_id: segmentId } : {}),
    });
    if (claims.length >= 12) break;
  }
  return claims.length > 0 ? claims : undefined;
}

export function parseMeetingQuestions(raw: unknown): MeetingQuestionRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const questions: MeetingQuestionRecord[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const text = typeof rec.text === "string" ? rec.text.trim() : "";
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const status: "open" | "answered" =
      typeof rec.status === "string" && rec.status.trim().toLowerCase() === "answered"
        ? "answered"
        : "open";
    const answerSummary =
      status === "answered" && typeof rec.answer_summary === "string" && rec.answer_summary.trim()
        ? rec.answer_summary.trim()
        : undefined;
    const startMs =
      typeof rec.start_ms === "number" && Number.isFinite(rec.start_ms) && rec.start_ms >= 0
        ? rec.start_ms
        : undefined;
    const segmentId =
      typeof rec.segment_id === "string" && rec.segment_id.trim()
        ? rec.segment_id.trim()
        : undefined;
    questions.push({
      text,
      status,
      ...(answerSummary ? { answer_summary: answerSummary } : {}),
      ...(startMs !== undefined ? { start_ms: startMs } : {}),
      ...(segmentId ? { segment_id: segmentId } : {}),
    });
    if (questions.length >= 12) break;
  }
  return questions.length > 0 ? questions : undefined;
}

export function parseMeetingSentiment(raw: unknown): MeetingSentimentSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const pRaw = rec.positive_pct;
  const nRaw = rec.neutral_pct;
  const gRaw = rec.negative_pct;
  if (
    typeof pRaw !== "number" || !Number.isFinite(pRaw)
    || typeof nRaw !== "number" || !Number.isFinite(nRaw)
    || typeof gRaw !== "number" || !Number.isFinite(gRaw)
  ) {
    return undefined;
  }
  const vals = [pRaw, nRaw, gRaw].map((v) => Math.max(0, Math.min(100, v)));
  const total = vals[0] + vals[1] + vals[2];
  let positive_pct = 0;
  let neutral_pct = 100;
  let negative_pct = 0;
  if (total > 0) {
    const scaled = vals.map((v) => (v * 100) / total);
    const floors = scaled.map((v) => Math.floor(v));
    const remainder = 100 - (floors[0] + floors[1] + floors[2]);
    const order = [0, 1, 2].sort((a, b) => (scaled[b] - floors[b]) - (scaled[a] - floors[a]) || a - b);
    for (let i = 0; i < remainder; i++) floors[order[i]] += 1;
    [positive_pct, neutral_pct, negative_pct] = floors;
  }
  const moments: MeetingSentimentMoment[] = [];
  const seen = new Set<string>();
  if (Array.isArray(rec.moments)) {
    for (const entry of rec.moments) {
      if (!entry || typeof entry !== "object") continue;
      const m = entry as Record<string, unknown>;
      const polRaw = typeof m.polarity === "string" ? m.polarity.trim().toLowerCase() : "";
      if (polRaw !== "positive" && polRaw !== "negative") continue;
      const reason = typeof m.reason === "string" ? m.reason.trim() : "";
      if (!reason) continue;
      const startMs =
        typeof m.start_ms === "number" && Number.isFinite(m.start_ms) && m.start_ms >= 0
          ? m.start_ms
          : undefined;
      const segmentId =
        typeof m.segment_id === "string" && m.segment_id.trim()
          ? m.segment_id.trim()
          : undefined;
      const dedupeKey = `${polRaw}:${segmentId ? `seg:${segmentId}` : `txt:${reason.toLowerCase()}`}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      moments.push({
        polarity: polRaw,
        reason,
        ...(startMs !== undefined ? { start_ms: startMs } : {}),
        ...(segmentId ? { segment_id: segmentId } : {}),
      });
      if (moments.length >= 10) break;
    }
  }
  return { positive_pct, neutral_pct, negative_pct, moments };
}

const VALID_MEETING_TYPES = new Set<MeetingTypePreset>(["general", "standup", "client", "tech_review", "one_on_one"]);

export function parseMeetingTypePreset(raw: unknown): MeetingTypePreset | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/[-\s]+/g, "_") as MeetingTypePreset;
  return VALID_MEETING_TYPES.has(key) ? key : undefined;
}

function toMock(d: MeetingRowDTO): MeetingMock {
  const raw = displayStatus(d);
  const live = LIVE_STATUSES.has(d.status);
  const native = d.native_meeting_id;
  // P0 (cross-tenant leak + wrong-row hydration fix): the tab identity + the live SUBSCRIBE key is the
  // meetings-domain ROW id (`d.id`), NOT the native code. The native id is NOT unique — it collides
  // across a user's re-sends of the same link (distinct rows) and across DIFFERENT tenants. Keying the
  // tab/subscribe by the row id makes every row a DISTINCT meeting: it subscribes to its OWN row-keyed
  // transcript stream (`tc:meeting:{id}`) and its OWN copilot out-stream (`agent-meet-{id}`), and fetches
  // its OWN durable transcript by id. The native id rides on `native_id` for DISPLAY + bot actions
  // (send/stop target the native), and the readable meeting-doc name.
  const id = String(d.id);
  const participants = (d.data?.participants ?? []).filter((name) => typeof name === "string" && name.trim()).map((name) => {
    const parts = name.trim().split(/\s+/);
    return { name: name.trim(), role: "", initials: parts.slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("") };
  });
  const statusTransitions = (d.data?.status_transition ?? []).flatMap((item) => {
    if (!item || typeof item.to !== "string" || typeof item.timestamp !== "string") return [];
    return [{ from: item.from, to: item.to, timestamp: item.timestamp, reason: item.reason }];
  });
  return {
    id,
    native_id: native ?? undefined,
    session_uid: live ? id : undefined,  // only live meetings subscribe to the copilot stream — by ROW id
    // a planned meeting's user-given title wins; otherwise the platform·native fallback
    // Honest fallbacks (design-spec W3): a link-less plan is "Untitled meeting", never
    // "unknown · (no link)"; a linked one reads "Google Meet · abc-defg-hij".
    title: d.data?.title
      || (native ? `${platformDisplayLabel(d.platform)} · ${native}` : "Untitled meeting"),
    title_custom: d.data?.title ?? undefined,
    when: whenLabel(d, live),
    status: live ? "live" : "past",
    live_status: raw,
    shared: !!d.shared,   // owned by someone else, surfaced via a share/membership (data.shared)
    scheduled_at: d.data?.scheduled_at ?? undefined,
    workspace_id: d.data?.workspace_id ?? undefined,
    calendar_uid: d.data?.calendar_uid ?? undefined,
    attendees: d.data?.attendees ?? undefined,
    notes: d.data?.notes ?? undefined,
    personal_notes:
      typeof d.data?.metadata?.tina_personal_notes === "string"
        ? d.data.metadata.tina_personal_notes
        : undefined,
    summary: typeof d.data?.summary === "string" ? d.data.summary
      : typeof d.data?.metadata?.tina_summary === "string" ? d.data.metadata.tina_summary : undefined,
    summary_claims: parseMeetingSummaryClaims(d.data?.metadata?.tina_summary_claims),
    chapters: parseMeetingChapters(d.data?.metadata?.tina_chapters),
    decisions: parseMeetingDecisions(d.data?.metadata?.tina_decisions),
    action_items: parseMeetingActionItems(d.data?.metadata?.tina_action_items),
    questions: parseMeetingQuestions(d.data?.metadata?.tina_questions),
    sentiment: parseMeetingSentiment(d.data?.metadata?.tina_sentiment),
    meeting_type: parseMeetingTypePreset(d.data?.metadata?.tina_meeting_type),
    languages: d.data?.languages ?? undefined,
    calendar_sources: (d.data?.calendar_sources ?? []).filter((source): source is { name: string } => !!source && typeof source.name === "string").map((source) => ({ name: source.name })),
    status_transition: statusTransitions,
    auto_join: d.data?.auto_join,
    voice_agent_enabled: d.data?.voice_agent_enabled ? true : undefined,
    auto_join_error: d.data?.auto_join_error ?? undefined,
    auto_retry: d.data?.auto_retry ?? undefined,
    join_failure_summary: d.data?.join_failure_summary ?? undefined,
    meeting_url: d.constructed_meeting_url ?? d.data?.constructed_meeting_url ?? undefined,
    start_time: d.start_time ?? undefined,
    end_time: d.end_time ?? undefined,
    platform: platformDisplayLabel(d.platform),
    has_recording: !!(d.data?.recordings?.length),
    docs: d.data?.docs ?? [],
    participants,
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
  };
}

/** ONE snapshot fetch of the real meetings list (gateway → meeting-api). Seeds / re-seeds the store; the
 *  live deltas thereafter arrive over the WebSocket. Called once on mount and on each (re)connect. */
async function snapshot() {
  const revision = ++storeRevision;
  try {
    const r = await fetch("/api/meetings", { cache: "no-store" });
    const { meetings: list } = (await r.json()) as { meetings: MeetingRowDTO[] };
    if (revision !== storeRevision) return;
    // P0: meeting-api returns one row per bot-launch. Each row is a DISTINCT meeting run (its own
    // transcript/processed doc), so we keep them ALL — no longer collapsed to one row per native (that
    // collapse hydrated the wrong row's notes). Dedup is keyed by the ROW id purely to defend against a
    // duplicated row in the list (idempotent), never to merge distinct rows sharing a native.
    const seen = new Set<string>();
    const next = (list || []).filter((row) => row.data?.artifact_deletion?.state !== "completed")
      .map(toMock).filter((m) => !seen.has(m.id) && (seen.add(m.id), true));
    const key = (items: MeetingMock[]) => JSON.stringify(items.map((item) => ({
      id: item.id,
      status: item.live_status,
      platform: item.platform,
      title: item.title_custom,
      nativeId: item.native_id,
      start: item.start_time,
      end: item.end_time,
      hasRecording: item.has_recording,
      scheduledAt: item.scheduled_at,
      workspaceId: item.workspace_id,
      autoJoin: item.auto_join,
      voiceAgentEnabled: item.voice_agent_enabled,
      autoJoinError: item.auto_join_error,
      autoRetry: item.auto_retry,
      joinFailureSummary: item.join_failure_summary,
      attendees: item.attendees,
      participants: item.participants,
      notes: item.notes,
      personalNotes: item.personal_notes,
      summary: item.summary,
      meetingType: item.meeting_type,
      summaryClaims: item.summary_claims,
      chapters: item.chapters,
      decisions: item.decisions,
      actionItems: item.action_items,
      questions: item.questions,
      sentiment: item.sentiment,
      docs: item.docs,
      languages: item.languages,
      calendarSources: item.calendar_sources,
      statusTransitions: item.status_transition,
    })));
    const wasLoaded = loaded;
    loaded = true;
    if (!wasLoaded || key(next) !== key(meetings)) {
      meetings = next;
      subs.forEach((f) => f());
    }
  } catch {
    /* offline — keep last known, and stay UNLOADED: an unreachable list must not make every meeting
       look deleted. The view keeps resolving until a snapshot actually answers. */
  }
}

/** Apply a `meeting.status` WS frame to the store: patch the matching row's status in place (the snapshot
 *  already seeded the row metadata). Match by native, falling back to meeting_id. Unknown rows trigger a
 *  re-snapshot so a freshly-created (scheduled/idle) meeting surfaces. */
function applyFrame(f: { meeting_id?: number | string; native?: string; status: string; when?: string; auto_retry?: MeetingAutoRetry }) {
  storeRevision += 1;
  // P0: match the ROW id first (`meeting_id`) — a native-only match would patch EVERY row sharing that
  // native (several distinct meetings), flipping the wrong rows' status. Fall back to native only when
  // the frame carries no row id (older producer), accepting that ambiguity for that legacy frame shape.
  const i = meetings.findIndex(
    (m) => (f.meeting_id != null && m.id === String(f.meeting_id)) || (f.native != null && f.meeting_id == null && m.native_id === f.native),
  );
  if (i < 0) { void snapshot(); return; }
  // a DELETED row (calendar sync retiring a planned meeting) leaves the store — patching it in
  // place made a cancelled future meeting masquerade as "Recorded" until the next snapshot
  if (f.status === "deleted") {
    meetings = [...meetings.slice(0, i), ...meetings.slice(i + 1)];
    subs.forEach((fn) => fn());
    return;
  }
  const live = LIVE_STATUSES.has(f.status);
  const cur = meetings[i];
  const nextRow: MeetingMock = {
    ...cur,
    live_status: f.status,
    status: live ? "live" : "past",
    session_uid: live ? cur.id : undefined,  // subscribe by the ROW id (P0)
    scheduled_at: f.status === "scheduled" ? (f.when ?? cur.scheduled_at) : cur.scheduled_at,
    auto_retry: f.auto_retry ?? cur.auto_retry,
  };
  meetings = [...meetings.slice(0, i), nextRow, ...meetings.slice(i + 1)];
  subs.forEach((fn) => fn());
  // Status frames omit the owner-only diagnosis; fetch it once when this run fails.
  if (f.status === 'failed' && cur.live_status !== 'failed') void snapshot();
}

function ensureStarted() {
  if (started || typeof window === "undefined") return;
  started = true;
  void snapshot();                          // initial snapshot on mount
  wsUnsub = onMeetingStatus(applyFrame);    // then live status deltas over the gateway WS
  connUnsub = onGatewayWSConnected((ok) => {
    // Propagate connected-ness into the store's external state: consumers (the meeting header's
    // bot controls) must know when the rows are a possibly-stale snapshot rather than live truth
    // (issue #674) — a disconnected store never silently serves stale rows as current.
    if (wsConnected !== ok) {
      wsConnected = ok;
      subs.forEach((f) => f());
    }
    if (ok) void snapshot();
  });
}

const EMPTY_DURABLE: DurableTranscript = { lines: [], notes: [] };

function epochMs(seconds?: number | null): number | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return undefined;
  return seconds < 100_000_000_000 ? seconds * 1000 : seconds;
}

/** Fetch a meeting's DURABLE transcript over REST (gateway → meeting-api): the recorded segments
 *  for the transcript pane PLUS the copilot's persisted processed notes (data.processed.views —
 *  the copilot-notes view). For a past meeting this is THE source; for a live one it seeds
 *  whatever was persisted before the client connected. Returns empties on error.
 *
 *  P0 (wrong-row hydration fix): fetch by the meetings-domain ROW id via
 *  `GET /api/transcripts/by-id/{meetingId}` (owner-scoped downstream). The native path
 *  (`/transcripts/{platform}/{native}`) resolves to the NEWEST row for that native, so a user with
 *  several rows on the same link always read the latest — the notes of an OLDER row vanished. Fetching
 *  by the exact row id returns THAT row's segments + processed notes, never a sibling's (and never
 *  another tenant's). `meetingId` is the row id the mock now carries as `id`. */
export async function fetchDurableTranscript(
  meetingId: string,
  strict = false,
  signal?: AbortSignal,
): Promise<DurableTranscript> {
  try {
    const r = await fetch(`/api/transcripts/by-id/${encodeURIComponent(meetingId)}`, {
      cache: "no-store",
      signal,
    });
    if (!r.ok) throw new Error("Canonical transcript is unavailable");
    const body = (await r.json()) as TranscriptResponseDTO;
    const list = body.segments || [];
    const lines = list
      .filter((s) => (s.text ?? "").trim() || (s.revision ?? 0) > 0)
      .map((s) => ({
        t: formatTranscriptTime(s.start), speaker: s.speaker ?? "Speaker", text: s.text ?? "",
        id: s.segment_id, revision: s.revision ?? 0, speakerId: s.speaker_id, speakerKey: s.speaker_key, speakerStatus: s.speaker_status,
        speakerRevision: s.speaker_revision ?? 0,
        speakerAvatarUrl: typeof s.speaker_avatar_url === "string" && s.speaker_avatar_url.startsWith("https://") ? s.speaker_avatar_url : undefined,
        tsMs: epochMs(s.start), endTsMs: epochMs(s.end),
        sessionUid: s.session_uid ?? undefined,
        completed: s.completed !== false,
      }));
    const status = body.data?.processed?.views?.find(v => v.id === COPILOT_NOTES_VIEW_ID)?.status;
    const recordings = Array.isArray(body.recordings) ? body.recordings.filter((recording) => Number.isFinite(recording.id)) : [];
    return { lines, notes: processedNotesOf(body), ...(recordings.length ? { recordings } : {}), ...(status ? { processingStatus: status } : {}) };
  } catch (error) {
    if (strict) throw error;
    return EMPTY_DURABLE;
  }
}

/** Fetch a PAST meeting's recorded transcript lines (segments only), by the ROW id. Kept for callers
 *  that don't need the processed notes. */
export async function fetchTranscript(meetingId: string): Promise<TranscriptLine[]> {
  return (await fetchDurableTranscript(meetingId)).lines;
}

/** Last-known meeting by id (sync) — lets non-hook lookups resolve a real meeting. */
export function getLiveMeeting(id: string): MeetingMock | undefined {
  return meetings.find((m) => m.id === id);
}

export async function fetchMeetingById(id: string, signal: AbortSignal): Promise<MeetingMock | null> {
  try {
    const row = await getJson<MeetingRowDTO>(`/api/meetings/${encodeURIComponent(id)}`, { cache: "no-store", signal });
    if (String(row?.id) !== id) throw new Error("The server returned a different meeting.");
    return row.data?.artifact_deletion?.state === "completed" ? null : toMock(row);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/** All last-known real meetings (sync) — used by the auto-open command (prefers a live one). */
export function liveMeetingsNow(): MeetingMock[] {
  return meetings;
}

/** Force a one-shot snapshot re-fetch — call after a dropdown action (schedule/cancel/send/stop) so the
 *  list reflects the new status immediately, even before the echoing WS frame lands. */
export function refreshMeetings(): void {
  void snapshot();
}

/** Extract the meeting id from a `POST /api/bots` response and, when the payload includes the full
 *  created row, optimistically seed it into the live meetings store so immediate navigation to the
 *  new meeting opens without a "not found" or loading flash. */
export function seedLiveMeetingFromResponse(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const body = raw as Partial<MeetingRowDTO> & { meeting_id?: number | string };
  const target = body.meeting_id ?? body.id;
  if (target == null) return undefined;
  const id = String(target).trim();
  if (!id) return undefined;
  if (typeof body.platform === "string" && typeof body.status === "string") {
    const seeded = toMock({
      ...(body as MeetingRowDTO),
      id,
      native_meeting_id: body.native_meeting_id ?? null,
    });
    storeRevision += 1;
    const idx = meetings.findIndex((m) => m.id === seeded.id);
    meetings = idx >= 0
      ? [...meetings.slice(0, idx), seeded, ...meetings.slice(idx + 1)]
      : [seeded, ...meetings];
    subs.forEach((f) => f());
  }
  return id;
}

/** Subscribe a component to the live `meeting.status` stream's CONNECTION state. `false` means the
 *  rows are the last snapshot, not live truth — state-bearing controls (Stop bot …) must degrade
 *  to indeterminate/disabled until it is `true` again (ws.v1 is the authoritative state channel). */
export function useLiveMeetingsConnection(): boolean {
  ensureStarted();
  return useSyncExternalStore(
    (cb) => { subs.add(cb); return () => subs.delete(cb); },
    () => wsConnected,
    () => false,
  );
}

/** Subscribe a component to whether the meetings list has ANSWERED at least once. `false` means "still
 *  resolving"; `true` means the list is authoritative, so an id missing from it does not exist for this
 *  user (deleted, never existed, or owned by someone else and not shared). */
export function useLiveMeetingsLoaded(): boolean {
  ensureStarted();
  return useSyncExternalStore(
    (cb) => { subs.add(cb); return () => subs.delete(cb); },
    () => loaded,
    () => false,
  );
}

/** Subscribe a component to the meetings feed (live + past). */
export function useLiveMeetings(): MeetingMock[] {
  ensureStarted();
  return useSyncExternalStore(
    (cb) => { subs.add(cb); return () => subs.delete(cb); },
    () => meetings,
    () => meetings,
  );
}
