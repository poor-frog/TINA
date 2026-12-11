import { botFetch, type BotConnection } from './bot-transcript';
import { openSseStream } from './sse-stream';
import type { TranscriptSegment } from './transcript-rendering';

export type TranscriptLanguage = 'vi' | 'en' | 'bilingual';
export const LANGUAGE_STORAGE_KEY = 'transcriptLanguage';
export function parseTranscriptLanguage(value: unknown, fallback: TranscriptLanguage = 'bilingual'): TranscriptLanguage {
  return value === 'vi' || value === 'en' || value === 'bilingual' ? value : fallback;
}
/** Prioritize the most recent finalized live turns in chronological order when the transcript exceeds 128 turns. */
export function prioritizeSegmentIds(segments: { completed?: boolean; segment_id?: string }[]): string[] {
  const confirmed = segments.filter(s => s.completed !== false && !!s.segment_id).map(s => s.segment_id!);
  return confirmed.length > 128 ? confirmed.slice(-128) : confirmed;
}
export interface TranslationGroup {
  group_id: string; members: { segment_id: string; source_text: string; revision?: number }[];
  source_text: string; translated_text: string | null; ready: boolean;
  speaker_id: string; speaker_name: string; start_ms: number; end_ms: number;
  status?: 'waiting' | 'pending' | 'running' | 'retrying' | 'failed' | 'complete';
  retry_after?: number; attempts?: number; error_code?: string;
}
export interface TranslationSnapshot {
  version: 'meeting-translation.v2';
  meeting_id: number; status: 'pending' | 'running' | 'paused' | 'complete';
  total: number; completed: number; retry_after: number; groups: TranslationGroup[];
  can_advance?: boolean; service_error?: string;
}

export interface PhraseTranslation { text: string | null; ready: boolean; sourceParts?:string[]; sourceIds?: string[]; status?: TranslationGroup['status']; acrossVoiceReply?: boolean }

/** Render backend-owned phrase boundaries; reject a stale group if any visible source changed. */
export function translationSegments<T extends TranscriptSegment & { speaker_id?: string; revision?: number }>(segments: T[], groups: TranslationGroup[],
  partition?: (segment: TranscriptSegment) => number): (T & { translation?: PhraseTranslation })[] {
  const current = new Map(segments.filter(s => s.segment_id).map(s => [s.segment_id!, s]));
  const byMember = new Map<string, TranslationGroup>();
  const splitGroups = new Map<TranslationGroup, T>();
  const isLiveGroup = (group: TranslationGroup) =>
    group.group_id.startsWith('live:') && !group.ready && group.status === 'waiting' && group.members.length === 1;
  // Match durable canonical groups first so they always supersede ephemeral live Redis groups.
  const orderedGroups = [...groups.filter(g => !isLiveGroup(g)), ...groups.filter(isLiveGroup)];
  for (const group of orderedGroups) {
    const known = group.members.filter(member => current.has(member.segment_id));
    const isLivePartial = isLiveGroup(group);
    if (!known.length || known.some(member => {
      const row = current.get(member.segment_id)!;
      if (isLivePartial) {
        if (byMember.has(member.segment_id)) return true;
        const memberText = member.source_text.trim();
        const rowText = row.text.trim();
        const textMatches = row.completed === false
          ? (row.text === member.source_text || (memberText.length > 0 && rowText.startsWith(memberText)))
          : (row.text === member.source_text || (memberText.length > 0 && rowText === memberText));
        if (!textMatches) return true;
        return !!(row.speaker_id && group.speaker_id && row.speaker_id !== group.speaker_id);
      }
      return row.completed === false || row.text !== member.source_text
        || (member.revision != null && row.revision != null && member.revision !== row.revision)
        || !!(row.speaker_id && group.speaker_id && row.speaker_id !== group.speaker_id);
    })) continue;
    if (partition && !isLivePartial) {
      const first = current.get(known[0].segment_id)!;
      const bucket = partition(first);
      if (known.some(member => partition(current.get(member.segment_id)!) !== bucket)) {
        // Keep the original segments in order. The translation applies to the entire phrase.
        const last = known.reduce((latest, member) => {
          const row = current.get(member.segment_id)!;
          return row.absolute_start_time >= latest.absolute_start_time ? row : latest;
        }, first);
        splitGroups.set(group, last);
      }
    }
    for (const member of group.members) byMember.set(member.segment_id, group);
  }
  const seen = new Set<string>();
  const result: (T & { translation?: PhraseTranslation })[] = [];
  for (const segment of segments) {
    const group = segment.segment_id ? byMember.get(segment.segment_id) : undefined;
    if (!group) { result.push(segment); continue; }
    const last = splitGroups.get(group);
    if (last) {
      result.push({ ...segment, translation: {
        text: segment === last ? group.translated_text : null, ready: group.ready, status: group.status,
        acrossVoiceReply: true,
      } });
      continue;
    }
    if (seen.has(group.group_id)) continue;
    seen.add(group.group_id);
    const isLivePartial = group.group_id.startsWith('live:') && !group.ready && group.status === 'waiting';
    if (isLivePartial) {
      result.push({
        ...segment,
        translation: {
          text: group.translated_text,
          ready: false,
          status: group.status,
          sourceParts: [segment.text],
          sourceIds: [segment.segment_id!],
        },
      });
      continue;
    }
    result.push({ ...segment, segment_id: group.group_id, text: group.source_text,
      absolute_start_time: group.start_ms > 100_000_000_000 ? new Date(group.start_ms).toISOString() : segment.absolute_start_time,
      absolute_end_time: group.end_ms > 100_000_000_000 ? new Date(group.end_ms).toISOString() : segment.absolute_end_time,
      translation: { text: group.translated_text, ready: group.ready, status: group.status,
        sourceParts: group.members.map(member => member.source_text),
        sourceIds: group.members.filter(member => current.has(member.segment_id)).map(member => member.segment_id) } });
  }
  return result;
}

/** Same authenticated backend cache as Terminal; provider keys never reach the extension. */
export const LIVE_POLL_DELAY_MS = 350;
export const SSE_FALLBACK_POLL_DELAY_MS = 5000;
export const TERMINAL_POLL_DELAY_MS = 10000;
export const ERROR_POLL_DELAY_MS = 10000;
const SSE_NUDGE_SUPPRESS_MS = 500;
export type TranslationHandle = (() => void) & { nudge: () => void };
export interface WatchTranslationOptions {
  /** Subscribe to GET /agent/meeting-translations/{id}/stream over Bearer fetch; slows poll to 5s heartbeat when live. */
  stream?: boolean;
  /** Fired immediately when Redis publishes a transcript/status delta over the shared SSE stream. */
  onTranscriptWake?: () => void;
  /** Notifies callers whether SSE push is currently connected (for slowing transcript polling to heartbeat). */
  onStreamState?: (connected: boolean) => void;
}

function isValidSnapshot(value: unknown, meetingId: number): value is TranslationSnapshot {
  if (!value || typeof value !== 'object') return false;
  const s = value as Partial<TranslationSnapshot>;
  return s.version === 'meeting-translation.v2' && s.meeting_id === meetingId && Array.isArray(s.groups);
}

function snapshotProgressKey(snapshot: TranslationSnapshot): string {
  const drafts = snapshot.groups
    .filter(g => g.status === 'waiting' && g.translated_text)
    .map(g => `${g.group_id}:${g.source_text.length}:${g.translated_text}`)
    .join('\n');
  return `${snapshot.completed ?? 0}|${drafts}`;
}

export function watchTranslation(config: BotConnection, meetingId: number,
  update: (snapshot: TranslationSnapshot) => void, error: () => void, retry = false,
  priority: () => string[] = () => [], options?: WatchTranslationOptions): TranslationHandle {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopSse: (() => void) | undefined;
  let sseConnected = false;
  let terminalDone = false;
  let lastSseSnapshotAt = 0;
  let advancing = false;
  let drafting = false;
  let polling = false;
  let queuedNudge = false;
  let force = retry;
  const currentPollDelay = () => (terminalDone ? TERMINAL_POLL_DELAY_MS : sseConnected ? SSE_FALLBACK_POLL_DELAY_MS : LIVE_POLL_DELAY_MS);
  const read = async (method = 'GET', retry = false) => {
    const response = await botFetch(config, `/agent/meeting-translations/${meetingId}`, {
      method,
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {},
      ...(method === 'POST' ? { body: JSON.stringify({ retry, segment_ids: priority().slice(0, 128) }) } : {}),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(method === 'POST' ? 90000 : 10000)]),
    });
    if (!response.ok) throw new Error('Translation unavailable');
    const snapshot = await response.json() as unknown;
    if (!isValidSnapshot(snapshot, meetingId)) throw new Error('Invalid translation');
    if (!abort.signal.aborted) update(snapshot);
    return snapshot;
  };
  const schedule = (delay: number) => {
    if (abort.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(poll, delay);
  };
  const draftOnce = async () => {
    if (drafting || abort.signal.aborted) return;
    drafting = true;
    try {
      await read('POST', false);
    } catch {
      // Independent live draft failures stay silent while durable loop owns error state.
    } finally {
      drafting = false;
    }
  };
  const advanceLoop = async (initialForce: boolean, initialKey: string) => {
    if (advancing || abort.signal.aborted) return;
    advancing = true;
    let retryNow = initialForce;
    let lastKey = initialKey;
    try {
      while (!abort.signal.aborted) {
        const next = await read('POST', retryNow);
        retryNow = false;
        const currentKey = snapshotProgressKey(next);
        if (next.status === 'complete' || next.can_advance === false || (next.retry_after > 0 && next.can_advance !== true) || currentKey === lastKey) break;
        lastKey = currentKey;
      }
    } catch {
      if (!abort.signal.aborted) error();
    } finally {
      advancing = false;
      if (queuedNudge && !abort.signal.aborted) {
        queuedNudge = false;
        schedule(0);
      }
    }
  };
  const handleSnapshot = (state: TranslationSnapshot) => {
    if (abort.signal.aborted) return;
    if (!advancing && state.status !== 'complete' && (state.can_advance !== false || force) && (state.retry_after === 0 || force || state.can_advance === true)) {
      const retryNow = force; force = false;
      void advanceLoop(retryNow, snapshotProgressKey(state));
    } else if (advancing && !drafting && state.can_advance === true) {
      // Durable LLM batch is still in flight; dispatch a concurrent fast-lane live draft refresh.
      void draftOnce();
    }
  };
  const poll = async () => {
    if (polling || abort.signal.aborted) {
      queuedNudge = true;
      return;
    }
    polling = true;
    let delay = currentPollDelay();
    try {
      const state = await read();
      handleSnapshot(state);
    } catch {
      if (!abort.signal.aborted) error();
      delay = ERROR_POLL_DELAY_MS;
    } finally {
      polling = false;
    }
    if (queuedNudge && !abort.signal.aborted) {
      queuedNudge = false;
      schedule(0);
    } else {
      schedule(delay);
    }
  };
  if (options?.stream) {
    stopSse = openSseStream(config, `/agent/meeting-translations/${meetingId}/stream`, {
      onStateChange: connected => {
        if (abort.signal.aborted) return;
        sseConnected = connected;
        options.onStreamState?.(connected);
        if (!polling) schedule(currentPollDelay());
      },
      onEvent: raw => {
        if (abort.signal.aborted || !raw || typeof raw !== 'object') return;
        const ev = raw as { type?: string; snapshot?: unknown };
        if (ev.type === 'transcript' || ev.type === 'status') {
          options.onTranscriptWake?.();
        } else if (ev.type === 'translation' && isValidSnapshot(ev.snapshot, meetingId)) {
          lastSseSnapshotAt = Date.now();
          update(ev.snapshot);
          handleSnapshot(ev.snapshot);
          if (!polling) schedule(currentPollDelay());
        } else if (ev.type === 'done') {
          terminalDone = true;
          if (!polling) schedule(TERMINAL_POLL_DELAY_MS);
          return false; // Terminal meeting — stop reconnecting SSE cleanly and keep slow 10s poll.
        }
      },
    });
    // Arm a fallback poll in case SSE connection takes too long or fails silently.
    schedule(LIVE_POLL_DELAY_MS);
  } else {
    void poll();
  }
  const stop = (() => {
    abort.abort();
    clearTimeout(timer);
    stopSse?.();
    if (sseConnected) {
      sseConnected = false;
      options?.onStreamState?.(false);
    }
  }) as TranslationHandle;
  stop.nudge = () => {
    if (abort.signal.aborted) return;
    // Skip redundant GET immediately after SSE already pushed a fresh translation snapshot.
    if (sseConnected && Date.now() - lastSseSnapshotAt < SSE_NUDGE_SUPPRESS_MS) return;
    if (polling) { queuedNudge = true; return; }
    if (advancing) {
      // Poll immediately even while an LLM batch is running so an independent Google draft can fire concurrently.
      schedule(0);
      return;
    }
    schedule(0);
  };
  return stop;
}
