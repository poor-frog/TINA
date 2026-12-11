import assert from 'node:assert/strict';
import { watchTranslation, translationSegments, parseTranscriptLanguage, prioritizeSegmentIds, type TranslationGroup, type TranslationSnapshot } from './translation';
const gateway = 'http://127.0.0.1:18056';
const connection = { botGatewayUrl: gateway, account: { id: '7', email: 'fixture@example.test',
  key: 'a'.repeat(43), gateway, terminal: 'http://127.0.0.1:23000' } };
(globalThis as any).chrome = { runtime: { sendMessage: async () => ({ ok: true, token: 'tina-test-only' }) } };


const source = [{ segment_id: 'a', text: 'Mục tiêu', absolute_start_time: '2026-11-03T08:00:00Z', absolute_end_time: '2026-11-03T08:00:01Z' },
  { segment_id: 'b', text: 'là tối ưu mô hình.', absolute_start_time: '2026-11-03T08:00:01Z', absolute_end_time: '2026-11-03T08:00:02Z' }];
const phrase: TranslationGroup = { group_id: 'phrase:a', members: source.map(row => ({ segment_id: row.segment_id, source_text: row.text })),
  source_text: 'Mục tiêu là tối ưu mô hình.', translated_text: 'The goal is to optimize the model.', ready: true,
  speaker_id: 'nam', speaker_name: 'Nam', start_ms: Date.parse(source[0].absolute_start_time), end_ms: Date.parse(source[1].absolute_end_time) };
const projected = translationSegments(source, [phrase]);
assert.equal(projected.length, 1);
assert.equal(projected[0].text, phrase.source_text);
assert.equal(projected[0].translation?.text, phrase.translated_text);
assert.deepEqual(projected[0].translation?.sourceIds, ['a', 'b']);
assert.equal(projected[0].absolute_end_time, '2026-11-03T08:00:02.000Z');
assert.equal(translationSegments([source[0], { ...source[1], text: 'Đã sửa.' }], [phrase]).some(s => s.translation), false);
assert.equal(translationSegments(source, [{ ...phrase, ready: false, translated_text: null }])[0].translation?.ready, false);
assert.equal(translationSegments(source.map(s => ({ ...s, revision: 1 })), [
  { ...phrase, members: phrase.members.map(m => ({ ...m, revision: 0 })) },
]).some(s => s.translation), false);
assert.equal(translationSegments(source, [{ ...phrase, status: 'retrying', translated_text: null }])[0].translation?.status, 'retrying');

const calls: { url: string; init: RequestInit }[] = [];
const original = globalThis.fetch;
let completed = false;
globalThis.fetch = async (input, init = {}) => {
  calls.push({ url: String(input), init });
  if (init.method === 'POST') completed = true;
  return Response.json({ version: 'meeting-translation.v2', meeting_id: 6, status: completed ? 'complete' : 'pending', total: 1,
    completed: Number(completed), retry_after: 0, groups: [{ ...phrase, translated_text: completed ? phrase.translated_text : null }] });
};
try {
  let done!: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });
  const stop = watchTranslation(connection, 6,
    state => { if (state.completed) done(); }, () => assert.fail('Unexpected translation error'));
  await finished;
  stop();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, 'http://127.0.0.1:18056/agent/meeting-translations/6');
  assert.equal(calls[1].init.credentials, 'omit');
  assert.equal(calls[1].init.redirect, 'error');
  assert.equal((calls[1].init.headers as Record<string, string>)['Authorization'], 'Bearer tina-test-only');
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { retry: false, segment_ids: [] });
  console.log('translation shared-cache client passed');
} finally { globalThis.fetch = original; }

// Observe one complete polling tick without waiting for the three-second interval.
const partial: TranslationSnapshot = { version: 'meeting-translation.v2', meeting_id: 6,
  status: 'pending', total: 2, completed: 0, retry_after: 0, can_advance: true, groups: [
    { ...phrase, status: 'retrying', translated_text: null, retry_after: 15 },
    { ...phrase, group_id: 'phrase:new', status: 'pending', translated_text: null },
  ] };
for (const [state, retry, posts] of [
  [partial, false, 1],
  [{ ...partial, status: 'paused', retry_after: 300, can_advance: false,
     groups: [{ ...partial.groups[0], status: 'failed' }] }, false, 0],
  [{ ...partial, status: 'paused', retry_after: 300, can_advance: false,
     groups: [{ ...partial.groups[0], status: 'failed' }] }, true, 1],
  [{ ...partial, status: 'paused', retry_after: 60, can_advance: false, service_error: 'rate_limit' }, false, 0],
] as [TranslationSnapshot, boolean, number][]) {
  const requests: RequestInit[] = [];
  globalThis.fetch = async (_input, init = {}) => {
    requests.push(init);
    return Response.json(state);
  };
  const stop = watchTranslation(connection, 6,
    () => {}, () => assert.fail('Unexpected translation error'), retry);
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    const sent = requests.filter(r => r.method === 'POST');
    assert.equal(sent.length, posts);
    if (posts) assert.equal(JSON.parse(String(sent[0].body)).retry, retry);
  } finally { stop(); globalThis.fetch = original; }
}

// Verify continuous drain loop and reactive nudge on new finalized STT segments.
{
  let count = 0;
  globalThis.fetch = async (_input, init = {}) => {
    if (init.method === 'POST') count++;
    return Response.json({
      version: 'meeting-translation.v2', meeting_id: 6,
      status: count >= 2 ? 'complete' : 'pending',
      total: 2, completed: count, retry_after: 0, can_advance: count < 2,
      groups: [
        { ...phrase, status: count >= 1 ? 'complete' : 'pending', translated_text: count >= 1 ? phrase.translated_text : null },
        { ...phrase, group_id: 'phrase:b', status: count >= 2 ? 'complete' : 'pending', translated_text: count >= 2 ? 'Second.' : null },
      ],
    });
  };
  try {
    let done!: () => void;
    const finished = new Promise<void>(resolve => { done = resolve; });
    const stop = watchTranslation(connection, 6,
      state => { if (state.completed === 2) done(); }, () => assert.fail('Unexpected drain error'));
    stop.nudge();
    await finished;
    stop();
    assert.equal(count, 2);
  } finally { globalThis.fetch = original; }
}

// Verify language preference validation and live-tail priority slicing (>128 turns).
assert.equal(parseTranscriptLanguage('en'), 'en');
assert.equal(parseTranscriptLanguage('vi'), 'vi');
assert.equal(parseTranscriptLanguage('invalid'), 'bilingual');
const longMeeting = Array.from({ length: 150 }, (_, i) => ({ segment_id: `seg-${i}`, completed: true }));
longMeeting.push({ segment_id: 'draft-tail', completed: false });
const prioritized = prioritizeSegmentIds(longMeeting);
assert.equal(prioritized.length, 128);
assert.equal(prioritized[0], 'seg-22');
assert.equal(prioritized[127], 'seg-149');

// Verify live partial ASR (`live:*`) draft pairing: exact match, smooth growing prefix, and strict rejection after finalize.
{
  const livePartialGroup: TranslationGroup = {
    group_id: 'live:p1',
    members: [{ segment_id: 'p1', source_text: 'Hôm nay chúng ta', revision: 0 }],
    source_text: 'Hôm nay chúng ta',
    translated_text: 'Today we',
    ready: false,
    status: 'waiting',
    speaker_id: 'nam',
    speaker_name: 'Nam',
    start_ms: Date.parse('2026-11-03T08:00:05Z'),
    end_ms: Date.parse('2026-11-03T08:00:06Z'),
  };
  const exactPartial = [{ segment_id: 'p1', text: 'Hôm nay chúng ta', completed: false, speaker_id: 'nam', absolute_start_time: '2026-11-03T08:00:05Z' }];
  const exactProjected = translationSegments(exactPartial, [livePartialGroup]);
  assert.equal(exactProjected[0].segment_id, 'p1');
  assert.equal(exactProjected[0].translation?.text, 'Today we');
  assert.equal(exactProjected[0].translation?.ready, false);

  const growingPartial = [{ segment_id: 'p1', text: 'Hôm nay chúng ta sẽ triển khai', completed: false, speaker_id: 'nam', absolute_start_time: '2026-11-03T08:00:05Z' }];
  const growingProjected = translationSegments(growingPartial, [livePartialGroup]);
  assert.equal(growingProjected[0].text, 'Hôm nay chúng ta sẽ triển khai');
  assert.equal(growingProjected[0].translation?.text, 'Today we');

  // Unflushed Redis finalized segment (`completed: true`) matches `live:*` on exact text,
  // rejects mismatching text, and yields immediately once a durable canonical `phrase:*` arrives.
  const finalizedMismatch = [{ segment_id: 'p1', text: 'Hôm nay chúng ta sẽ triển khai.', completed: true, speaker_id: 'nam', absolute_start_time: '2026-11-03T08:00:05Z' }];
  assert.equal(translationSegments(finalizedMismatch, [livePartialGroup])[0].translation, undefined);

  const finalizedExact = [{ segment_id: 'p1', text: 'Hôm nay chúng ta', completed: true, speaker_id: 'nam', absolute_start_time: '2026-11-03T08:00:05Z' }];
  const unflushedProjected = translationSegments(finalizedExact, [livePartialGroup]);
  assert.equal(unflushedProjected[0].translation?.text, 'Today we');
  assert.equal(unflushedProjected[0].translation?.ready, false);

  const durableGroup: TranslationGroup = {
    ...livePartialGroup,
    group_id: 'phrase:p1',
    translated_text: 'Today we (final)',
    ready: true,
    status: 'complete',
  };
  const superseded = translationSegments(finalizedExact, [livePartialGroup, durableGroup]);
  assert.equal(superseded[0].segment_id, 'phrase:p1');
  assert.equal(superseded[0].translation?.text, 'Today we (final)');
  assert.equal(superseded[0].translation?.ready, true);
}

// Verify SSE push mode: Bearer auth header (no query token), transcript wake-up, immediate POST without GET poll, clean stop on done.
{
  const enc = new TextEncoder();
  const seenUrls: string[] = [];
  const streamStates: boolean[] = [];
  let wakes = 0;
  let postCount = 0;
  let streamAuth = '';
  let finished!: () => void;
  const donePromise = new Promise<void>(resolve => { finished = resolve; });
  const initialSnap: TranslationSnapshot = {
    version: 'meeting-translation.v2', meeting_id: 6, status: 'pending',
    total: 1, completed: 0, retry_after: 0, can_advance: true,
    groups: [{ ...phrase, status: 'pending', translated_text: null }],
  };
  const finalSnap: TranslationSnapshot = {
    version: 'meeting-translation.v2', meeting_id: 6, status: 'complete',
    total: 1, completed: 1, retry_after: 0, can_advance: false,
    groups: [{ ...phrase, status: 'complete', translated_text: phrase.translated_text }],
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input);
    seenUrls.push(`${init.method || 'GET'} ${url}`);
    if (url.endsWith('/stream')) {
      streamAuth = (init.headers as Record<string, string>)['Authorization'] || '';
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode(': keepalive\r'));
          controller.enqueue(enc.encode('\n\r'));
          controller.enqueue(enc.encode(`\ndata: ${JSON.stringify({ type: 'transcript' })}\r\n\r\n`));
          controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'translation', snapshot: initialSnap })}\n\n`));
          setTimeout(() => {
            controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: 'done', reason: 'terminal' })}\n\n`));
            controller.close();
          }, 25);
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    if (init.method === 'POST') {
      postCount++;
      return Response.json(finalSnap);
    }
    return Response.json(finalSnap);
  };
  const scheduledDelays: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
    if (typeof ms === 'number' && ms >= 300) scheduledDelays.push(ms);
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout;
  try {
    let handle!: ReturnType<typeof watchTranslation>;
    handle = watchTranslation(
      connection, 6,
      state => {
        // Redundant nudge immediately after SSE translation push must NOT trigger a GET poll.
        if (state.completed === 0) handle.nudge();
        if (state.completed === 1) finished();
      },
      () => assert.fail('Unexpected SSE error'),
      false, () => [],
      {
        stream: true,
        onTranscriptWake: () => { wakes++; },
        onStreamState: connected => { streamStates.push(connected); },
      },
    );
    await donePromise;
    await new Promise(resolve => origSetTimeout(resolve, 40));
    handle();
    assert.equal(streamAuth, 'Bearer tina-test-only');
    assert.ok(seenUrls.every(u => !u.includes('tina-test-only')), 'Bearer token must never enter URL');
    assert.equal(wakes, 1);
    assert.equal(postCount, 1);
    assert.ok(streamStates.includes(true));
    assert.equal(seenUrls.filter(u => u === 'GET http://127.0.0.1:18056/agent/meeting-translations/6').length, 0, 'SSE + immediate nudge should advance directly without GET poll');
    assert.equal(scheduledDelays.at(-1), 10000, 'terminal done event must keep slow 10s poll instead of reverting to 350ms');
  } finally { globalThis.setTimeout = origSetTimeout; globalThis.fetch = original; }
}
console.log('translation isolated retries and revision checks passed');
