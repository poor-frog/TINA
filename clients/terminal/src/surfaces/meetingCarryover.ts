/** meetingCarryover — Pure helpers that find the most recent related past meeting
 *  (same recurring Meet link, same series title stem, or overlapping attendees/workspace)
 *  and collect its unfinished Action Items + unresolved Open Questions to carry over into
 *  an upcoming meeting's Pre-Meeting Brief & Draft Agenda. */
import type { MeetingActionItemRecord, MeetingMock, MeetingQuestionRecord } from "./meetingModel";

export type CarryoverMatchReason = "same-link" | "same-series" | "same-attendees";

export interface MeetingCarryover {
  sourceMeetingId: string;
  sourceTitle: string;
  sourceWhen: string;
  matchReason: CarryoverMatchReason;
  openActions: MeetingActionItemRecord[];
  openQuestions: MeetingQuestionRecord[];
  agendaSuggestions: string[];
}

const GENERIC_SERIES_TITLES = new Set([
  "untitled meeting",
  "google meet",
  "microsoft teams",
  "teams",
  "meeting",
  "sync",
  "call",
  "review",
  "standup",
  "stand up",
  "daily",
  "weekly",
  "monthly",
  "sprint",
  "planning",
  "retro",
  "retrospective",
  "demo",
  "kickoff",
  "kick off",
  "check in",
  "checkin",
  "catch up",
  "catchup",
  "update",
  "1 1",
  "1 on 1",
  "one on one",
  "1 1 sync",
  "1 on 1 sync",
  "team sync",
  "client sync",
  "customer sync",
  "cuoc hop",
  "cuộc họp",
  "hop tuan",
  "họp tuần",
  "hop nhom",
  "họp nhóm",
]);

const NON_COMPLETED_LIVE_STATUSES = new Set([
  "scheduled",
  "idle",
  "failed",
  "requested",
  "joining",
  "awaiting_admission",
  "active",
  "needs_human_help",
  "needs_help",
  "stopping",
]);

function isOccurrenceTag(inner: string): boolean {
  const t = inner.trim().toLowerCase();
  if (!t || t.length > 32) return false;
  return (
    /^20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(t) ||
    /^\d{1,2}[-/.]\d{1,2}(?:[-/.]\d{2,4})?$/.test(t) ||
    /^(?:(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)[a-z]*[,\s]+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:[,\s]+20\d{2})?$/.test(t) ||
    /^\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*(?:[,\s]+20\d{2})?$/.test(t) ||
    /^(?:#|v|w)?\d{1,4}$/.test(t) ||
    /^(?:sprint|week|w|tuần|tuan|buổi|buoi|session|part|ep|episode|q)\s*#?\d{1,4}(?:\s+20\d{2})?$/.test(t) ||
    /^(?:ngày|ngay)\s+\d{1,2}[-/.]\d{1,2}(?:[-/.]\d{2,4})?$/.test(t)
  );
}

/** Strip recurring occurrence suffixes (dates, #numbers, Sprint N, Week N, Part N) so
 *  "Sprint 14 Review" and "Sprint 15 Review" or "Weekly Sync (Dec 7)" match as one series,
 *  while preserving identifying tags like "(Alice)" or "[Acme]". */
export function normalizeSeriesTitle(raw: string | null | undefined): string {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim().toLowerCase();
  // Strip platform fallback prefixes BEFORE date/number regexes so Teams thread IDs containing
  // date-like digit pairs (e.g. "03-14") are matched intact rather than mangled mid-token.
  s = s.replace(/^google\s+meet\s*[·:-]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}$/i, "");
  s = s.replace(/^(?:microsoft\s+)?teams\s*[·:-]\s*(?:19:meeting_[^@\s]+@thread\.v2|\d{6,})$/i, "");
  if (!s) return "";
  // Strip trailing parenthesized/bracketed text ONLY when it is a date/week/number occurrence marker,
  // never client or person identifiers such as "1-on-1 (Alice)" or "Client Sync [Acme]".
  s = s.replace(/\s*[\(\[]([^\)\]]{1,32})[\)\]]\s*$/g, (full, inner: string) =>
    isOccurrenceTag(inner) ? " " : full,
  );
  // Strip ISO/slash dates and real calendar month-day tags without erasing "1-1" or version numbers like "API 2.1".
  s = s.replace(/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ");
  s = s.replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, " ");
  s = s.replace(/\b(\d{1,2})[/-](\d{1,2})\b/g, (full, aRaw: string, bRaw: string) => {
    const a = Number(aRaw);
    const b = Number(bRaw);
    // Preserve "1-1" / "1/1" (1-on-1 meeting titles)
    if (a === 1 && b === 1) return full;
    const validCalendarPair = (a >= 1 && a <= 12 && b >= 1 && b <= 31) || (b >= 1 && b <= 12 && a >= 1 && a <= 31);
    return validCalendarPair ? " " : full;
  });
  s = s.replace(/\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+\d{1,2}\b/g, " ");
  // Keep "sprint" stem ("Sprint 14 Review" → "sprint review") so it never collapses to generic "review".
  s = s.replace(/\bsprint\s*#?\d+\b/gi, "sprint");
  // Strip occurrence counters ("week 12", "tuần 12", "buổi 3", "part 2", "#14")
  s = s.replace(/\b(?:week|w|tuần|tuan|buổi|buoi|session|part|ep|episode)\s*#?\d+\b/gi, " ");
  s = s.replace(/(?:^|\s)#\d+\b/g, " ");
  s = s.replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
  if (s.length < 4 || GENERIC_SERIES_TITLES.has(s)) return "";
  return s;
}

function isCompletedPastMeeting(m: MeetingMock): boolean {
  if (!m || m.status !== "past") return false;
  const raw = (m.live_status || "").trim().toLowerCase();
  if (raw && NON_COMPLETED_LIVE_STATUSES.has(raw)) return false;
  return true;
}

function attendeeEmailsOf(m: MeetingMock, excludeEmail?: string): Set<string> {
  const self = (excludeEmail || "").trim().toLowerCase();
  const out = new Set<string>();
  for (const a of m.attendees ?? []) {
    const email = (a?.email || "").trim().toLowerCase();
    if (email && email.includes("@") && email !== self) out.add(email);
  }
  return out;
}

function recencyScore(m: MeetingMock): number {
  const iso = m.end_time || m.start_time || m.scheduled_at;
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  const num = Number(m.id);
  return Number.isFinite(num) ? num : 0;
}

/** Deterministic localStorage done-ID matching MeetingDetailView's `recap` action IDs. */
export function recapActionItemId(item: MeetingActionItemRecord, index: number): string {
  return item.segment_id ? `recap-act-${item.segment_id}-${index}` : `recap-act-${index}`;
}

export function readStoredMeetingDoneIds(meetingId: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(`tina.web.meetingPrefs.${meetingId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as { doneIds?: unknown };
    return Array.isArray(parsed.doneIds)
      ? parsed.doneIds.filter((x): x is string => typeof x === "string")
      : [];
  } catch {
    return [];
  }
}

function matchRelation(
  current: MeetingMock,
  candidate: MeetingMock,
  currentUserEmail?: string,
): { priority: number; reason: CarryoverMatchReason } | null {
  // Confidentiality boundary: a meeting bound to a shared workspace must NEVER pull unfinished
  // tasks or open questions from a private meeting or a different shared workspace.
  if (current.workspace_id && candidate.workspace_id !== current.workspace_id) {
    return null;
  }

  const curEmails = attendeeEmailsOf(current, currentUserEmail);
  const candEmails = attendeeEmailsOf(candidate, currentUserEmail);
  let overlap = 0;
  if (curEmails.size > 0 && candEmails.size > 0) {
    for (const email of curEmails) {
      if (candEmails.has(email)) overlap++;
    }
  }
  const hasDisjointAttendeeRosters = curEmails.size > 0 && candEmails.size > 0 && overlap === 0;

  const curNative = (current.native_id || "").trim().toLowerCase();
  const candNative = (candidate.native_id || "").trim().toLowerCase();
  if (curNative && candNative && curNative === candNative) {
    // Guard reusable personal rooms (Zoom PMI, Jitsi rooms) when both calls have explicit,
    // completely disjoint external attendee lists.
    if (!hasDisjointAttendeeRosters) {
      return { priority: 3, reason: "same-link" };
    }
  }

  const curTitle = normalizeSeriesTitle(current.title_custom || current.title);
  const candTitle = normalizeSeriesTitle(candidate.title_custom || candidate.title);
  if (curTitle && candTitle && curTitle === candTitle) {
    // When both meetings have explicit attendee rosters with zero overlap, they are distinct groups
    // that happen to share a title stem — do not cross-carry action items between them.
    if (!hasDisjointAttendeeRosters) {
      return { priority: 2, reason: "same-series" };
    }
  }

  if (curEmails.size > 0 && candEmails.size > 0) {
    const sameWs = Boolean(current.workspace_id && candidate.workspace_id && current.workspace_id === candidate.workspace_id);
    if (overlap >= 2 || (sameWs && overlap >= 1)) {
      return { priority: 1, reason: "same-attendees" };
    }
  }
  return null;
}

export interface ExtractCarryoverOptions {
  getDoneIds?: (meetingId: string) => readonly string[];
  currentUserEmail?: string;
}

/** Find the most recent related completed meeting that still has unfinished action items or open questions. */
export function extractMeetingCarryover(
  current: MeetingMock,
  allMeetings: readonly MeetingMock[],
  optionsOrGetDoneIds: ((meetingId: string) => readonly string[]) | ExtractCarryoverOptions = readStoredMeetingDoneIds,
): MeetingCarryover | null {
  if (!allMeetings || allMeetings.length === 0) return null;
  const getDoneIds = typeof optionsOrGetDoneIds === "function"
    ? optionsOrGetDoneIds
    : (optionsOrGetDoneIds.getDoneIds ?? readStoredMeetingDoneIds);
  const currentUserEmail = typeof optionsOrGetDoneIds === "function"
    ? undefined
    : optionsOrGetDoneIds.currentUserEmail;

  const ranked: Array<{ meeting: MeetingMock; priority: number; reason: CarryoverMatchReason; recency: number }> = [];
  for (const m of allMeetings) {
    if (!m || m.id === current.id || !isCompletedPastMeeting(m)) continue;
    const rel = matchRelation(current, m, currentUserEmail);
    if (!rel) continue;
    ranked.push({ meeting: m, priority: rel.priority, reason: rel.reason, recency: recencyScore(m) });
  }
  if (ranked.length === 0) return null;

  ranked.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.recency - a.recency;
  });

  // Check up to the 5 most recent completed related meetings in case the latest call had no recap yet.
  for (const candidate of ranked.slice(0, 5)) {
    const prev = candidate.meeting;
    const doneSet = new Set(getDoneIds(prev.id));
    const openActions = (prev.action_items ?? []).filter((item, idx) => !doneSet.has(recapActionItemId(item, idx)));
    const openQuestions = (prev.questions ?? []).filter((q) => q.status === "open");
    if (openActions.length === 0 && openQuestions.length === 0) continue;

    const agendaSuggestions: string[] = [];
    for (const act of openActions.slice(0, 4)) {
      const meta = [act.owner ? `@${act.owner}` : "", act.due || ""].filter(Boolean).join(" · ");
      agendaSuggestions.push(meta ? `Follow up: ${act.text} (${meta})` : `Follow up: ${act.text}`);
    }
    for (const q of openQuestions.slice(0, 3)) {
      agendaSuggestions.push(`Resolve open question: ${q.text}`);
    }

    return {
      sourceMeetingId: prev.id,
      sourceTitle: prev.title_custom || prev.title || "Previous meeting",
      sourceWhen: prev.when || "",
      matchReason: candidate.reason,
      openActions: openActions.slice(0, 6),
      openQuestions: openQuestions.slice(0, 6),
      agendaSuggestions,
    };
  }
  return null;
}

/** Build a compact, grounded context block injected into Tina's Brief Assistant prompt. */
export function formatCarryoverBriefContext(carryover: MeetingCarryover): string {
  const parts: string[] = [];
  if (carryover.openActions.length > 0) {
    const lines = carryover.openActions.map((a) => {
      const meta = [a.owner ? `@${a.owner}` : "", a.due || ""].filter(Boolean).join(", ");
      return meta ? `- ${a.text} (${meta})` : `- ${a.text}`;
    });
    parts.push(`Unfinished action items from ${JSON.stringify(carryover.sourceTitle)}:\n${lines.join("\n")}`);
  }
  if (carryover.openQuestions.length > 0) {
    const lines = carryover.openQuestions.map((q) => `- ${q.text}`);
    parts.push(`Unresolved open questions from ${JSON.stringify(carryover.sourceTitle)}:\n${lines.join("\n")}`);
  }
  return parts.join("\n");
}
