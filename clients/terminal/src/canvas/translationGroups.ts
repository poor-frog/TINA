/** Core owns phrase boundaries. This projection only pairs exact source IDs/text for display. */
export interface TranslationGroup {
  group_id: string;
  members: { segment_id: string; source_text: string; revision?: number }[];
  source_text: string; translated_text: string | null; ready: boolean;
  speaker_id: string; speaker_name: string; start_ms: number; end_ms: number;
  status?: "waiting" | "pending" | "running" | "retrying" | "failed" | "complete";
  retry_after?: number; attempts?: number; error_code?: string;
}

interface SourceSegment { id?: string; text: string; completed?: boolean; tsMs?: number; endTsMs?: number; speakerId?: string; revision?: number }
export interface PhraseTranslation { groupId: string; text: string | null; ready: boolean; memberIds: string[]; sourceParts?:string[]; status?: TranslationGroup['status'] }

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
