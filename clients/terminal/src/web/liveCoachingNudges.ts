/** liveCoachingNudges — Pure, zero-LLM real-time live coaching nudge evaluator.
 *
 *  Reuses exact constants and metrics from `SpeakerTalkTime.tsx` and enforces:
 *  - strict `phase === "live"` gating
 *  - bilingual EN/VI pace thresholds (`paceCoachingBadge`)
 *  - whole-token speaker-match guard (never blame an unmatched user or short 2-char substring)
 *  - freshness checks against `nowMs`, chronological sorting, bidirectional gap checks, and overlap dedupe
 *  - rate-limiting (1 visible nudge, 3m per-kind cooldown, 45s global cooldown measured from clear/dismiss)
 *  - bounded dismissed set and `localStorage` per-meeting mute preferences. */
import type { LiveMeetingItem } from "../surfaces/liveMeetingStateApi";
import type { MeetingTypePreset, TranscriptLine } from "../surfaces/meetingModel";
import {
  LONG_MONOLOGUE_MS,
  MAX_SEGMENT_DURATION_MS,
  MONOLOGUE_MAX_GAP_MS,
  assessTalkToListen,
  computeSpeakerStats,
  detectTextLang,
  formatTalkDuration,
  paceCoachingBadge,
  type PaceLang,
  type SpeakerTalkStat,
} from "./SpeakerTalkTime";

export type LiveNudgeKind = "open_question_stale" | "monologue_long" | "pace_fast" | "talk_heavy";
export type LiveNudgeActionKind = "lookup_question" | "jump_segment" | "none";

export interface LiveNudge {
  id: string;
  kind: LiveNudgeKind;
  severity: "warn" | "info";
  title: string;
  message: string;
  actionLabel?: string;
  actionKind: LiveNudgeActionKind;
  segmentId?: string;
  startMs?: number;
  itemId?: string;
  metric?: string;
  detectedAtMs: number;
}

export interface LiveNudgePrefs {
  enabled: boolean;
  mutedMeetingIds: string[];
}

export interface LiveNudgeCooldownState {
  lastShownAtMs: number | null;
  lastClearedAtMs: number | null;
  lastByKind: Partial<Record<LiveNudgeKind, number>>;
  dismissedIds: Record<string, true>;
}

export const LIVE_NUDGE_PREFS_KEY = "tina.live-nudges.prefs";
export const OPEN_QUESTION_STALE_MS = 75_000;
export const OPEN_QUESTION_MAX_AGE_MS = 24 * 60 * 60_000;
export const PACE_WINDOW_MS = 60_000;
export const PACE_MIN_WORDS = 25;
export const PACE_MIN_DURATION_MS = 15_000;
export const TALK_HEAVY_MIN_TOTAL_MS = 180_000;
export const NUDGE_KIND_COOLDOWN_MS = 180_000; // 3m per kind
export const NUDGE_GLOBAL_COOLDOWN_MS = 45_000; // 45s breathing room after clear/dismiss
export const MAX_DISMISSED_NUDGE_IDS = 100;

export const NUDGE_PRIORITY: readonly LiveNudgeKind[] = [
  "open_question_stale",
  "monologue_long",
  "pace_fast",
  "talk_heavy",
];

const EPOCH_MS_THRESHOLD = 100_000_000_000;
const MAX_MUTED_MEETING_IDS = 100;
const FUTURE_CLOCK_SKEW_TOLERANCE_MS = 30_000;

export function emptyLiveNudgeCooldown(): LiveNudgeCooldownState {
  return { lastShownAtMs: null, lastClearedAtMs: null, lastByKind: {}, dismissedIds: {} };
}

export function addDismissedNudgeId(
  dismissedIds: Record<string, true>,
  nudgeId: string,
): Record<string, true> {
  const keys = Object.keys(dismissedIds);
  if (dismissedIds[nudgeId]) return dismissedIds;
  const trimmed =
    keys.length >= MAX_DISMISSED_NUDGE_IDS
      ? keys.slice(keys.length - MAX_DISMISSED_NUDGE_IDS + 1)
      : keys;
  const next: Record<string, true> = {};
  for (const key of trimmed) next[key] = true;
  next[nudgeId] = true;
  return next;
}

export function readLiveNudgePrefs(): LiveNudgePrefs {
  if (typeof window === "undefined") return { enabled: true, mutedMeetingIds: [] };
  try {
    const raw = window.localStorage.getItem(LIVE_NUDGE_PREFS_KEY);
    if (!raw) return { enabled: true, mutedMeetingIds: [] };
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return { enabled: true, mutedMeetingIds: [] };
    const obj = parsed as { enabled?: unknown; mutedMeetingIds?: unknown };
    return {
      enabled: obj.enabled !== false,
      mutedMeetingIds: Array.isArray(obj.mutedMeetingIds)
        ? obj.mutedMeetingIds
            .filter((id): id is string => typeof id === "string" && id.trim().length > 0)
            .slice(-MAX_MUTED_MEETING_IDS)
        : [],
    };
  } catch {
    return { enabled: true, mutedMeetingIds: [] };
  }
}

export function writeLiveNudgePrefs(prefs: LiveNudgePrefs): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      LIVE_NUDGE_PREFS_KEY,
      JSON.stringify({
        enabled: prefs.enabled,
        mutedMeetingIds: [...new Set(prefs.mutedMeetingIds.filter(Boolean))].slice(-MAX_MUTED_MEETING_IDS),
      }),
    );
  } catch {
    // Storage may be disabled in private browsing or tests.
  }
}

export function isMeetingLiveNudgesMuted(prefs: LiveNudgePrefs, meetingId: string): boolean {
  return !prefs.enabled || prefs.mutedMeetingIds.includes(meetingId);
}

export function setMeetingLiveNudgesMuted(prefs: LiveNudgePrefs, meetingId: string, muted: boolean): LiveNudgePrefs {
  const cleanId = meetingId.trim();
  if (!cleanId) return prefs;
  const set = new Set(prefs.mutedMeetingIds);
  if (muted) set.add(cleanId);
  else set.delete(cleanId);
  return { ...prefs, mutedMeetingIds: [...set].slice(-MAX_MUTED_MEETING_IDS) };
}

function isEpochMs(value: number): boolean {
  return value > EPOCH_MS_THRESHOLD;
}

function normalizeSpeakerKey(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase();
}

function speakerTokens(normalized: string): string[] {
  return normalized.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** Exact or whole-token match so short names like "An" never match "Trang" or "Thanh". */
function isSpeakerNameMatch(candidateRaw: string, userRaw: string | null | undefined): boolean {
  const user = normalizeSpeakerKey(userRaw || "");
  const candidate = normalizeSpeakerKey(candidateRaw || "");
  if (user.length < 2 || candidate.length < 2) return false;
  if (candidate === user) return true;
  const userTokens = speakerTokens(user);
  const candidateTokens = speakerTokens(candidate);
  if (userTokens.length === 0 || candidateTokens.length === 0) return false;
  // Every token in the shorter name must match a complete token in the longer name.
  if (userTokens.length <= candidateTokens.length) {
    return userTokens.every((tok) => tok.length >= 2 && candidateTokens.includes(tok));
  }
  return candidateTokens.every((tok) => tok.length >= 2 && userTokens.includes(tok));
}

function lineSpeakerIdentity(line: TranscriptLine): string {
  const withId = line as TranscriptLine & { speakerId?: string | null };
  const id = typeof withId.speakerId === "string" ? withId.speakerId.trim() : "";
  if (id) return `id:${id.toLowerCase()}`;
  return `name:${normalizeSpeakerKey(line.speaker || "")}`;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0;
}

function truncateQuote(text: string, max = 72): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

/** Strict speaker match for personal nudges (`pace_fast`, `talk_heavy`).
 *  Never falls back to `speakers[0]` and never performs arbitrary substring matching. */
export function matchCurrentUserSpeaker(
  speakers: SpeakerTalkStat[],
  currentUserName?: string | null,
): SpeakerTalkStat | null {
  const needle = normalizeSpeakerKey(currentUserName || "");
  if (needle.length < 2) return null;
  const exact = speakers.find((s) => normalizeSpeakerKey(s.speaker) === needle);
  if (exact) return exact;
  return speakers.find((s) => isSpeakerNameMatch(s.speaker, currentUserName)) ?? null;
}

interface LineSpan {
  line: TranscriptLine;
  speakerKey: string;
  speakerLabel: string;
  start: number;
  end: number;
  epoch: boolean;
  words: number;
}

function lineSpan(line: TranscriptLine): LineSpan | null {
  if (line.completed === false) return null;
  const speakerLabel = (line.speaker || "").trim();
  if (!speakerLabel) return null;
  const words = countWords(line.text || "");
  if (
    typeof line.tsMs === "number" &&
    typeof line.endTsMs === "number" &&
    Number.isFinite(line.tsMs) &&
    Number.isFinite(line.endTsMs)
  ) {
    const startEpoch = isEpochMs(line.tsMs);
    const endEpoch = isEpochMs(line.endTsMs);
    if (startEpoch === endEpoch && line.endTsMs > line.tsMs) {
      return {
        line,
        speakerKey: lineSpeakerIdentity(line),
        speakerLabel,
        start: line.tsMs,
        end: Math.min(line.endTsMs, line.tsMs + MAX_SEGMENT_DURATION_MS),
        epoch: startEpoch,
        words,
      };
    }
  }
  return null;
}

function mergeDuration(intervals: Array<{ start: number; end: number }>): number {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  let total = 0;
  let curStart = sorted[0].start;
  let curEnd = sorted[0].end;
  for (let i = 1; i < sorted.length; i++) {
    const next = sorted[i];
    if (next.start <= curEnd) {
      if (next.end > curEnd) curEnd = next.end;
    } else {
      total += curEnd - curStart;
      curStart = next.start;
      curEnd = next.end;
    }
  }
  return total + (curEnd - curStart);
}

/** Merge overlapping spans while deduplicating words proportional to newly covered duration. */
function computeWindowDurationAndWords(
  slices: Array<{ start: number; end: number; words: number }>,
): { durationMs: number; words: number } {
  if (slices.length === 0) return { durationMs: 0, words: 0 };
  const sorted = [...slices].sort((a, b) => a.start - b.start || a.end - b.end);
  let durationMs = 0;
  let words = 0;
  let coveredEnd = -Infinity;

  for (const slice of sorted) {
    const spanDur = slice.end - slice.start;
    if (spanDur <= 0) continue;
    const effStart = Math.max(slice.start, coveredEnd);
    if (slice.end <= effStart) continue;
    const addedDur = slice.end - effStart;
    durationMs += addedDur;
    words += slice.words * (addedDur / spanDur);
    coveredEnd = slice.end;
  }
  return { durationMs, words };
}

function resolveItemAgeMs(
  startMs: number | undefined,
  nowMs: number,
  firstEpochTsMs?: number,
  tailRelativeMs?: number | null,
): number | null {
  if (typeof startMs !== "number" || !Number.isFinite(startMs) || startMs < 0) return null;
  if (isEpochMs(startMs)) {
    if (!isEpochMs(nowMs)) return null;
    if (startMs - nowMs > FUTURE_CLOCK_SKEW_TOLERANCE_MS) return null;
    const age = nowMs - startMs;
    if (age < 0 || age > OPEN_QUESTION_MAX_AGE_MS) return null;
    return age;
  }
  if (typeof firstEpochTsMs === "number" && isEpochMs(firstEpochTsMs) && isEpochMs(nowMs)) {
    const anchoredStart = firstEpochTsMs + startMs;
    if (anchoredStart - nowMs > FUTURE_CLOCK_SKEW_TOLERANCE_MS) return null;
    const age = nowMs - anchoredStart;
    if (age < 0 || age > OPEN_QUESTION_MAX_AGE_MS) return null;
    return age;
  }
  if (typeof tailRelativeMs === "number" && Number.isFinite(tailRelativeMs) && !isEpochMs(tailRelativeMs)) {
    const age = tailRelativeMs - startMs;
    return age >= 0 && age <= OPEN_QUESTION_MAX_AGE_MS ? age : null;
  }
  return null;
}

function resolveLangForText(explicit: PaceLang | undefined, sampleText: string): "en" | "vi" {
  if (explicit === "vi" || explicit === "en") return explicit;
  return detectTextLang(sampleText);
}

export interface EvaluateLiveNudgesInput {
  phase: "loading" | "prep" | "live" | "post";
  lines: TranscriptLine[];
  items?: LiveMeetingItem[];
  currentUserName?: string | null;
  meetingType?: MeetingTypePreset;
  nowMs: number;
  firstTsMs?: number;
  lang?: PaceLang;
}

export function evaluateLiveCoachingNudges(input: EvaluateLiveNudgesInput): LiveNudge[] {
  if (input.phase !== "live") return [];
  const { lines, items = [], currentUserName, meetingType, nowMs, firstTsMs } = input;
  const completedLines = lines.filter((l) => l.completed !== false);

  // Compute epoch anchor strictly from epoch-ms lines so a stray relative segment cannot disable aging.
  let firstEpochTsMs: number | undefined =
    typeof firstTsMs === "number" && isEpochMs(firstTsMs) ? firstTsMs : undefined;
  if (firstEpochTsMs === undefined) {
    for (const line of completedLines) {
      if (typeof line.tsMs === "number" && Number.isFinite(line.tsMs) && isEpochMs(line.tsMs)) {
        if (firstEpochTsMs === undefined || line.tsMs < firstEpochTsMs) firstEpochTsMs = line.tsMs;
      }
    }
  }

  // Sort chronologically by (start, end) so out-of-order segments never skew trailing runs.
  const measuredSpans = completedLines
    .map(lineSpan)
    .filter((s): s is LineSpan => s !== null)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const tailRelativeMs = (() => {
    for (let i = measuredSpans.length - 1; i >= 0; i--) {
      if (!measuredSpans[i].epoch) return measuredSpans[i].end;
    }
    return null;
  })();

  const candidates: LiveNudge[] = [];

  // 1. Open question stale (> 75s) — scan all evidence items (skip non-timestamp doc refs).
  let oldestQuestion: { item: LiveMeetingItem; ageMs: number; startMs?: number; segmentId?: string } | null = null;
  for (const item of items) {
    if (item.type !== "question" || item.status !== "open" || item.stale) continue;
    const ev = (item.evidence || []).find(
      (ref) => typeof ref.start_ms === "number" && Number.isFinite(ref.start_ms) && ref.start_ms >= 0,
    );
    if (!ev) continue;
    const ageMs = resolveItemAgeMs(ev.start_ms, nowMs, firstEpochTsMs, tailRelativeMs);
    if (ageMs === null || ageMs <= OPEN_QUESTION_STALE_MS) continue;
    if (!oldestQuestion || ageMs > oldestQuestion.ageMs) {
      oldestQuestion = { item, ageMs, startMs: ev.start_ms, segmentId: ev.segment_id };
    }
  }
  if (oldestQuestion) {
    const lang = resolveLangForText(input.lang, oldestQuestion.item.text);
    const shortQ = truncateQuote(oldestQuestion.item.text, 64);
    const ageLabel = formatTalkDuration(oldestQuestion.ageMs);
    candidates.push({
      id: `open_question_stale:${oldestQuestion.item.id}`,
      kind: "open_question_stale",
      severity: "warn",
      title: lang === "vi" ? "Câu hỏi mở" : "Open question",
      message:
        lang === "vi"
          ? `Câu hỏi chưa được trả lời (${ageLabel}): "${shortQ}"`
          : `Unanswered for ${ageLabel}: "${shortQ}"`,
      actionLabel: lang === "vi" ? "Tra cứu" : "Look up",
      actionKind: "lookup_question",
      itemId: oldestQuestion.item.id,
      segmentId: oldestQuestion.segmentId,
      startMs: oldestQuestion.startMs,
      metric: ageLabel,
      detectedAtMs: nowMs,
    });
  }

  // 2. Active trailing monologue (> 150s, merging same-speaker gaps <= 8s, fresh against nowMs)
  if (measuredSpans.length > 0) {
    const last = measuredSpans[measuredSpans.length - 1];
    const isFresh =
      !last.epoch ||
      !isEpochMs(nowMs) ||
      (nowMs - last.end <= MONOLOGUE_MAX_GAP_MS && last.start - nowMs <= FUTURE_CLOCK_SKEW_TOLERANCE_MS);

    if (isFresh) {
      const runSpans: LineSpan[] = [last];
      let earliestStart = last.start;
      let latestEnd = last.end;
      for (let i = measuredSpans.length - 2; i >= 0; i--) {
        const prev = measuredSpans[i];
        if (prev.speakerKey !== last.speakerKey || prev.epoch !== last.epoch) break;
        // Bidirectional gap guard handles overlapping or out-of-order timestamps safely.
        if (earliestStart - prev.end > MONOLOGUE_MAX_GAP_MS || prev.start - latestEnd > MONOLOGUE_MAX_GAP_MS) {
          break;
        }
        runSpans.push(prev);
        if (prev.start < earliestStart) earliestStart = prev.start;
        if (prev.end > latestEnd) latestEnd = prev.end;
      }
      const runDurationMs = mergeDuration(runSpans.map((s) => ({ start: s.start, end: s.end })));
      if (runDurationMs > LONG_MONOLOGUE_MS) {
        const firstInRun = runSpans.reduce((min, cur) => (cur.start < min.start ? cur : min), runSpans[0]);
        const runText = runSpans.map((s) => s.line.text || "").join(" ");
        const lang = resolveLangForText(input.lang, runText);
        const isCurrentUser = isSpeakerNameMatch(last.speakerLabel, currentUserName);
        const durLabel = formatTalkDuration(runDurationMs);
        candidates.push({
          id: `monologue_long:${last.speakerKey}:${firstInRun.line.id || Math.round(firstInRun.start)}`,
          kind: "monologue_long",
          severity: "warn",
          title: lang === "vi" ? "Nói liên tục" : "Long monologue",
          message:
            lang === "vi"
              ? isCurrentUser
                ? `Bạn đã nói liên tục ${durLabel} — tạm dừng hỏi mọi người theo kịp chưa?`
                : `${last.speakerLabel} đã nói liên tục ${durLabel} — cân nhắc hỏi lại để mở thảo luận.`
              : isCurrentUser
                ? `You've spoken ${durLabel} straight — pause to check alignment?`
                : `${last.speakerLabel} has spoken ${durLabel} straight — check in or summarize.`,
          actionLabel: lang === "vi" ? "Xem đoạn" : "Jump",
          actionKind: "jump_segment",
          segmentId: firstInRun.line.id,
          startMs: firstInRun.start,
          metric: durLabel,
          detectedAtMs: nowMs,
        });
      }
    }
  }

  // Personal speaker metrics require strict speaker match (whole-token / exact, never speakers[0]).
  const stats = completedLines.length > 0 ? computeSpeakerStats(completedLines) : null;
  const matchedUser = stats ? matchCurrentUserSpeaker(stats.speakers, currentUserName) : null;

  // 3. Fast pace in trailing 60s window anchored to nowMs (epoch) or tailAnchor (relative).
  if (matchedUser && measuredSpans.length > 0) {
    const matchedSpans = measuredSpans.filter((span) => isSpeakerNameMatch(span.speakerLabel, matchedUser.speaker));
    const userLast = matchedSpans[matchedSpans.length - 1];
    if (userLast) {
      const useNowAnchor = userLast.epoch && isEpochMs(nowMs);
      const windowEnd = useNowAnchor ? nowMs : measuredSpans[measuredSpans.length - 1].end;
      const windowStart = windowEnd - PACE_WINDOW_MS;
      const userIsFresh =
        !useNowAnchor ||
        (nowMs - userLast.end <= PACE_WINDOW_MS && userLast.start - nowMs <= FUTURE_CLOCK_SKEW_TOLERANCE_MS);

      if (userIsFresh) {
        const slices: Array<{ start: number; end: number; words: number }> = [];
        const sampleParts: string[] = [];
        let firstWindowSpan: LineSpan | null = null;

        for (const span of matchedSpans) {
          if (span.epoch !== userLast.epoch) continue;
          if (span.end <= windowStart || span.start >= windowEnd) continue;
          const overlapStart = Math.max(span.start, windowStart);
          const overlapEnd = Math.min(span.end, windowEnd);
          const spanDur = span.end - span.start;
          if (overlapEnd <= overlapStart || spanDur <= 0) continue;
          slices.push({
            start: overlapStart,
            end: overlapEnd,
            words: span.words * ((overlapEnd - overlapStart) / spanDur),
          });
          sampleParts.push(span.line.text || "");
          if (!firstWindowSpan || span.start < firstWindowSpan.start) firstWindowSpan = span;
        }

        const { durationMs: windowDurationMs, words: windowWords } = computeWindowDurationAndWords(slices);
        const roundedWords = Math.round(windowWords);
        if (roundedWords >= PACE_MIN_WORDS && windowDurationMs >= PACE_MIN_DURATION_MS) {
          const wpm = Math.round(windowWords / (windowDurationMs / 60_000));
          const sampleText = sampleParts.join(" ");
          const lang = resolveLangForText(input.lang, sampleText);
          const badge = paceCoachingBadge(wpm, { lang, sampleText });
          if (badge?.tone === "warn") {
            const stableKey = normalizeSpeakerKey(matchedUser.speaker);
            candidates.push({
              id: `pace_fast:${stableKey}`,
              kind: "pace_fast",
              severity: "warn",
              title: lang === "vi" ? "Tốc độ nói" : "Speaking pace",
              message:
                lang === "vi"
                  ? `Bạn đang nói hơi nhanh (${wpm} WPM) — ngắt nghỉ nhẹ giữa các ý.`
                  : `Speaking briskly at ${wpm} WPM — pause briefly between points.`,
              actionLabel: lang === "vi" ? "Xem đoạn" : "Jump",
              actionKind: firstWindowSpan?.line.id ? "jump_segment" : "none",
              segmentId: firstWindowSpan?.line.id,
              startMs: firstWindowSpan?.start,
              metric: `${wpm} WPM`,
              detectedAtMs: nowMs,
            });
          }
        }
      }
    }
  }

  // 4. Talk-heavy ratio (matched user only, >= 2 speakers, >= 3m total speech)
  if (matchedUser && stats && stats.speakers.length >= 2 && stats.totalDurationMs >= TALK_HEAVY_MIN_TOTAL_MS) {
    const assessment = assessTalkToListen(matchedUser, stats.speakers.length, meetingType);
    if (assessment?.tone === "warn") {
      const tailText = completedLines.slice(-4).map((l) => l.text || "").join(" ");
      const lang = resolveLangForText(input.lang, tailText);
      candidates.push({
        id: `talk_heavy:${normalizeSpeakerKey(matchedUser.speaker)}`,
        kind: "talk_heavy",
        severity: "info",
        title: lang === "vi" ? "Tỷ lệ nói" : "Talk balance",
        message:
          lang === "vi"
            ? `Bạn đang nói ${assessment.talkPct}% (${assessment.targetLabel}) — thử đặt 1 câu hỏi mở.`
            : `You're at ${assessment.talkPct}% talk time (${assessment.targetLabel}) — try an open question.`,
        actionKind: "none",
        metric: `${assessment.talkPct}%`,
        detectedAtMs: nowMs,
      });
    }
  }

  const order = new Map<LiveNudgeKind, number>(NUDGE_PRIORITY.map((k, idx) => [k, idx]));
  return candidates.sort((a, b) => (order.get(a.kind) ?? 99) - (order.get(b.kind) ?? 99));
}

export function selectVisibleLiveNudge(
  candidates: LiveNudge[],
  cooldown: LiveNudgeCooldownState,
  opts: {
    nowMs: number;
    activeNudgeId: string | null;
    enabled: boolean;
    muted: boolean;
  },
): { nudge: LiveNudge | null; nextCooldown: LiveNudgeCooldownState } {
  const clearCooldown = (): LiveNudgeCooldownState =>
    opts.activeNudgeId
      ? { ...cooldown, lastClearedAtMs: opts.nowMs }
      : cooldown;

  if (!opts.enabled || opts.muted) {
    return { nudge: null, nextCooldown: clearCooldown() };
  }

  // Keep the currently visible nudge steady until resolved or dismissed.
  if (opts.activeNudgeId && !cooldown.dismissedIds[opts.activeNudgeId]) {
    const stillActive = candidates.find((c) => c.id === opts.activeNudgeId);
    if (stillActive) return { nudge: stillActive, nextCooldown: cooldown };
  }

  // Active nudge just resolved or was dismissed: record clear timestamp so the next nudge waits 45s.
  const effectiveCooldown = clearCooldown();
  if (candidates.length === 0) {
    return { nudge: null, nextCooldown: effectiveCooldown };
  }

  // Measure global breathing room from whichever occurred later: last clear/dismiss or last show.
  const lastActivityAt =
    effectiveCooldown.lastClearedAtMs !== null && effectiveCooldown.lastShownAtMs !== null
      ? Math.max(effectiveCooldown.lastClearedAtMs, effectiveCooldown.lastShownAtMs)
      : (effectiveCooldown.lastClearedAtMs ?? effectiveCooldown.lastShownAtMs);
  if (lastActivityAt !== null && opts.nowMs - lastActivityAt < NUDGE_GLOBAL_COOLDOWN_MS) {
    return { nudge: null, nextCooldown: effectiveCooldown };
  }

  for (const candidate of candidates) {
    if (effectiveCooldown.dismissedIds[candidate.id]) continue;
    const lastForKind = effectiveCooldown.lastByKind[candidate.kind];
    if (typeof lastForKind === "number" && opts.nowMs - lastForKind < NUDGE_KIND_COOLDOWN_MS) {
      continue;
    }
    return {
      nudge: candidate,
      nextCooldown: {
        ...effectiveCooldown,
        lastShownAtMs: opts.nowMs,
        lastByKind: { ...effectiveCooldown.lastByKind, [candidate.kind]: opts.nowMs },
      },
    };
  }

  return { nudge: null, nextCooldown: effectiveCooldown };
}
