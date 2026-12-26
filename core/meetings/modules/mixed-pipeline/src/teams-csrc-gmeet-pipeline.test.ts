import {
  spanFitsCsrcOwnership,
  TeamsCsrcGmeetPipeline,
  type TeamsCsrcTranscriptSegment,
} from './teams-csrc-gmeet-pipeline.js';

let failed = 0;
const check = (name: string, condition: boolean, detail = ''): void => {
  console.log(`  ${condition ? '✅' : '❌'} ${name}${condition ? '' : ` — ${detail}`}`);
  if (!condition) failed++;
};

let now = 0;
let calls = 0;
const prompts: Array<string | undefined> = [];
const triggers: string[] = [];
const segments: TeamsCsrcTranscriptSegment[] = [];
const durable = new Map<string, TeamsCsrcTranscriptSegment>();
const pipeline = new TeamsCsrcGmeetPipeline({
  lookbackMs: 0,
  flickerHoldMs: 0,
  onsetGapMs: 1000,
  buffer: { scheduleSubmissions: false, now: () => now, silenceRmsThreshold: 0 },
  onSegment: (segment) => {
    segments.push(segment);
    if (!segment.completed && !segment.text.trim()) durable.delete(segment.segmentId);
    else durable.set(segment.segmentId, segment);
  },
  transcribe: async (_audio, prompt, context) => {
    prompts.push(prompt);
    triggers.push(context?.trigger ?? 'missing');
    calls++;
    const text = calls === 1 ? 'hello world changing' : calls === 2 ? 'hello world stable tail' : 'next phrase';
    return {
      text,
      language: 'en',
      duration: 4,
      segments: calls <= 2
        ? [
            { text: 'hello world', start: 0, end: 1.5 } as any,
            { text: calls === 1 ? 'changing' : 'stable tail', start: 1.5, end: 4 } as any,
          ]
        : [{ text, start: 0, end: 2 } as any],
    };
  },
});

check('a transcript extending far past a tiny CSRC interval is rejected',
  !spanFitsCsrcOwnership([{ startMs: 18_211, endMs: 19_053 }], 18_301, 19_837));
check('the tiny flicker still fails with the Teams ownership tolerances',
  !spanFitsCsrcOwnership([{ startMs: 18_211, endMs: 19_053 }], 18_301, 19_837, 1200, 600));
check('a 951ms Teams activation lag is accepted without widening the routed-audio lookback',
  spanFitsCsrcOwnership([{ startMs: 110_951 }], 110_000, 120_788, 1200));
check('a 565ms Whisper end overhang is accepted for an otherwise owned turn',
  spanFitsCsrcOwnership([{ startMs: 110_951, endMs: 123_551 }], 110_000, 124_116, 1200, 600));
check('short false/true gaps are one continuous ownership interval',
  spanFitsCsrcOwnership([
    { startMs: 65_141, endMs: 67_089 },
    { startMs: 67_248, endMs: 82_650 },
  ], 66_675, 82_971));

pipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 0 });
for (let index = 0; index < 4; index++) {
  now = index * 500;
  pipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), now);
}
now = 2000;
await pipeline.requestTranscription(201);
for (let index = 4; index < 8; index++) {
  now = index * 500;
  pipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), now);
}
now = 4000;
await pipeline.requestTranscription(201);

const confirmed = segments.filter((segment) => segment.completed && segment.text);
check('shared GMeet window confirms the stable complete leading segment',
  confirmed.some((segment) => segment.csrc === 201 && segment.text === 'hello world'),
  JSON.stringify(segments));
check('first submission has no prompt', prompts[0] === undefined, JSON.stringify(prompts));
check('ordinary Teams requests enter Whisper only through the shared interval seam',
  triggers.slice(0, 2).every((trigger) => trigger === 'scheduled')
    && !triggers.includes('buffer'),
  JSON.stringify(triggers));

pipeline.recordTransportEvent({ csrc: 201, active: false, tMs: 4000 });
pipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 4500 });
now = 4500;
pipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), now);
check('sub-second false/true flicker keeps the same virtual turn', pipeline.health().turns === 1,
  JSON.stringify(pipeline.health()));

pipeline.recordTransportEvent({ csrc: 201, active: false, tMs: 5000 });
pipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 6501 });
now = 6501;
pipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), now);
check('a real gap opens a new virtual turn', pipeline.health().turns === 2,
  JSON.stringify(pipeline.health()));

await pipeline.dispose();
check('pipeline settles every Whisper request on dispose', pipeline.health().inFlight === 0,
  JSON.stringify(pipeline.health()));
check('confirmed rows replace GMeet drafts under the same transcript key',
  [...durable.values()].every((segment) => segment.completed), JSON.stringify([...durable.values()]));

// m26123 regression: a genuine tail after a repeated acknowledgement was classified as a
// repetition loop on every growing pass. LocalAgreement never got a usable candidate and the
// whole 20-second turn disappeared. The Teams adapter must keep the clean draft, and the
// terminal timeout/flush must promote it even without a second confirming pass.
let timeoutNow = 0;
let timeoutCalls = 0;
const timeoutSegments: TeamsCsrcTranscriptSegment[] = [];
const timeoutBase = 'good that sounds good that sounds good that sounds good that sounds good well sorry we have been chaotic recently because it has been too busy here with bits and pieces but we are back now';
const timeoutPipeline = new TeamsCsrcGmeetPipeline({
  lookbackMs: 0,
  flickerHoldMs: 0,
  onsetGapMs: 1000,
  buffer: { scheduleSubmissions: false, now: () => timeoutNow, silenceRmsThreshold: 0 },
  onSegment: (segment) => timeoutSegments.push(segment),
  transcribe: async () => {
    timeoutCalls++;
    const text = timeoutCalls === 1 ? timeoutBase : `${timeoutBase} and ready to continue`;
    return {
      text,
      language: 'en',
      duration: 4,
      segments: [{ text, start: 0, end: 4 } as any],
    };
  },
});
timeoutPipeline.recordTransportEvent({ csrc: 840, active: true, tMs: 0 });
for (let index = 0; index < 8; index++) {
  timeoutNow = index * 500;
  timeoutPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), timeoutNow);
}
await timeoutPipeline.requestTranscription(840);
timeoutNow = 4001;
timeoutPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), timeoutNow);
check('four-second timeout promotes the last clean draft without waiting for turn close',
  timeoutSegments.some((segment) => segment.completed && segment.text.includes('bits and pieces but we are back now')),
  JSON.stringify(timeoutSegments));
timeoutNow = 5500;
await timeoutPipeline.requestTranscription(840);
check('a timeout-promoted row continues growing as completed without reverting to draft',
  timeoutSegments.some((segment) => segment.completed && segment.text.endsWith('and ready to continue'))
    && !timeoutSegments.some((segment) => !segment.completed && segment.text.endsWith('and ready to continue')),
  JSON.stringify(timeoutSegments));
timeoutPipeline.recordTransportEvent({ csrc: 840, active: false, tMs: 4000 });
await timeoutPipeline.flush();
check('timeout/terminal flush promotes the last clean draft when LocalAgreement never confirms',
  timeoutSegments.some((segment) => segment.completed && segment.text.includes('bits and pieces but we are back now')),
  JSON.stringify(timeoutSegments));
check('the timeout promotion is observable exactly once', timeoutPipeline.health().timeoutPromotions === 1,
  JSON.stringify(timeoutPipeline.health()));
await timeoutPipeline.dispose();

let boundedNow = 0;
const boundedSegments: TeamsCsrcTranscriptSegment[] = [];
const boundedPipeline = new TeamsCsrcGmeetPipeline({
  lookbackMs: 0,
  flickerHoldMs: 0,
  buffer: { scheduleSubmissions: false, now: () => boundedNow, silenceRmsThreshold: 0 },
  onSegment: (segment) => boundedSegments.push(segment),
  transcribe: async () => ({
    text: 'terminal overhang',
    language: 'en',
    duration: 4,
    segments: [{ text: 'terminal overhang', start: 0, end: 4 } as any],
  }),
});
boundedPipeline.recordTransportEvent({ csrc: 414, active: true, tMs: 0 });
for (let index = 0; index < 4; index++) {
  boundedNow = index * 500;
  boundedPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), boundedNow);
}
boundedNow = 2000;
await boundedPipeline.requestTranscription(414);
boundedNow = 4000;
await boundedPipeline.requestTranscription(414);
check('published Whisper timestamps never extend past the source\'s last routed PCM sample',
  boundedSegments.some((segment) => segment.completed
    && segment.text === 'terminal overhang'
    && segment.endMs === 2000),
  JSON.stringify(boundedSegments));
await boundedPipeline.dispose();

let contestNow = 0;
const contestedDurable = new Map<string, TeamsCsrcTranscriptSegment>();
const contestedCallbacks: TeamsCsrcTranscriptSegment[] = [];
const contestedPipeline = new TeamsCsrcGmeetPipeline({
  lookbackMs: 0,
  flickerHoldMs: 0,
  onsetGapMs: 1000,
  buffer: { scheduleSubmissions: false, now: () => contestNow, silenceRmsThreshold: 0 },
  onSegment: (segment) => {
    contestedCallbacks.push({ ...segment });
    if (!segment.completed && !segment.text.trim()) contestedDurable.delete(segment.segmentId);
    else contestedDurable.set(segment.segmentId, segment);
  },
  transcribe: async (_audio, _prompt, context) => {
    const text = context?.csrc === 201
      ? 'ask amazing amazing like really good'
      : 'amazing amazing like really good answer';
    const parts = text.split(/\s+/);
    return {
      text,
      language: 'en',
      duration: 4,
      segments: [{
        text,
        start: 0,
        end: parts.length * 0.4,
        words: parts.map((word, index) => ({
          word,
          start: index * 0.4,
          end: (index + 0.8) * 0.4,
          probability: 0.99,
        })),
      }],
    };
  },
});
contestedPipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 0 });
contestedPipeline.recordTransportEvent({ csrc: 840, active: true, tMs: 0 });
for (let index = 0; index < 8; index++) {
  contestNow = index * 500;
  contestedPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), contestNow);
}
contestNow = 4000;
await contestedPipeline.requestTranscription(201);
await contestedPipeline.requestTranscription(840);
for (let index = 8; index < 12; index++) {
  contestNow = index * 500;
  contestedPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), contestNow);
}
contestNow = 6000;
await contestedPipeline.requestTranscription(201);
await contestedPipeline.requestTranscription(840);
const contestedRows = [...contestedDurable.values()].filter((segment) => segment.completed);
const contestedTextCallbacks = contestedCallbacks.filter((segment) => segment.text.trim());
check('every live publication callback keeps contest diagnostics out of transcript text',
  contestedTextCallbacks.length > 0
    && contestedTextCallbacks.every((segment) => !segment.text.includes('{CSRC ')
      && !segment.text.includes('⟦') && !segment.text.includes('↔'))
    && contestedTextCallbacks.every((segment) => segment.csrc === 201
      ? segment.text === 'ask amazing amazing like really good'
      : segment.csrc === 840 && segment.text === 'amazing amazing like really good answer'),
  JSON.stringify(contestedCallbacks));
check('actual Teams pipeline keeps confirmed public text verbatim when it detects a contest',
  contestedRows.some((segment) => segment.csrc === 201
    && segment.text === 'ask amazing amazing like really good')
    && contestedRows.some((segment) => segment.csrc === 840
      && segment.text === 'amazing amazing like really good answer')
    && contestedRows.every((segment) => !segment.text.includes('{CSRC ') && !segment.text.includes('⟦')),
  JSON.stringify(contestedRows));
check('the pipeline health still exposes the unresolved pair without mutating transcript text', contestedPipeline.health().contestedPairs === 1,
  JSON.stringify(contestedPipeline.health()));
await contestedPipeline.dispose();

// ── a long meeting's closed turns leave nothing behind in the shared GMeet window ──
// Every turn boundary mints a new `csrc-<n>:<turn>` key, and each key carries its own buffer and
// two-second submission timer. What the window holds must track the number of ACTIVE lanes, not
// the number of turns the meeting has had.
{
  const TURNS = 6;
  let leakNow = 0;
  let leakCalls = 0;
  const leakRows: TeamsCsrcTranscriptSegment[] = [];
  const leakPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: false, now: () => leakNow, silenceRmsThreshold: 0 },
    onSegment: (segment) => { if (segment.completed && segment.text.trim()) leakRows.push(segment); },
    transcribe: async () => {
      leakCalls++;
      const text = `turn ${leakCalls}`;
      return { text, language: 'en', duration: 2, segments: [{ text, start: 0, end: 2 } as any] };
    },
  });
  leakPipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 0 });

  for (let turn = 0; turn < TURNS; turn++) {
    // Five seconds between turn starts; two seconds of speech each — the 3s of silence between
    // them is well past onsetGapMs, so every turn opens a fresh key.
    const base = turn * 5000;
    for (let frame = 0; frame < 4; frame++) {
      leakNow = base + frame * 500;
      leakPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), leakNow);
    }
  }
  // Turn 1..N-1 were closed by the next turn's onset; only the last one is still open.
  await leakPipeline.flush();

  check('every closed turn still produced its transcript row', leakRows.length === TURNS,
    `${leakRows.length} rows from ${TURNS} turns: ${JSON.stringify(leakRows.map((row) => row.text))}`);
  check('the window holds one key for the single active lane, not one per turn',
    leakPipeline.health().openSources === 1, JSON.stringify(leakPipeline.health()));
  check('the meeting really did run the turns being accounted for',
    leakPipeline.health().turns === TURNS, JSON.stringify(leakPipeline.health()));

  await leakPipeline.dispose();
  check('dispose leaves the window empty', leakPipeline.health().openSources === 0,
    JSON.stringify(leakPipeline.health()));
}

// ── Teams Voice hypothesis, ASR diagnostic & requestEndpoint hooks ──
{
  let hNow = 10_000;
  const hypotheses: Array<{ channel: number; text: string; participant?: string | null; final: boolean }> = [];
  const diagnostics: Array<{ stage: string; queue_ms?: number }> = [];
  const rows: TeamsCsrcTranscriptSegment[] = [];
  const voicePipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    buffer: { scheduleSubmissions: false, now: () => hNow, silenceRmsThreshold: 0 },
    onSegment: (segment) => { if (segment.completed && segment.text.trim()) rows.push(segment); },
    onHypothesis: (value) => {
      hypotheses.push({ channel: value.channel, text: value.text, participant: value.participant, final: value.final });
      throw new Error('voice observer failure must never break transcript');
    },
    onAsrDiagnostic: (event) => {
      diagnostics.push({ stage: event.stage, queue_ms: event.queue_ms });
    },
    transcribe: async (_pcm, _prompt, _ctx, timing) => {
      check('Teams CSRC pipeline sends high priority timing on forced voice endpoint',
        timing?.priority === 'high' || typeof timing?.capture_ms === 'number', JSON.stringify(timing));
      return { text: 'TINA ơi tóm tắt giúp anh', language: 'vi', duration: 1, queue_ms: 14.5, segments: [{ text: 'TINA ơi tóm tắt giúp anh', start: 0, end: 1 } as any] };
    },
  });
  voicePipeline.recordTransportEvent({ csrc: 515, active: true, tMs: 10_000 });
  for (let i = 0; i < 4; i++) {
    hNow = 10_000 + i * 500;
    voicePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), hNow);
  }
  voicePipeline.requestEndpoint(0, 11_500);
  await voicePipeline.flush();
  await voicePipeline.dispose();
  check('Teams CSRC pipeline forwards hypotheses on channel 0 with csrc participant and isolates observer throws',
    hypotheses.length >= 1 && hypotheses[0].channel === 0 && hypotheses[0].participant === 'csrc:515'
      && hypotheses[0].text === 'TINA ơi tóm tắt giúp anh',
    JSON.stringify(hypotheses));
  check('Teams CSRC pipeline emits started + completed ASR diagnostics with queue_ms',
    diagnostics.some((d) => d.stage === 'started')
      && diagnostics.some((d) => d.stage === 'completed' && d.queue_ms === 14.5),
    JSON.stringify(diagnostics));
  check('throwing onHypothesis observer never blocks transcript publication',
    rows.length >= 1 && rows[0].text === 'TINA ơi tóm tắt giúp anh', JSON.stringify(rows));
}

// ── Drift-free startMs across growing submissions + in-flight VAD requestEndpoint tail submit ──
{
  let epNow = 20_000;
  let call = 0;
  let releaseFirst!: () => void;
  const firstInFlight = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const seen: Array<{ startMs: number; endMs: number; text: string; final: boolean }> = [];
  const epPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    buffer: { scheduleSubmissions: false, now: () => epNow, silenceRmsThreshold: 0 },
    onSegment: () => {},
    onHypothesis: (h) => seen.push({ startMs: h.startMs, endMs: h.endMs, text: h.text, final: h.final }),
    transcribe: async () => {
      call++;
      if (call === 1) {
        await firstInFlight;
        return { text: 'TINA ơi', language: 'vi', duration: 2, segments: [{ text: 'TINA ơi', start: 0, end: 2 } as any] };
      }
      return { text: 'TINA ơi hôm nay họp gì', language: 'vi', duration: 2.5, segments: [{ text: 'TINA ơi hôm nay họp gì', start: 0, end: 2.5 } as any] };
    },
  });
  epPipeline.recordTransportEvent({ csrc: 601, active: true, tMs: 20_000 });
  for (let i = 0; i < 4; i++) {
    epNow = 20_000 + i * 500;
    epPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), epNow);
  }
  const firstReq = epPipeline.requestTranscription(601, true);
  // While the first request is in flight, 500ms more audio arrives and VAD fires an endpoint.
  epNow = 22_000;
  epPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), epNow);
  epPipeline.requestEndpoint(0, 22_500);
  releaseFirst();
  await firstReq;
  await epPipeline.flush();
  await epPipeline.dispose();
  check('growing Teams voice hypotheses keep exact drift-free startMs and flush in-flight endpoint tail',
    seen.length >= 2
      && seen[0].startMs === 20_000
      && seen[1].startMs === seen[0].startMs
      && seen[1].endMs >= 22_498
      && seen[1].final === true
      && seen[1].text === 'TINA ơi hôm nay họp gì',
    JSON.stringify(seen));
}

// ── activeParticipant continuity for Teams voice follow-up (same-speaker vs silence/overlap) ──
{
  const apPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    buffer: { scheduleSubmissions: false, now: () => 30_000, silenceRmsThreshold: 0 },
    onSegment: () => {},
    transcribe: async () => ({ text: '', language: 'vi', duration: 0, segments: [] }),
  });
  check('activeParticipant is undefined before any CSRC activates', apPipeline.activeParticipant() === undefined);
  apPipeline.recordTransportEvent({ csrc: 701, active: true, tMs: 30_000 });
  check('activeParticipant exposes sole provisional CSRC before first audio frame',
    apPipeline.activeParticipant() === 'csrc:701', String(apPipeline.activeParticipant()));
  apPipeline.feedMixedAudio(new Float32Array(2048).fill(0.05), 30_000);
  check('activeParticipant exposes sole active CSRC after promotion',
    apPipeline.activeParticipant() === 'csrc:701', String(apPipeline.activeParticipant()));
  apPipeline.recordTransportEvent({ csrc: 702, active: true, tMs: 30_128 });
  apPipeline.feedMixedAudio(new Float32Array(2048).fill(0.05), 30_128);
  check('activeParticipant becomes undefined during 2-CSRC overlap',
    apPipeline.activeParticipant() === undefined, String(apPipeline.activeParticipant()));
  apPipeline.recordTransportEvent({ csrc: 701, active: false, tMs: 30_256 });
  check('activeParticipant returns remaining sole CSRC once overlap clears',
    apPipeline.activeParticipant() === 'csrc:702', String(apPipeline.activeParticipant()));
  apPipeline.recordTransportEvent({ csrc: 702, active: false, tMs: 30_384 });
  check('activeParticipant clears to undefined during silence',
    apPipeline.activeParticipant() === undefined, String(apPipeline.activeParticipant()));
  await apPipeline.dispose();
}

// ── Streaming STT callbacks (`onStreamAudio` / `onStreamClosed` / `timing.stream`) ─────────────
{
  const streamAudio: Array<{ turn: string; len: number; tsMs: number }> = [];
  const streamClosed: string[] = [];
  const streamTimings: Array<{ id: string; start_ms: number } | undefined> = [];
  const stPipeline = new TeamsCsrcGmeetPipeline({
    transcribe: async (_pcm, _prompt, _ctx, timing) => {
      streamTimings.push(timing?.stream);
      return { text: 'hello teams', language: 'en', duration: 0.5, segments: [{ text: 'hello teams', start: 0, end: 0.5 }] };
    },
    onSegment: () => { /* unused */ },
    onStreamAudio: (turn, pcm, tsMs) => streamAudio.push({ turn, len: pcm.length, tsMs }),
    onStreamClosed: (turn) => streamClosed.push(turn),
  });
  stPipeline.recordTransportEvent({ csrc: 801, active: true, tMs: 40_000 });
  stPipeline.feedMixedAudio(new Float32Array(2048).fill(0.05), 40_000);
  await stPipeline.requestTranscription(801, true);
  // Trigger turn close by jumping past onsetGapMs on the same CSRC.
  stPipeline.feedMixedAudio(new Float32Array(2048).fill(0.05), 42_000);
  await stPipeline.dispose();
  check('onStreamAudio receives virtual CSRC turn frames',
    streamAudio.length >= 2 && streamAudio[0].turn === 'csrc-801:1' && streamAudio[0].len === 2048,
    JSON.stringify(streamAudio));
  check('timing.stream carries the CSRC turn id and start_ms',
    streamTimings.length >= 1 && streamTimings[0]?.id === 'csrc-801:1' && typeof streamTimings[0]?.start_ms === 'number',
    JSON.stringify(streamTimings));
  check('onStreamClosed fires when a turn retires',
    streamClosed.includes('csrc-801:1'), JSON.stringify(streamClosed));
}

// ── Cancelled forced endpoint clears final: true and keeps submit-time speechStartMs / audioEndMs ──
{
  let cNow = 50_000;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let callCount = 0;
  const hyps: Array<{ startMs: number; endMs: number; speechStartMs?: number; final: boolean; text: string }> = [];
  const cancelPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: false, now: () => cNow, silenceRmsThreshold: 0 },
    onSegment: () => {},
    onHypothesis: (h) => hyps.push({
      startMs: h.startMs,
      endMs: h.endMs,
      speechStartMs: h.speechStartMs,
      final: h.final,
      text: h.text,
    }),
    transcribe: async () => {
      callCount++;
      if (callCount === 1) await pending;
      return { text: 'TINA ơi chờ chút', language: 'vi', duration: 2, segments: [{ text: 'TINA ơi chờ chút', start: 0, end: 2 } as any] };
    },
  });
  cancelPipeline.recordTransportEvent({ csrc: 901, active: true, tMs: 50_000 });
  for (let i = 0; i < 4; i++) {
    cNow = 50_000 + i * 500;
    cancelPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), cNow);
  }
  cancelPipeline.requestEndpoint(0, 51_500);
  // Cancel endpoint and start a new turn while the forced submission is still in flight.
  cancelPipeline.requestEndpoint(0, null);
  cNow = 55_000;
  cancelPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), cNow);
  release();
  await cancelPipeline.dispose();
  const cancelledHyp = hyps.find((h) => h.startMs === 50_000);
  check('cancelling a forced endpoint clears final: true and preserves submit-time speechStartMs and audioEndMs',
    cancelledHyp !== undefined
      && cancelledHyp.final === false
      && cancelledHyp.endMs === 52_000
      && cancelledHyp.speechStartMs === 50_000,
    JSON.stringify(hyps));
}

// ── Overlap requestEndpoint does not pick an arbitrary CSRC; silent-tail clears endpoints ──
{
  let oNow = 60_000;
  const oHyps: Array<{ participant?: string; final: boolean }> = [];
  const overlapPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    buffer: { scheduleSubmissions: false, now: () => oNow, silenceRmsThreshold: 0.05 },
    onSegment: () => {},
    onHypothesis: (h) => oHyps.push({ participant: h.participant, final: h.final }),
    transcribe: async () => ({ text: 'hello', language: 'en', duration: 1, segments: [{ text: 'hello', start: 0, end: 1 } as any] }),
  });
  overlapPipeline.recordTransportEvent({ csrc: 101, active: true, tMs: 60_000 });
  overlapPipeline.recordTransportEvent({ csrc: 102, active: true, tMs: 60_000 });
  for (let i = 0; i < 4; i++) {
    oNow = 60_000 + i * 500;
    overlapPipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), oNow);
  }
  overlapPipeline.requestEndpoint(0, 61_500);
  await new Promise((r) => setTimeout(r, 10));
  check('requestEndpoint does not force an arbitrary CSRC during 2-speaker overlap',
    oHyps.length === 0, JSON.stringify(oHyps));
  await overlapPipeline.dispose();

  // Silent-tail forced endpoint must clear pending endpoints when silence gate skips submission.
  let sNow = 65_000;
  let silentCalls = 0;
  const silentPipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    buffer: { scheduleSubmissions: false, now: () => sNow, silenceRmsThreshold: 0.05 },
    onSegment: () => {},
    onHypothesis: () => {},
    transcribe: async () => {
      silentCalls++;
      return { text: 'should not run', language: 'en', duration: 0.5, segments: [] };
    },
  });
  silentPipeline.recordTransportEvent({ csrc: 103, active: true, tMs: 65_000 });
  silentPipeline.feedMixedAudio(new Float32Array(8000).fill(0.0001), 65_000);
  silentPipeline.requestEndpoint(0, 65_500);
  await new Promise((r) => setTimeout(r, 15));
  check('silent-tail requestEndpoint skips whisper and clears pending endpoint map',
    silentCalls === 0 && (silentPipeline as any).endpoints.size === 0,
    `calls=${silentCalls} endpoints=${(silentPipeline as any).endpoints.size}`);
  await silentPipeline.dispose();
}

// ── Intra-turn CSRC pause preserves audioEndMs, sequential handoff resolves target, deferred-final keeps Turn 1 speechStartMs ──
{
  let pNow = 70_000;
  const pHyps: Array<{ participant?: string | null; startMs: number; endMs: number; speechStartMs?: number; final: boolean; text: string }> = [];
  const pausePipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: false, now: () => pNow, silenceRmsThreshold: 0 },
    onSegment: () => {},
    onHypothesis: (h) => pHyps.push({
      participant: h.participant,
      startMs: h.startMs,
      endMs: h.endMs,
      speechStartMs: h.speechStartMs,
      final: h.final,
      text: h.text,
    }),
    transcribe: async () => ({
      text: 'TINA ơi kiểm tra tiến độ',
      language: 'vi',
      duration: 1.5,
      segments: [{ text: 'TINA ơi kiểm tra tiến độ', start: 0, end: 1.5 } as any],
    }),
  });
  // Speaker A speaks then pauses 600ms (< onsetGapMs=1000) and finishes -> audioEndMs must reach 72_100.
  pausePipeline.recordTransportEvent({ csrc: 201, active: true, tMs: 70_000 });
  pausePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 70_000);
  pausePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 70_500);
  pNow = 71_600;
  pausePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 71_600); // 600ms intra-turn pause
  pausePipeline.recordTransportEvent({ csrc: 201, active: false, tMs: 72_100 });
  pausePipeline.requestEndpoint(0, 72_100);
  await pausePipeline.flush();
  check('intra-turn CSRC pause (< onsetGapMs) covers endpoint at sourceEndAtSubmitMs',
    pHyps.some((h) => h.participant === 'csrc:201' && h.endMs >= 72_100 && h.final === true),
    JSON.stringify(pHyps));

  // Sequential handoff: Speaker A stops at 80_500, Speaker B speaks 80_600..81_800 then stops -> requestEndpoint(81_800) picks B.
  pHyps.length = 0;
  pausePipeline.recordTransportEvent({ csrc: 301, active: true, tMs: 80_000 });
  pNow = 80_000;
  pausePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 80_000);
  pausePipeline.recordTransportEvent({ csrc: 301, active: false, tMs: 80_500 });
  pausePipeline.recordTransportEvent({ csrc: 302, active: true, tMs: 80_600 });
  pNow = 80_600;
  pausePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 80_600);
  pNow = 81_300;
  pausePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 81_300);
  pausePipeline.recordTransportEvent({ csrc: 302, active: false, tMs: 81_850 });
  pausePipeline.requestEndpoint(0, 81_800);
  await new Promise((r) => setTimeout(r, 20));
  check('sequential handoff within 2.5s resolves requestEndpoint to the latest non-overlapping speaker',
    pHyps.some((h) => h.participant === 'csrc:302' && h.final === true)
      && !pHyps.some((h) => h.participant === 'csrc:301'),
    JSON.stringify(pHyps));

  // Deferred-final of Turn 1 preserves Turn 1 onsetMs even after Turn 2 overwrites tracks.get(csrc).
  pHyps.length = 0;
  pausePipeline.recordTransportEvent({ csrc: 401, active: true, tMs: 90_000 });
  pNow = 90_000;
  pausePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 90_000);
  // Start Turn 2 (> onsetGapMs=1000 later) which closes Turn 1 asynchronously while overwriting tracks.get(401).
  pNow = 93_000;
  pausePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 93_000);
  await pausePipeline.dispose();
  const turn1Hyp = pHyps.find((h) => h.participant === 'csrc:401' && h.startMs === 90_000);
  check('Turn 1 deferred-final preserves Turn 1 speechStartMs after Turn 2 starts',
    turn1Hyp !== undefined && turn1Hyp.speechStartMs === 90_000,
    JSON.stringify(pHyps));
}

// ── CSRC deactivating slightly before VAD quietEndMs bridges endpoint without 20s waiting_asr_tail deadlock ──
{
  let bNow = 100_000;
  const bHyps: Array<{ participant?: string | null; startMs: number; endMs: number; final: boolean; text: string }> = [];
  const bridgePipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: false, now: () => bNow, silenceRmsThreshold: 0 },
    onSegment: () => {},
    onHypothesis: (h) => bHyps.push({
      participant: h.participant,
      startMs: h.startMs,
      endMs: h.endMs,
      final: h.final,
      text: h.text,
    }),
    transcribe: async () => ({
      text: 'TINA ơi kiểm tra báo cáo',
      language: 'vi',
      duration: 1.0,
      segments: [{ text: 'TINA ơi kiểm tra báo cáo', start: 0, end: 1.0 } as any],
    }),
  });
  bridgePipeline.recordTransportEvent({ csrc: 501, active: true, tMs: 100_000 });
  bridgePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 100_000);
  bridgePipeline.feedMixedAudio(new Float32Array(8000).fill(0.1), 100_500);
  // CSRC drops active=false at 101_000; trailing room noise causes mixed-channel VAD quietEndMs at 101_350.
  bridgePipeline.recordTransportEvent({ csrc: 501, active: false, tMs: 101_000 });
  bNow = 101_350;
  bridgePipeline.requestEndpoint(0, 101_350);
  await new Promise((r) => setTimeout(r, 25));
  check('requestEndpoint bridges CSRC deactivation lead (350ms <= 1000ms) and emits final hypothesis covering quietEndMs',
    bHyps.some((h) => h.participant === 'csrc:501' && h.final === true && h.endMs >= 101_350),
    JSON.stringify(bHyps));
  // P1-5: Repeated requestEndpoint past real audio end + MAX_CSRC_ENDPOINT_SLACK_MS (1000ms) must NOT chain-bridge.
  const countBeforeChain = bHyps.length;
  bNow = 102_250;
  bridgePipeline.requestEndpoint(0, 102_250);
  await new Promise((r) => setTimeout(r, 25));
  check('requestEndpoint does not chain-bridge past MAX_CSRC_ENDPOINT_SLACK_MS from real audio end',
    bHyps.slice(countBeforeChain).every((h) => h.endMs < 102_250 && !h.final),
    JSON.stringify(bHyps.slice(countBeforeChain)));
  await bridgePipeline.dispose();
}

// ── P1-6: Silent unsubmitted tail ([SILENT-SKIP]) still allows bridging stopped CSRC ──
{
  let sNow = 200_000;
  const sHyps: Array<{ participant?: string | null; startMs: number; endMs: number; final: boolean; text: string }> = [];
  const silentBridgePipeline = new TeamsCsrcGmeetPipeline({
    lookbackMs: 0,
    flickerHoldMs: 0,
    onsetGapMs: 1000,
    buffer: { scheduleSubmissions: false, now: () => sNow, silenceRmsThreshold: 0.05 },
    onSegment: () => {},
    onHypothesis: (h) => sHyps.push({
      participant: h.participant,
      startMs: h.startMs,
      endMs: h.endMs,
      final: h.final,
      text: h.text,
    }),
    transcribe: async () => ({
      text: 'TINA ơi kiểm tra tiến độ',
      language: 'vi',
      duration: 1.0,
      segments: [{ text: 'TINA ơi kiểm tra tiến độ', start: 0, end: 1.0 } as any],
    }),
  });
  silentBridgePipeline.recordTransportEvent({ csrc: 601, active: true, tMs: 200_000 });
  silentBridgePipeline.feedMixedAudio(new Float32Array(8000).fill(0.2), 200_000);
  silentBridgePipeline.feedMixedAudio(new Float32Array(8000).fill(0.2), 200_500);
  await silentBridgePipeline.requestTranscription(601, true);
  // Append 250ms of sub-threshold room silence before CSRC deactivates.
  silentBridgePipeline.feedMixedAudio(new Float32Array(4000).fill(0.001), 201_000);
  silentBridgePipeline.recordTransportEvent({ csrc: 601, active: false, tMs: 201_250 });
  sNow = 201_600;
  silentBridgePipeline.requestEndpoint(0, 201_600);
  await new Promise((r) => setTimeout(r, 25));
  check('silent unsubmitted tail still bridges stopped CSRC endpoint instead of stalling',
    sHyps.some((h) => h.participant === 'csrc:601' && h.final === true && h.endMs >= 201_600),
    JSON.stringify(sHyps));
  await silentBridgePipeline.dispose();
}

if (failed > 0) process.exit(1);
console.log('\n✅ Teams CSRC lanes drive the shared GMeet window without Pyannote.');
