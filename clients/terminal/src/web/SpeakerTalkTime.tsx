/** SpeakerTalkTime — Real per-speaker talk time, word pace (WPM), and share statistics computed
 *  directly from durable TINA transcript segments (`/api/transcripts/by-id/{meetingId}`). */
import type { MeetingTypePreset, TranscriptLine } from "../surfaces/meetingModel";

export interface MonologueSpan {
  speaker: string;
  durationMs: number;
  words: number;
  segmentId?: string;
  time?: string;
}

export interface FillerWordCount {
  term: string;
  count: number;
}

export interface SpeakerTalkStat {
  speaker: string;
  durationMs: number;
  sharePct: number;
  words: number;
  wpm: number;
  turns: number;
  conversationTurns: number;
  avgTurnMs: number;
  longestMonologue: MonologueSpan | null;
  questionsAsked: number;
  fillerCount: number;
  fillersPerMin: number;
  topFillers: FillerWordCount[];
  overlapsInitiated: number;
  color: string;
}

export interface MeetingTalkSummary {
  speakers: SpeakerTalkStat[];
  totalDurationMs: number;
  totalWords: number;
  totalSegments: number;
  totalConversationTurns: number;
  avgWpm: number;
  longestMonologue: MonologueSpan | null;
  totalQuestionsAsked: number;
  totalFillerCount: number;
  fillersPerMin: number;
  topFillers: FillerWordCount[];
  overlapCount: number;
  hasMeasuredOverlaps: boolean;
}

const SPEAKER_RING_COLORS = [
  "#91d7be", // Tina quiet mint
  "#3bb29b", // Tina bright teal
  "#e2b278", // warm champagne gold
  "#7da8e8", // calm slate blue
  "#c69cf4", // soft lavender
  "#e8958f", // muted coral
];

export const MAX_SEGMENT_DURATION_MS = 10 * 60_000;
export const MONOLOGUE_MAX_GAP_MS = 8_000;
const OVERLAP_MIN_MS = 400;
const FALLBACK_WPM = 145;
const EPOCH_MS_THRESHOLD = 100_000_000_000;

const TRIVIAL_QUESTION_RE =
  /^(?:ok|okay|huh|what|right|really|yeah|yes|no|sure|hm+|hả|à|ừ|sao|vậy|nhỉ|chứ|hở|ủa)$/iu;

const FILLER_PHRASE_RE =
  /(?<!\p{L})(?:you\s+know|i\s+mean|sort\s+of|kind\s+of|à\s+ờ|ờ\s+à|kiểu\s+như|nói\s+chung\s+là|thực\s+ra\s+thì|cái\s+kiểu|đại\s+loại\s+là|tức\s+là|um+|uhm+|uh+|erm+|hmm+|ừm+|ờm+|basically|actually|literally)(?!\p{L})/giu;

const CONTEXTUAL_LIKE_RE = /,\s*like\s*,/giu;

function normalizeFillerTerm(raw: string): string {
  const collapsed = raw.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
  if (/^u+m+$/.test(collapsed)) return "um";
  if (/^u+h+m+$/.test(collapsed)) return "uhm";
  if (/^u+h+$/.test(collapsed)) return "uh";
  if (/^e+r+m+$/.test(collapsed)) return "erm";
  if (/^h+m+$/.test(collapsed)) return "hmm";
  if (/^ừ+m+$/.test(collapsed)) return "ừm";
  if (/^ờ+m+$/.test(collapsed)) return "ờm";
  return collapsed;
}

export function extractFillerCounts(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  const normalized = text.normalize("NFC");
  if (!normalized.trim()) return counts;
  FILLER_PHRASE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILLER_PHRASE_RE.exec(normalized)) !== null) {
    const term = normalizeFillerTerm(match[0]);
    counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  CONTEXTUAL_LIKE_RE.lastIndex = 0;
  while (CONTEXTUAL_LIKE_RE.exec(normalized) !== null) {
    counts.set("like", (counts.get("like") ?? 0) + 1);
  }
  return counts;
}

function countMeaningfulQuestionsInSegment(text: string): number {
  const normalized = text.normalize("NFC").trim();
  if (!normalized || !/[?？]/u.test(normalized)) return 0;
  const parts = normalized.split(/[?？]+/u);
  let count = 0;
  // Last element after trailing `?` is either empty or a trailing non-question sentence.
  for (let i = 0; i < parts.length - 1; i++) {
    const clause = parts[i]
      .split(/[.!。\n]+/)
      .pop()
      ?.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
      .trim();
    if (!clause) continue;
    if (TRIVIAL_QUESTION_RE.test(clause)) continue;
    const words = clause.split(/\s+/).filter(Boolean).length;
    if (words >= 3 || clause.length >= 14) {
      count += 1;
    }
  }
  return count;
}

function mergeFillerMaps(target: Map<string, number>, incoming: Map<string, number>) {
  for (const [term, count] of incoming) {
    target.set(term, (target.get(term) ?? 0) + count);
  }
}

function topFillerList(counts: Map<string, number>, limit = 5): FillerWordCount[] {
  return [...counts.entries()]
    .map(([term, count]) => ({ term, count }))
    .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
    .slice(0, limit);
}

function ratePerMinute(count: number, durationMs: number): number {
  if (count <= 0 || durationMs < 15_000) return 0;
  return Math.round((count / (durationMs / 60_000)) * 10) / 10;
}

function isEpochMs(value: number): boolean {
  return value > EPOCH_MS_THRESHOLD;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).filter(Boolean).length;
}

function measuredSegmentInterval(line: TranscriptLine): { start: number; end: number; epoch: boolean } | null {
  if (
    typeof line.tsMs !== "number" ||
    typeof line.endTsMs !== "number" ||
    !Number.isFinite(line.tsMs) ||
    !Number.isFinite(line.endTsMs)
  ) {
    return null;
  }
  const startIsEpoch = isEpochMs(line.tsMs);
  const endIsEpoch = isEpochMs(line.endTsMs);
  // Never mix epoch-ms and relative-ms timestamps into a fake 10-minute clamped span.
  if (startIsEpoch !== endIsEpoch) return null;
  if (line.endTsMs <= line.tsMs) return null;
  const clampedEnd = Math.min(line.endTsMs, line.tsMs + MAX_SEGMENT_DURATION_MS);
  return { start: line.tsMs, end: clampedEnd, epoch: startIsEpoch };
}

function sumMergedIntervals(intervals: Array<{ start: number; end: number }>): number {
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
  total += curEnd - curStart;
  return total;
}

function estimateFallbackDurationMs(words: number): number {
  if (words <= 0) return 0;
  return Math.max(1200, Math.round((words / FALLBACK_WPM) * 60_000));
}

export function formatTalkDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function computeSpeakerStats(
  lines: TranscriptLine[],
  opts?: { questionSegmentIds?: ReadonlySet<string | undefined> },
): MeetingTalkSummary {
  interface SpeakerAccum {
    key: string;
    label: string;
    epochIntervals: Array<{ start: number; end: number }>;
    relIntervals: Array<{ start: number; end: number }>;
    estimatedMs: number;
    measuredWords: number;
    words: number;
    turns: number;
    conversationTurns: number;
    longestMonologue: MonologueSpan | null;
    questionsAsked: number;
    fillerCount: number;
    fillerMap: Map<string, number>;
    overlapsInitiated: number;
  }

  interface ActiveRun {
    groupKey: string;
    epochIntervals: Array<{ start: number; end: number }>;
    relIntervals: Array<{ start: number; end: number }>;
    estimatedMs: number;
    words: number;
    firstSegmentId?: string;
    firstTime?: string;
    lastInterval: { start: number; end: number; epoch: boolean } | null;
  }

  const bySpeaker = new Map<string, SpeakerAccum>();
  const measuredSpans: Array<{ groupKey: string; start: number; end: number; epoch: boolean }> = [];
  const meetingFillerMap = new Map<string, number>();
  let activeRun: ActiveRun | null = null;

  const finalizeRun = (run: ActiveRun | null) => {
    if (!run) return;
    const acc = bySpeaker.get(run.groupKey);
    if (!acc) return;
    const runDurationMs =
      sumMergedIntervals(run.epochIntervals) + sumMergedIntervals(run.relIntervals) + run.estimatedMs;
    acc.conversationTurns += 1;
    const candidate: MonologueSpan = {
      speaker: acc.label,
      durationMs: runDurationMs,
      words: run.words,
      segmentId: run.firstSegmentId,
      time: run.firstTime,
    };
    if (
      !acc.longestMonologue ||
      candidate.durationMs > acc.longestMonologue.durationMs ||
      (candidate.durationMs === acc.longestMonologue.durationMs && candidate.words > acc.longestMonologue.words)
    ) {
      acc.longestMonologue = candidate;
    }
  };

  for (const line of lines) {
    // Ignore live incomplete ASR drafts so talk time & word totals reflect confirmed speech.
    if (line.completed === false) continue;
    const words = countWords(line.text || "");
    const interval = measuredSegmentInterval(line);
    const estMs = interval ? 0 : estimateFallbackDurationMs(words);
    if (words === 0 && !interval && estMs === 0) continue;

    const rawLabel = (line.speaker || "").trim();
    const idKey = (line.speakerId || line.speakerKey || "").trim();
    const groupKey = idKey ? `id:${idKey}` : `name:${(rawLabel || "Speaker").toLowerCase()}`;
    const cur: SpeakerAccum = bySpeaker.get(groupKey) ?? {
      key: groupKey,
      label: rawLabel || "Speaker",
      epochIntervals: [],
      relIntervals: [],
      estimatedMs: 0,
      measuredWords: 0,
      words: 0,
      turns: 0,
      conversationTurns: 0,
      longestMonologue: null,
      questionsAsked: 0,
      fillerCount: 0,
      fillerMap: new Map<string, number>(),
      overlapsInitiated: 0,
    };
    // Prefer a specific speaker display name if a later segment resolved it from generic "Speaker".
    if (rawLabel && (cur.label === "Speaker" || rawLabel.toLowerCase() !== "speaker")) {
      cur.label = rawLabel;
    }
    if (interval) {
      if (interval.epoch) cur.epochIntervals.push({ start: interval.start, end: interval.end });
      else cur.relIntervals.push({ start: interval.start, end: interval.end });
      cur.measuredWords += words;
      measuredSpans.push({ groupKey, start: interval.start, end: interval.end, epoch: interval.epoch });
    } else {
      cur.estimatedMs += estMs;
    }
    cur.words += words;
    cur.turns += 1;

    // Questions asked in this confirmed segment (punctuation + optional recap/live-assist IDs)
    const punctuatedQs = countMeaningfulQuestionsInSegment(line.text || "");
    if (punctuatedQs > 0) {
      cur.questionsAsked += punctuatedQs;
    } else if (line.id && opts?.questionSegmentIds?.has(line.id)) {
      cur.questionsAsked += 1;
    }

    // Bilingual filler word counts (Unicode word boundaries, zero LLM calls)
    const segFillers = extractFillerCounts(line.text || "");
    if (segFillers.size > 0) {
      mergeFillerMaps(cur.fillerMap, segFillers);
      mergeFillerMaps(meetingFillerMap, segFillers);
      for (const n of segFillers.values()) cur.fillerCount += n;
    }

    bySpeaker.set(groupKey, cur);

    // Track consecutive same-speaker monologue runs (break on speaker change or silence gap > 8s)
    const canContinueRun = (() => {
      if (!activeRun || activeRun.groupKey !== groupKey) return false;
      if (activeRun.lastInterval && interval && activeRun.lastInterval.epoch === interval.epoch) {
        const gapMs = interval.start - activeRun.lastInterval.end;
        if (gapMs > MONOLOGUE_MAX_GAP_MS) return false;
      }
      return true;
    })();

    if (!canContinueRun) {
      finalizeRun(activeRun);
      activeRun = {
        groupKey,
        epochIntervals: interval && interval.epoch ? [{ start: interval.start, end: interval.end }] : [],
        relIntervals: interval && !interval.epoch ? [{ start: interval.start, end: interval.end }] : [],
        estimatedMs: estMs,
        words,
        firstSegmentId: line.id || undefined,
        firstTime: line.t || undefined,
        lastInterval: interval,
      };
    } else if (activeRun) {
      if (interval) {
        if (interval.epoch) activeRun.epochIntervals.push({ start: interval.start, end: interval.end });
        else activeRun.relIntervals.push({ start: interval.start, end: interval.end });
        activeRun.lastInterval = interval;
      } else {
        activeRun.estimatedMs += estMs;
      }
      activeRun.words += words;
      if (!activeRun.firstSegmentId && line.id) activeRun.firstSegmentId = line.id;
      if (!activeRun.firstTime && line.t) activeRun.firstTime = line.t;
    }
  }
  finalizeRun(activeRun);

  // Detect real cross-speaker overlaps using measured timestamps only (never synthetic estimates)
  let overlapCount = 0;
  const countOverlapsInClock = (spans: Array<{ groupKey: string; start: number; end: number }>) => {
    if (spans.length < 2) return;
    const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < sorted.length; i++) {
      const incoming = sorted[i];
      let overlappedOther = false;
      for (let j = i - 1; j >= 0; j--) {
        const prev = sorted[j];
        if (prev.end <= incoming.start) continue;
        if (prev.groupKey === incoming.groupKey) continue;
        const overlapMs = Math.min(prev.end, incoming.end) - incoming.start;
        if (overlapMs >= OVERLAP_MIN_MS && incoming.start <= prev.end - OVERLAP_MIN_MS) {
          overlappedOther = true;
          break;
        }
      }
      if (overlappedOther) {
        overlapCount += 1;
        const initiator = bySpeaker.get(incoming.groupKey);
        if (initiator) initiator.overlapsInitiated += 1;
      }
    }
  };
  if (bySpeaker.size >= 2) {
    countOverlapsInClock(measuredSpans.filter((s) => s.epoch));
    countOverlapsInClock(measuredSpans.filter((s) => !s.epoch));
  }

  const computed = [...bySpeaker.values()]
    .map((v) => {
      const measuredMs = sumMergedIntervals(v.epochIntervals) + sumMergedIntervals(v.relIntervals);
      const durationMs = measuredMs + v.estimatedMs;
      const longestMonologue = v.longestMonologue ? { ...v.longestMonologue, speaker: v.label } : null;
      return { ...v, measuredMs, durationMs, longestMonologue };
    })
    .sort((a, b) => b.durationMs - a.durationMs || b.words - a.words);

  const totalDurationMs = computed.reduce((sum, v) => sum + v.durationMs, 0);
  const totalMeasuredMs = computed.reduce((sum, v) => sum + v.measuredMs, 0);
  const totalMeasuredWords = computed.reduce((sum, v) => sum + v.measuredWords, 0);
  const totalWords = computed.reduce((sum, v) => sum + v.words, 0);
  const totalSegments = computed.reduce((sum, v) => sum + v.turns, 0);
  const totalConversationTurns = computed.reduce((sum, v) => sum + v.conversationTurns, 0);
  const totalQuestionsAsked = computed.reduce((sum, v) => sum + v.questionsAsked, 0);
  const totalFillerCount = computed.reduce((sum, v) => sum + v.fillerCount, 0);

  let longestMonologue: MonologueSpan | null = null;
  for (const v of computed) {
    if (
      v.longestMonologue &&
      (!longestMonologue ||
        v.longestMonologue.durationMs > longestMonologue.durationMs ||
        (v.longestMonologue.durationMs === longestMonologue.durationMs &&
          v.longestMonologue.words > longestMonologue.words))
    ) {
      longestMonologue = v.longestMonologue;
    }
  }

  const speakers: SpeakerTalkStat[] = computed.map((v, index) => {
    const sharePct = totalDurationMs > 0
      ? Math.round((v.durationMs / totalDurationMs) * 100)
      : totalWords > 0
        ? Math.round((v.words / totalWords) * 100)
        : 0;
    // Only report WPM when real measured duration (tsMs..endTsMs) exists; never show synthetic ~145 wpm.
    const measuredMins = v.measuredMs / 60_000;
    const wpm = measuredMins >= 0.05 && v.measuredWords > 0 ? Math.round(v.measuredWords / measuredMins) : 0;
    return {
      speaker: v.label,
      durationMs: v.durationMs,
      sharePct,
      words: v.words,
      wpm,
      turns: v.turns,
      conversationTurns: v.conversationTurns,
      avgTurnMs: v.conversationTurns > 0 ? Math.round(v.durationMs / v.conversationTurns) : 0,
      longestMonologue: v.longestMonologue,
      questionsAsked: v.questionsAsked,
      fillerCount: v.fillerCount,
      fillersPerMin: ratePerMinute(v.fillerCount, v.durationMs),
      topFillers: topFillerList(v.fillerMap, 4),
      overlapsInitiated: v.overlapsInitiated,
      color: SPEAKER_RING_COLORS[index % SPEAKER_RING_COLORS.length],
    };
  });

  const totalMeasuredMins = totalMeasuredMs / 60_000;
  const avgWpm = totalMeasuredMins >= 0.05 && totalMeasuredWords > 0 ? Math.round(totalMeasuredWords / totalMeasuredMins) : 0;

  return {
    speakers,
    totalDurationMs,
    totalWords,
    totalSegments,
    totalConversationTurns,
    avgWpm,
    longestMonologue,
    totalQuestionsAsked,
    totalFillerCount,
    fillersPerMin: ratePerMinute(totalFillerCount, totalDurationMs),
    topFillers: topFillerList(meetingFillerMap, 5),
    overlapCount,
    hasMeasuredOverlaps: speakers.length >= 2 && measuredSpans.length >= 2,
  };
}

export type CoachingBadgeTone = "good" | "warn" | "neutral";

export interface CoachingBadge {
  label: string;
  tone: CoachingBadgeTone;
  hint: string;
}

export interface TalkToListenAssessment {
  speaker: string;
  talkPct: number;
  listenPct: number;
  targetMin: number;
  targetMax: number;
  targetLabel: string;
  tone: CoachingBadgeTone;
  statusLabel: string;
}

export const LONG_MONOLOGUE_MS = 150_000; // 2m 30s

export type PaceLang = "en" | "vi" | "auto";

const VI_EXCLUSIVE_RE = /[ăâđêôơưĂÂĐÊÔƠƯạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳýỷỹỵẠẢẤẦẨẪẬẮẰẲẴẶẸẺẼẾỀỂỄỆỈỊỌỎỐỒỔỖỘỚỜỞỠỢỤỦỨỪỬỮỰỲÝỶỸỴ]/g;
const VI_DIACRITIC_RE = /[ăâđêôơưĂÂĐÊÔƠƯàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵÀÁẢÃẠẰẮẲẴẶẦẤẨẪẬÈÉẺẼẸỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌỒỐỔỖỘỜỚỞỠỢÙÚỦŨỤỪỨỬỮỰỲÝỶỸỴ]/g;
const LETTER_RE = /\p{L}/gu;

export function detectTextLang(sampleText?: string): "en" | "vi" {
  const text = (sampleText || "").normalize("NFC");
  if (!text) return "en";
  const exclusiveCount = text.match(VI_EXCLUSIVE_RE)?.length ?? 0;
  const letters = text.match(LETTER_RE)?.length ?? 0;
  if (letters === 0) return "en";
  // Require Vietnamese-exclusive characters with enough density (prevents single loanwords or
  // proper names like "Đà Nẵng" / "café résumé" inside English speech from flipping thresholds).
  if (exclusiveCount >= 2 && exclusiveCount / letters >= 0.04) return "vi";
  if (exclusiveCount >= 4) return "vi";
  const viCount = text.match(VI_DIACRITIC_RE)?.length ?? 0;
  return viCount >= 3 && letters >= 12 && viCount / letters >= 0.1 ? "vi" : "en";
}

export function paceCoachingBadge(
  wpm: number,
  opts?: { lang?: PaceLang; sampleText?: string },
): CoachingBadge | null {
  if (!Number.isFinite(wpm) || wpm <= 0) return null;
  const resolvedLang: "en" | "vi" =
    opts?.lang === "vi" || opts?.lang === "en"
      ? opts.lang
      : opts?.lang === "auto"
        ? detectTextLang(opts.sampleText)
        : "en";

  if (resolvedLang === "vi") {
    if (wpm < 140) {
      return { label: "Slow", tone: "neutral", hint: "Under 140 wpm conversational Vietnamese pace" };
    }
    if (wpm <= 200) {
      return { label: "Ideal", tone: "good", hint: "Inside 140–200 wpm clear Vietnamese pace" };
    }
    if (wpm <= 215) {
      return { label: "Brisk", tone: "neutral", hint: "Slightly brisk Vietnamese pace (201–215 wpm)" };
    }
    return { label: "Fast", tone: "warn", hint: "Over 215 wpm — pause briefly between points" };
  }

  if (wpm < 115) {
    return { label: "Slow", tone: "neutral", hint: "Under 115 wpm conversational range" };
  }
  if (wpm <= 165) {
    return { label: "Ideal", tone: "good", hint: "Inside 115–165 wpm clear conversational pace" };
  }
  if (wpm <= 170) {
    return { label: "Brisk", tone: "neutral", hint: "Slightly brisk pace (166–170 wpm)" };
  }
  return { label: "Fast", tone: "warn", hint: "Over 170 wpm — pause briefly between points" };
}

export function monologueCoachingBadge(durationMs: number): CoachingBadge | null {
  if (!Number.isFinite(durationMs) || durationMs <= LONG_MONOLOGUE_MS) return null;
  return { label: "Long", tone: "warn", hint: "Over 2m 30s continuous speech — pause to check alignment" };
}

export function fillerCoachingBadge(
  fillerCount: number,
  fillersPerMin: number,
  durationMs: number,
): CoachingBadge | null {
  if (fillersPerMin > 3) {
    return { label: "High", tone: "warn", hint: "Over 3 fillers/min — brief silent pauses improve clarity" };
  }
  if ((fillerCount === 0 && durationMs >= 15_000) || (fillersPerMin > 0 && fillersPerMin < 1)) {
    return { label: "Clean", tone: "good", hint: "Low VI/EN filler rate (< 1/min)" };
  }
  return null;
}

export function resolveTalkToListenSpeaker(
  speakers: SpeakerTalkStat[],
  activeSpeaker: string,
  currentUserName?: string,
): SpeakerTalkStat | null {
  if (speakers.length < 2) return null;
  if (activeSpeaker) {
    const matched = speakers.find((s) => s.speaker === activeSpeaker);
    if (matched) return matched;
  }
  const needle = (currentUserName || "").trim().toLowerCase();
  if (needle) {
    const exact = speakers.find((s) => s.speaker.trim().toLowerCase() === needle);
    if (exact) return exact;
    const partial = speakers.find((s) => {
      const low = s.speaker.trim().toLowerCase();
      return low.includes(needle) || needle.includes(low);
    });
    if (partial) return partial;
  }
  return speakers[0];
}

export function assessTalkToListen(
  speaker: SpeakerTalkStat | null,
  speakerCount: number,
  meetingType?: MeetingTypePreset,
): TalkToListenAssessment | null {
  if (!speaker || speakerCount < 2) return null;
  const talkPct = Math.max(0, Math.min(100, Math.round(speaker.sharePct)));
  const listenPct = 100 - talkPct;
  const equalShare = Math.round(100 / speakerCount);

  let targetMin: number;
  let targetMax: number;
  let targetLabel: string;

  switch (meetingType) {
    case "client":
      targetMin = 35;
      targetMax = 50;
      targetLabel = "Aim ~45/55 · Client";
      break;
    case "one_on_one":
      targetMin = 30;
      targetMax = 55;
      targetLabel = "Aim ~40/60 · 1-on-1";
      break;
    case "standup":
      targetMin = Math.max(10, equalShare - 12);
      targetMax = Math.min(60, equalShare + 15);
      targetLabel = `Target ~${equalShare}%/person · Standup`;
      break;
    case "tech_review":
      targetMin = Math.max(15, equalShare - 15);
      targetMax = Math.min(65, equalShare + 15);
      targetLabel = speakerCount === 2 ? "Target ~50/50 · Tech Review" : `Target ~${equalShare}%/person · Tech`;
      break;
    default:
      targetMin = Math.max(15, equalShare - 15);
      targetMax = Math.min(65, equalShare + 15);
      targetLabel = speakerCount === 2 ? "Target ~50/50" : `Target ~${equalShare}%/person`;
      break;
  }

  let tone: CoachingBadgeTone = "good";
  let statusLabel = "Balanced";
  if (talkPct > targetMax) {
    tone = "warn";
    statusLabel = "Talk-heavy";
  } else if (talkPct < targetMin) {
    tone = "neutral";
    statusLabel = "Listening";
  }

  return {
    speaker: speaker.speaker,
    talkPct,
    listenPct,
    targetMin,
    targetMax,
    targetLabel,
    tone,
    statusLabel,
  };
}
