/** Core owns phrase boundaries. This projection only pairs exact source IDs/text for display. */
export interface TranslationGroup {
  group_id: string;
  members: { segment_id: string; source_text: string; revision?: number }[];
  source_text: string; translated_text: string | null; ready: boolean;
  speaker_id: string; speaker_name: string; start_ms: number; end_ms: number;
  status?: "waiting" | "pending" | "running" | "retrying" | "failed" | "complete";
  retry_after?: number; attempts?: number; error_code?: string;
}

interface SourceSegment { id?: string; text: string; completed?: boolean; tsMs?: number; endTsMs?: number; speakerId?: string; speaker?: string; revision?: number }
export interface PhraseTranslation { groupId: string; text: string | null; ready: boolean; memberIds: string[]; sourceParts?:string[]; status?: TranslationGroup['status']; sourceExact?: boolean }

const GROUP_PAUSE_MS = 1800;
const GROUP_MAX_SPAN_MS = 8500;
const GROUP_MAX_WORDS = 28;
const GROUP_MAX_CHARS = 240;
const GROUP_MIN_SENTENCE_WORDS = 3;
const GROUP_SENTENCE_END = /[.!?。！？]["”’)\]]*$/;

function segmentSpeakerKey(seg: Pick<SourceSegment, "speakerId" | "speaker">): string {
  return (seg.speakerId || seg.speaker || "").trim();
}

function segmentStartMs(seg: SourceSegment): number | undefined {
  return typeof seg.tsMs === "number" && Number.isFinite(seg.tsMs) ? seg.tsMs : undefined;
}

function segmentEndMs(seg: SourceSegment): number | undefined {
  if (typeof seg.endTsMs === "number" && Number.isFinite(seg.endTsMs)) return seg.endTsMs;
  return segmentStartMs(seg);
}

/** Client-side 3A phrase grouping matching backend `translation_groups.py` boundaries for
 *  finalized segments without a server group yet (non-destructive; drafts stay untouched). */
export function groupSourceSegments<T extends SourceSegment>(segments: T[]): (T & { translation?: PhraseTranslation })[] {
  const result: (T & { translation?: PhraseTranslation })[] = [];
  let current: T[] = [];

  const flush = () => {
    if (!current.length) return;
    if (current.length === 1) {
      result.push(current[0]);
      current = [];
      return;
    }
    const first = current[0];
    const last = current[current.length - 1];
    const joined = current.map((s) => s.text.trim()).join(" ");
    const memberIds = current.map((s) => s.id!).filter(Boolean);
    result.push({
      ...first,
      text: joined,
      tsMs: first.tsMs,
      endTsMs: segmentEndMs(last) ?? first.endTsMs,
      translation: {
        groupId: `local:${first.id ?? result.length}`,
        text: null,
        ready: false,
        memberIds,
        sourceParts: current.map((s) => s.text),
      },
    });
    current = [];
  };

  for (const seg of segments) {
    const trimmed = seg.text.trim();
    if (seg.completed === false || !seg.id || !trimmed) {
      flush();
      result.push(seg);
      continue;
    }
    if (current.length > 0) {
      const prev = current[current.length - 1];
      const first = current[0];
      const sameSpeaker = segmentSpeakerKey(seg) === segmentSpeakerKey(prev);
      const prevEnd = segmentEndMs(prev);
      const nextStart = segmentStartMs(seg);
      const firstStart = segmentStartMs(first);
      const nextEnd = segmentEndMs(seg);
      const gap = prevEnd !== undefined && nextStart !== undefined ? nextStart - prevEnd : 0;
      const combinedSpan = firstStart !== undefined && nextEnd !== undefined ? nextEnd - firstStart : 0;
      const joinedNow = current.map((s) => s.text.trim()).join(" ");
      const candidateText = `${joinedNow} ${trimmed}`;
      const candidateWords = candidateText.split(/\s+/).filter(Boolean).length;
      // Match backend `translation_groups.py` symmetrically (allow slight negative overlap `gap < 0`).
      if (
        !sameSpeaker ||
        gap >= GROUP_PAUSE_MS ||
        candidateText.length > GROUP_MAX_CHARS ||
        candidateWords > GROUP_MAX_WORDS ||
        combinedSpan > GROUP_MAX_SPAN_MS
      ) {
        flush();
      }
    }
    current.push(seg);
    const text = current.map((s) => s.text.trim()).join(" ");
    const words = text.split(/\s+/).filter(Boolean).length;
    const firstStart = segmentStartMs(current[0]);
    const curEnd = segmentEndMs(seg);
    const span = firstStart !== undefined && curEnd !== undefined ? curEnd - firstStart : 0;
    if (
      (words >= GROUP_MIN_SENTENCE_WORDS && GROUP_SENTENCE_END.test(text)) ||
      words >= GROUP_MAX_WORDS ||
      text.length >= GROUP_MAX_CHARS ||
      span >= GROUP_MAX_SPAN_MS
    ) {
      flush();
    }
  }
  flush();
  return result;
}

export function projectOrGroupSegments<T extends SourceSegment>(
  segments: T[],
  groups: TranslationGroup[],
  options: { groupFallback?: boolean } = {},
): (T & { translation?: PhraseTranslation })[] {
  const projected = projectTranslationGroups(segments, groups);
  if (!options.groupFallback) return projected;
  const output: (T & { translation?: PhraseTranslation })[] = [];
  let ungrouped: T[] = [];
  const flushUngrouped = () => {
    if (!ungrouped.length) return;
    output.push(...groupSourceSegments(ungrouped));
    ungrouped = [];
  };
  for (const item of projected) {
    if (item.translation) {
      flushUngrouped();
      output.push(item);
    } else {
      ungrouped.push(item);
    }
  }
  flushUngrouped();
  return output;
}

export function projectTranslationGroups<T extends SourceSegment>(segments: T[], groups: TranslationGroup[]): (T & { translation?: PhraseTranslation })[] {
  const current = new Map(segments.filter(s => s.id).map(s => [s.id!, s]));
  const byMember = new Map<string, TranslationGroup>();
  const isLiveGroup = (group: TranslationGroup) =>
    group.group_id.startsWith("live:") && !group.ready && group.status === "waiting" && group.members.length === 1;
  // Durable canonical groups always supersede ephemeral live Redis groups.
  const orderedGroups = [...groups.filter(g => !isLiveGroup(g)), ...groups.filter(isLiveGroup)];
  for (const group of orderedGroups) {
    // A single edited/in-flight member invalidates the entire English phrase,
    // except ephemeral `live:` Redis groups which cover in-flight and unflushed segments.
    const known = group.members.filter(member => current.has(member.segment_id));
    const isLivePartial = isLiveGroup(group);
    if (!known.length || known.some(member => {
      const segment = current.get(member.segment_id)!;
      if (isLivePartial) {
        if (byMember.has(member.segment_id)) return true;
        const memberText = member.source_text.trim();
        const segText = segment.text.trim();
        const matches = segment.completed === false
          ? (segment.text === member.source_text || (memberText.length > 0 && segText.startsWith(memberText)))
          : (segment.text === member.source_text || (memberText.length > 0 && segText === memberText));
        if (!matches) return true;
        return !!(segment.speakerId && group.speaker_id && segment.speakerId !== group.speaker_id);
      }
      return segment.completed === false || segment.text !== member.source_text
        || (member.revision != null && segment.revision != null && member.revision !== segment.revision)
        || !!(segment.speakerId && group.speaker_id && segment.speakerId !== group.speaker_id);
    })) continue;
    for (const member of group.members) byMember.set(member.segment_id, group);
  }
  const seen = new Set<string>();
  const result: (T & { translation?: PhraseTranslation })[] = [];
  for (const segment of segments) {
    const group = segment.id ? byMember.get(segment.id) : undefined;
    if (!group) { result.push(segment); continue; }
    if (seen.has(group.group_id)) continue;
    seen.add(group.group_id);
    const isLivePartial = group.group_id.startsWith("live:") && !group.ready && group.status === "waiting";
    if (isLivePartial) {
      result.push({
        ...segment,
        translation: {
          groupId: group.group_id,
          text: group.translated_text,
          ready: false,
          status: group.status,
          sourceParts: [segment.text],
          memberIds: [segment.id!],
          sourceExact: segment.text.trim() === group.source_text.trim(),
        },
      });
      continue;
    }
    result.push({ ...segment, text: group.source_text,
      tsMs: group.start_ms > 100_000_000_000 ? group.start_ms : segment.tsMs,
      endTsMs: group.end_ms > 100_000_000_000 ? group.end_ms : segment.endTsMs,
      translation: { groupId: group.group_id, text: group.translated_text, ready: group.ready, status: group.status,
        sourceParts:group.members.map(m=>m.source_text), memberIds: group.members.map(m => m.segment_id) } });
  }
  return result;
}
