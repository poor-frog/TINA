import type { ProcessedNoteDTO } from "../surfaces/liveMeetings";
import type { MeetingChapterRecord, TranscriptLine } from "../surfaces/meetingModel";

export const SMART_FILTER_LABELS = {
  questions: "Questions",
  tasks: "Tasks",
  metrics: "Metrics",
  pricing: "Pricing",
  dates: "Dates & Times",
  topics: "Key Topics",
} as const;

export type SmartFilter = keyof typeof SMART_FILTER_LABELS;

const NON_TOPIC_CHAPTER_TITLES = new Set([
  "live transcript", "transcript", "discussion", "notes", "live digest", "general", "speaker", "unknown speaker",
]);

export function isRealChapterTitle(chapter?: string, speaker?: string): boolean {
  const title = chapter?.trim().toLowerCase();
  return Boolean(title && !NON_TOPIC_CHAPTER_TITLES.has(title) && title !== speaker?.trim().toLowerCase());
}

export function buildSmartTopics(
  lines: TranscriptLine[],
  notes: ProcessedNoteDTO[],
  chapters: MeetingChapterRecord[],
) {
  const confirmed = lines.filter((line) => line.id && line.completed !== false && line.text.trim());
  const byId = new Map(confirmed.map((line, index) => [line.id, index]));
  const topics = new Map<string, { title: string; lines: Set<TranscriptLine> }>();
  const add = (title: string, source: TranscriptLine) => {
    const key = title.normalize("NFC").toLowerCase();
    if (!topics.has(key)) topics.set(key, { title, lines: new Set() });
    topics.get(key)!.lines.add(source);
  };

  const EPOCH_THRESHOLD = 100_000_000_000;
  let firstEpochMs: number | undefined;
  for (const line of confirmed) {
    if (typeof line.tsMs === "number" && Number.isFinite(line.tsMs) && line.tsMs > EPOCH_THRESHOLD) {
      if (firstEpochMs === undefined || line.tsMs < firstEpochMs) firstEpochMs = line.tsMs;
    }
  }
  const toRelativeMs = (raw?: number | null): number | undefined => {
    if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
    if (raw > EPOCH_THRESHOLD) {
      return firstEpochMs !== undefined ? Math.max(0, raw - firstEpochMs) : undefined;
    }
    return Math.max(0, raw);
  };
  const confirmedRelMs = confirmed.map((line) => toRelativeMs(line.tsMs));
  const byTimestamp = new Map<number, number>();
  confirmed.forEach((line, index) => {
    if (typeof line.tsMs === "number" && Number.isFinite(line.tsMs) && !byTimestamp.has(line.tsMs)) {
      byTimestamp.set(line.tsMs, index);
    }
  });
  const resolveStartIndex = (chapter: MeetingChapterRecord): number | undefined => {
    if (chapter.segment_id) {
      const hit = byId.get(chapter.segment_id);
      if (hit !== undefined) return hit;
    }
    if (chapter.start_ms == null || !Number.isFinite(chapter.start_ms)) return undefined;
    const exact = byTimestamp.get(chapter.start_ms);
    if (exact !== undefined) return exact;
    const targetRel = toRelativeMs(chapter.start_ms);
    if (targetRel === undefined) return undefined;
    // Match the first confirmed line at or after the chapter's normalized offset (within 5s tolerance for slight rounding).
    for (let i = 0; i < confirmedRelMs.length; i++) {
      const lineRel = confirmedRelMs[i];
      if (lineRel !== undefined && lineRel >= targetRel - 500) return i;
    }
    return undefined;
  };

  // Resolve valid chapter boundaries independently so an unmatched chapter never collapses the preceding chapter to 1 line.
  const resolvedChapters = chapters
    .map((chapter, index) => ({ chapter, start: resolveStartIndex(chapter), index }))
    .filter((entry): entry is { chapter: MeetingChapterRecord; start: number; index: number } => entry.start !== undefined)
    .sort((a, b) => a.start - b.start || a.index - b.index);

  resolvedChapters.forEach((entry, idx) => {
    if (!isRealChapterTitle(entry.chapter.title)) return;
    let end = confirmed.length;
    for (let j = idx + 1; j < resolvedChapters.length; j++) {
      if (resolvedChapters[j].start > entry.start) {
        end = resolvedChapters[j].start;
        break;
      }
    }
    for (const source of confirmed.slice(entry.start, end)) add(entry.chapter.title.trim(), source);
  });
  for (const note of notes) {
    if (note.withdrawn || note.stale || !note.chapter || !isRealChapterTitle(note.chapter, note.speaker)) continue;
    for (const evidence of note.evidence ?? []) {
      if (!evidence || typeof evidence !== "object" || !("segment_id" in evidence) || typeof evidence.segment_id !== "string") continue;
      const index = byId.get(evidence.segment_id);
      if (index !== undefined) add(note.chapter.trim(), confirmed[index]);
    }
  }
  return topics;
}

const METRIC = /\d+(?:[.,]\d+)*\s*(?:%|percent\b|phần trăm|ms\b|gb\b|mb\b|kg\b|fps\b|users?\b|sign[- ]?ups?\b|requests?\b|orders?\b|units?\b|lượt\s+(?:đăng ký|truy cập|xem)|người dùng|đơn hàng)/iu;
const MONEY_PATTERNS = [
  /(?:[$€£₫]|\b(?:usd|vnd|eur|gbp))\s*\d/iu,
  /\d+(?:[.,]\d+)*\s*(?:(?:k|triệu|tỷ|million|billion)\s*)?(?:usd\b|vnd\b|eur\b|gbp\b|đồng(?!\p{L})(?!\s+(?:nghiệp|ý|đội|hành|bộ|sáng\s+lập|thuận|cảm|tình|nhất|loạt|thời|tâm|hồ|phục|môn|hương|chí|bào|tác|minh|tính|dạng|tốc|nghĩa)(?!\p{L}))|₫|dollars?\b|euros?\b)/iu,
  /(?:\bdiscount\b|giảm giá|chiết khấu)\s*(?:of\s+)?\d+(?:[.,]\d+)?\s*%/iu,
];
const DATE_TIME_PATTERNS = [
  /\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}[/.]\d{1,2}[/.]\d{4}\b|ngày\s+\d{1,2}(?:[/-]|\s+tháng\s+)\d{1,2}\b/iu,
  /\b(?:[01]?\d|2[0-3]):[0-5]\d\b|\b(?:1[0-2]|0?[1-9])(?:\s*:[0-5]\d)?\s*[ap]\.?m\b|\b\d{1,2}\s+giờ\s+(?:sáng|chiều|tối)/iu,
  /\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|next week)\b/iu,
  /(?:^|[^\p{L}])(?:chủ nhật|ngày mai|tuần sau|tháng sau)(?!\p{L})/iu,
  /(?<!\p{L})(?<!(?<!\p{L})(?:ý|ý kiến|bước|lần|phần|mục|điểm|câu|vấn đề|phương án|lựa chọn|cách|người|bên|loại|nhóm|đợt|vòng|hạng|cấp|bản|phiên bản|mức|giai đoạn|tầng|trang|dòng|cột|chương|bài|cơ hội|yêu cầu|nhiệm vụ|ưu tiên)\s+)thứ\s+(?:hai|ba|tư|năm|sáu|bảy|[2-7])(?!\p{L})/iu,
];

export function buildSmartFilterMatches(
  lines: TranscriptLine[],
  questionIds: ReadonlySet<string | undefined>,
  taskIds: ReadonlySet<string | undefined>,
  includePostFilters: boolean,
): Record<Exclude<SmartFilter, "topics">, Set<TranscriptLine>> {
  const matches = {
    questions: new Set<TranscriptLine>(),
    tasks: new Set<TranscriptLine>(),
    metrics: new Set<TranscriptLine>(),
    pricing: new Set<TranscriptLine>(),
    dates: new Set<TranscriptLine>(),
  };
  for (const line of lines) {
    if (line.completed === false || !line.text.trim()) continue;
    const text = line.text.normalize("NFC");
    if (/[?？]/u.test(text) || (line.id && questionIds.has(line.id))) matches.questions.add(line);
    if (line.id && taskIds.has(line.id)) matches.tasks.add(line);
    if (includePostFilters) {
      if (METRIC.test(text)) matches.metrics.add(line);
      if (MONEY_PATTERNS.some((pattern) => pattern.test(text))) matches.pricing.add(line);
      if (DATE_TIME_PATTERNS.some((pattern) => pattern.test(text))) matches.dates.add(line);
    }
  }
  return matches;
}
