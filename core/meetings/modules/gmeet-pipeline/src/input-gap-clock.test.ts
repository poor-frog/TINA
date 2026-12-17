/**
 * Regression — a callback-stamped feeder's input gap is measured on ONE clock.
 *
 * Zoom per-track capture stamps every frame at capture-callback time (#1774). On a starved page,
 * callbacks arrive late or not at all, so consecutive frames of one continuous turn are spaced by
 * more than the 256 ms of audio each carries, while every gap stays under the lane's 1 s turn-onset
 * gap. Those stamps run ahead of `windowStartMs + buffered samples` by construction.
 *
 * `feedAudio` compared each new stamp with `windowStartMs + buffered samples`. On a starved page
 * that difference grows with every frame, crosses 2 s within a few seconds of speech, and the guard
 * detaches the live buffer mid-turn, over and over. The detached audio is submitted under the
 * speaker id, its response lands on the reset live buffer and is discarded as stale, so that speech
 * never reaches the transcript.
 *
 * With `callbackStampedFrames` the guard compares the stamp with the end of the previous frame.
 * Feeders that do not set it keep the sample-count comparison unchanged.
 *
 * Model-free and timer-free: frames are fed with explicit stamps, nothing waits for the submit
 * interval, and the turn is closed with an explicit flush. We count the audio the manager hands to
 * transcription.
 *
 *   tsx src/input-gap-clock.test.ts
 */
import { SpeakerStreamManager } from './speaker-streams.js';
import { createGmeetPipeline } from './gmeet-pipeline.js';
import { setLogger } from './log.js';

let checks = 0;
function ok(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`assertion failed: ${msg}`);
  console.log(`  ✅ ${msg}`);
  checks++;
}

const logs: string[] = [];
setLogger((m) => { logs.push(String(m)); });

const SR = 16000, FRAME = 4096, FRAME_MS = (FRAME / SR) * 1000;   // the per-track ScriptProcessor frame
const speech = (): Float32Array => { const f = new Float32Array(FRAME); for (let i = 0; i < FRAME; i++) f[i] = 0.1 * Math.sin(i / 7); return f; };
const ZOOM = { callbackStampedFrames: true } as const;

function harness(config?: { callbackStampedFrames?: boolean }) {
  const mgr = new SpeakerStreamManager(config);
  const submitted: number[] = [];                       // samples per transcription request
  mgr.onSegmentReady = (_id, _name, audio) => { submitted.push(audio.length); };
  return { mgr, submitted };
}

// ── Scenario 1: a starved page — every other capture callback is lost ─────────────────────────
// 40 frames of one continuous turn. Each frame is stamped at its callback's wall time; callbacks
// arrive every 512 ms, so consecutive frames are 512 ms apart (well under the 1 s onset gap) but
// carry 256 ms of audio each. All 40 frames must reach transcription when the turn closes.
{
  const { mgr, submitted } = harness(ZOOM);
  const SID = 'ch-4:1';
  mgr.addSpeaker(SID, 'Speaker');
  const t0 = 1_800_000_000_000;
  const N = 40;
  for (let k = 0; k < N; k++) mgr.feedAudio(SID, speech(), t0 + k * 2 * FRAME_MS);
  const beforeFlush = submitted.length;
  await mgr.flushSpeaker(SID, true);
  mgr.removeAll();

  ok(beforeFlush === 0, `starved page: no input-gap detach inside one continuous turn (got ${beforeFlush} mid-turn submissions)`);
  const total = submitted.reduce((a, b) => a + b, 0);
  ok(submitted.length === 1 && total === N * FRAME,
    `starved page: the turn close hands ALL ${N} frames to transcription in one window (got ${submitted.length} request(s), ${total / FRAME} frames)`);
}

// ── Scenario 2: randomly lost callbacks (15%) plus sub-second jitter ──────────────────────────
// Same property under a noisier starved cadence: gaps of 256–768 ms, never a 1 s onset gap.
{
  const { mgr, submitted } = harness(ZOOM);
  const SID = 'ch-5:1';
  mgr.addSpeaker(SID, 'Speaker');
  let seed = 7; const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let t = 1_800_000_000_000; const N = 60;
  for (let k = 0; k < N; k++) {
    mgr.feedAudio(SID, speech(), t);
    t += FRAME_MS * (rnd() < 0.15 ? 2 : 1) + Math.floor(rnd() * 250);
  }
  const beforeFlush = submitted.length;
  await mgr.flushSpeaker(SID, true);
  mgr.removeAll();
  ok(beforeFlush === 0, `lost callbacks + jitter: no mid-turn detach (got ${beforeFlush})`);
  ok(submitted.reduce((a, b) => a + b, 0) === N * FRAME, 'lost callbacks + jitter: every fed frame reaches transcription');
}

// ── Scenario 3: the guard still does its job — a real > 2 s discontinuity closes the stretch ──
// The next frame is stamped 3 s after the previous frame ended. The buffered stretch must be closed
// (submitted on its own) before the new audio is appended, and the detach must be logged.
{
  const { mgr, submitted } = harness(ZOOM);
  const SID = 'ch-6:1';
  mgr.addSpeaker(SID, 'Speaker');
  const t0 = 1_800_000_000_000;
  for (let k = 0; k < 10; k++) mgr.feedAudio(SID, speech(), t0 + k * FRAME_MS);
  logs.length = 0;
  mgr.feedAudio(SID, speech(), t0 + 10 * FRAME_MS + 3000);
  ok(submitted.length === 1 && submitted[0] === 10 * FRAME,
    `a 3 s input gap closes the previous stretch on its own (got ${submitted.length} request(s), first ${(submitted[0] ?? 0) / FRAME} frames)`);
  ok(logs.some((l) => l.includes('Input gap') && l.includes('3.0s')), 'the detach is logged with its gap');
  mgr.removeAll();
}

// ── Scenario 4: feeders that do not opt in keep today's comparison ────────────────────────────
// Google Meet and every other per-channel feeder construct the manager without the flag; the guard
// still compares against `windowStartMs + buffered samples` for them, exactly as before.
{
  const { mgr, submitted } = harness();
  const SID = 'ch-7:1';
  mgr.addSpeaker(SID, 'Speaker');
  const t0 = 1_800_000_000_000;
  for (let k = 0; k < 40; k++) mgr.feedAudio(SID, speech(), t0 + k * 2 * FRAME_MS);
  ok(submitted.length > 0, `without the flag the sample-count comparison is unchanged (${submitted.length} detach(es) on the same stamps)`);
  mgr.removeAll();
}

// ── Scenario 5 (P0.3): detached idle stretch delivers its response after reset ──────────────
// A >2 s gap detaches the old stretch and resets the live buffer immediately. The detached submit
// must expose the snapshot's startMs/isFinal/seq synchronously, NOT poison the live buffer's
// in-flight request, and emit the detached text under the old timestamp when its response arrives.
{
  const mgr = new SpeakerStreamManager(ZOOM);
  const SID = 'ch-8:1';
  const reqs: Array<{ seq: number | undefined; startMs: number; isFinal: boolean; detached: boolean; len: number }> = [];
  const confirmed: Array<{ text: string; startMs: number; endMs: number; lang?: string; id: string }> = [];
  mgr.onSegmentReady = (id, _name, audio) => {
    const seq = mgr.getActiveRequestSeq(id);
    reqs.push({
      seq,
      startMs: mgr.getBufferStartMs(id),
      isFinal: mgr.isFinalSubmission(id),
      detached: seq !== undefined && mgr.isDetachedRequest(id, seq),
      len: audio.length,
    });
  };
  mgr.onSegmentConfirmed = (_id, _name, text, startMs, endMs, id, lang) => {
    confirmed.push({ text, startMs, endMs, lang, id });
  };
  mgr.addSpeaker(SID, 'Speaker');
  const t0 = 1_800_000_000_000;
  for (let k = 0; k < 4; k++) mgr.feedAudio(SID, speech(), t0 + k * FRAME_MS);
  const t1 = t0 + 4 * FRAME_MS + 3000;
  mgr.feedAudio(SID, speech(), t1);
  ok(reqs.length === 1 && reqs[0].detached && reqs[0].isFinal && reqs[0].startMs === t0 && reqs[0].seq !== undefined,
    `detached idle submit exposes snapshot seq/startMs/isFinal (${JSON.stringify(reqs[0])})`);

  // Start a concurrent live submission on the new stretch before the detached one returns.
  mgr.feedAudio(SID, speech(), t1 + FRAME_MS);
  await mgr.flushSpeaker(SID, true);
  ok(reqs.length === 2 && !reqs[1].detached && reqs[1].startMs === t1 && reqs[1].seq !== reqs[0].seq,
    `live stretch submits independently while detached request is in flight (${JSON.stringify(reqs[1])})`);
  ok(mgr.isCurrentRequest(SID, reqs[0].seq!), 'detached request stays current until resolved');

  const okDetached = mgr.handleTranscriptionResult(SID, 'first stretch before gap', undefined, undefined, 'vi', reqs[0].seq);
  const okLive = mgr.handleTranscriptionResult(SID, 'second stretch after gap', undefined, undefined, 'vi', reqs[1].seq);
  ok(okDetached && okLive, `both detached and live responses accepted (${okDetached}, ${okLive})`);
  ok(confirmed.length === 2
      && confirmed[0].text === 'first stretch before gap' && confirmed[0].startMs === t0
      && confirmed[1].text === 'second stretch after gap' && confirmed[1].startMs === t1
      && confirmed[0].id !== confirmed[1].id,
    `both stretches emitted with truthful timestamps and distinct ids (${JSON.stringify(confirmed)})`);
  ok(!mgr.isCurrentRequest(SID, reqs[0].seq!), 'detached request is untracked after resolution');
  mgr.removeAll();
}

// ── Scenario 6 (P0.3): detached IN-FLIGHT stretch (full-cover AND partial-cover) ──────────────
{
  // 6a: full-cover in-flight request resolves after gap → emitted instead of dropped.
  const mgr = new SpeakerStreamManager(ZOOM);
  const SID = 'ch-9:1';
  const reqSeqs: number[] = [];
  const confirmed: Array<{ text: string; startMs: number }> = [];
  mgr.onSegmentReady = (id) => { reqSeqs.push(mgr.getActiveRequestSeq(id)!); };
  mgr.onSegmentConfirmed = (_id, _name, text, startMs) => confirmed.push({ text, startMs });
  mgr.addSpeaker(SID, 'Speaker');
  const t0 = 1_800_000_010_000;
  for (let k = 0; k < 2; k++) mgr.feedAudio(SID, speech(), t0 + k * FRAME_MS);
  mgr.requestEarlySubmit(SID);
  mgr.feedAudio(SID, speech(), t0 + 2 * FRAME_MS + 3500);
  ok(mgr.isDetachedRequest(SID, reqSeqs[0]), 'in-flight request moved to detached tracking on gap');
  ok(mgr.handleTranscriptionResult(SID, 'covered in flight', undefined, undefined, 'vi', reqSeqs[0]),
    'full-cover detached in-flight response accepted');
  ok(confirmed.length === 1 && confirmed[0].text === 'covered in flight' && confirmed[0].startMs === t0 && reqSeqs.length === 1,
    `full-cover detached in-flight response emitted without extra resubmit (${JSON.stringify(confirmed)})`);
  mgr.removeAll();

  // 6b: partial-cover in-flight request (extra frame fed before gap) → resubmits full detached tail once.
  const mgr2 = new SpeakerStreamManager(ZOOM);
  const SID2 = 'ch-10:1';
  const reqs2: Array<{ seq: number; len: number }> = [];
  const confirmed2: string[] = [];
  mgr2.onSegmentReady = (id, _n, audio) => reqs2.push({ seq: mgr2.getActiveRequestSeq(id)!, len: audio.length });
  mgr2.onSegmentConfirmed = (_id, _n, text) => confirmed2.push(text);
  mgr2.addSpeaker(SID2, 'Speaker');
  mgr2.feedAudio(SID2, speech(), t0);
  mgr2.requestEarlySubmit(SID2);
  mgr2.feedAudio(SID2, speech(), t0 + FRAME_MS);
  mgr2.feedAudio(SID2, speech(), t0 + 2 * FRAME_MS + 3500);
  mgr2.handleTranscriptionResult(SID2, 'partial draft', undefined, undefined, 'vi', reqs2[0].seq);
  ok(reqs2.length === 2 && reqs2[1].len === 2 * FRAME,
    `partial detached in-flight triggers one final resubmit covering all 2 frames (${JSON.stringify(reqs2)})`);
  mgr2.handleTranscriptionResult(SID2, 'full detached stretch', undefined, undefined, 'vi', reqs2[1].seq);
  ok(confirmed2.length === 1 && confirmed2[0] === 'full detached stretch',
    `partial detached resubmit emits full text (${JSON.stringify(confirmed2)})`);
  mgr2.removeAll();
}

// ── Scenario 7 (P0.3): legacy caller omitting expectedRequestSeq & removeSpeaker cleanup ──────
{
  const mgr = new SpeakerStreamManager(ZOOM);
  const SID = 'ch-11:1';
  const confirmed: string[] = [];
  mgr.onSegmentReady = () => {};
  mgr.onSegmentConfirmed = (_id, _n, text) => confirmed.push(text);
  mgr.addSpeaker(SID, 'Speaker');
  const t0 = 1_800_000_020_000;
  mgr.feedAudio(SID, speech(), t0);
  mgr.feedAudio(SID, speech(), t0 + FRAME_MS + 3000);
  ok(mgr.handleTranscriptionResult(SID, 'legacy fifo emit'), 'legacy call without expectedRequestSeq routes to detached FIFO');
  ok(confirmed.length === 1 && confirmed[0] === 'legacy fifo emit', 'legacy FIFO emit published detached text');
  mgr.removeSpeaker(SID);
}

// ── Scenario 8 (P0.3): end-to-end through createGmeetPipeline ────────────────────────────────
// When a >2 s gap detaches audio inside an open turn, createGmeetPipeline must preserve the
// detached request through settle(), omit live `timing.stream` for detached submits, and publish
// both pre-gap and post-gap stretches cleanly.
{
  const published: Array<{ text: string; start: number; end: number; completed: boolean }> = [];
  const seenStreams: Array<unknown> = [];
  const resolvers: Array<(text: string) => void> = [];
  const pipeline = createGmeetPipeline({
    onsetGapMs: 5000,
    onStreamAudio: () => {},
    config: { submitInterval: 60, minAudioDuration: 2 },
    transcribe: (_pcm, _prompt, timing) => {
      seenStreams.push(timing?.stream);
      return new Promise((resolve) => {
        resolvers.push((text) => resolve({ text, language: 'vi', duration: 1, segments: [{ text, start: 0, end: 1 }] }));
      });
    },
    sink: {
      segment(s) { published.push({ text: s.text, start: s.start, end: s.end, completed: s.completed }); },
      draft() {},
      async finalize() {},
    },
  });
  const t0 = 1_800_000_050_000;
  pipeline.feedAudio(0, 'Alice', speech(), t0, 'p1', 0);
  pipeline.feedAudio(0, 'Alice', speech(), t0 + FRAME_MS, 'p1', FRAME);
  // 3 s clock jump inside the same turn triggers input-gap detach → submits detached stretch.
  pipeline.feedAudio(0, 'Alice', speech(), t0 + 2 * FRAME_MS + 3000, 'p1', 2 * FRAME);
  ok(resolvers.length === 1 && seenStreams[0] === undefined,
    `createGmeetPipeline detached submit fires without live timing.stream (reqs=${resolvers.length}, stream=${JSON.stringify(seenStreams[0])})`);
  const flushing = pipeline.flush();
  ok(resolvers.length === 2 && seenStreams[1] !== undefined,
    `createGmeetPipeline flush submits post-gap live stretch independently (reqs=${resolvers.length})`);
  resolvers[0]('before gap text');
  resolvers[1]('after gap text');
  await flushing;
  await pipeline.dispose();
  ok(published.length === 2
      && published.some((s) => s.text === 'before gap text' && Math.abs(s.start - t0 / 1000) < 0.01)
      && published.some((s) => s.text === 'after gap text' && s.start > (t0 + 3000) / 1000),
    `createGmeetPipeline publishes both detached and post-gap stretches (${JSON.stringify(published)})`);
}

console.log(`\n✅ input-gap-clock: ${checks} checks passed`);
