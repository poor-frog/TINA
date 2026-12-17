import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createGmeetPipeline, type AsrDiagnostic, type VoiceHypothesis } from './gmeet-pipeline.js';
import { SpeakerStreamManager } from './speaker-streams.js';
import { setLogger } from './log.js';
setLogger(() => {});
const epoch = 1800000000000;
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
function fixture(hold = false, options?: { preemptOnEndpoint?: boolean; honorAbort?: boolean }) {
  const requests: number[] = [], hypotheses: VoiceHypothesis[] = [], texts: string[] = [];
  const priorities: Array<string | undefined> = [], faults: unknown[] = [];
  const pending: Array<() => void> = [];
  let active = 0, maxActive = 0, sample = 0, abortedCount = 0;
  const honorAbort = options?.honorAbort ?? true;
  const pipe = createGmeetPipeline({ config: { submitInterval: 2 },
    preemptOnEndpoint: options?.preemptOnEndpoint,
    transcribe: async (pcm, _prompt, timing) => {
      requests.push(pcm.length); priorities.push(timing?.priority); maxActive = Math.max(maxActive, ++active);
      if (hold) {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const onAbort = () => {
            if (settled) return;
            settled = true;
            abortedCount++;
            active--;
            reject(Object.assign(new Error('ASR cancelled'), { name: 'AbortError' }));
          };
          if (honorAbort) timing?.signal?.addEventListener('abort', onAbort, { once: true });
          pending.push(() => {
            if (settled) return;
            settled = true;
            if (honorAbort) timing?.signal?.removeEventListener('abort', onAbort);
            active--;
            resolve();
          });
        });
      } else {
        active--;
      }
      return { text: 'TINA ơi hỏi demo', segments: [{ text: 'TINA ơi hỏi demo', start: 0, end: pcm.length / 16000 }] };
    }, onHypothesis: h => hypotheses.push(h),
    onError: e => faults.push(e),
    sink: { segment: s => texts.push(s.text), finalize() {} } });
  return { pipe, requests, priorities, hypotheses, texts, faults, pending,
    maxActive: () => maxActive, abortedCount: () => abortedCount,
    feed(ms: number, channel = 0) { pipe.feedAudio(channel, 'Speaker', new Float32Array(ms * 16).fill(.1), epoch + sample / 16, null, sample); sample += ms * 16; } };
}

test('VAD submits a short call before cadence/minimum; duplicate endpoints reuse the same request', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture();
  try {
    f.feed(600); mock.timers.tick(1400);
    assert.equal(f.requests.length, 0);
    f.pipe.requestEndpoint(0, epoch + 600); f.pipe.requestEndpoint(0, epoch + 600);
    await tick();
    assert.deepEqual(f.requests, [9600]); assert.equal(f.hypotheses[0].final, true);
    assert.equal(f.hypotheses[0].startMs, epoch); assert.equal(f.hypotheses[0].endMs, epoch + 600);
    assert.equal(f.hypotheses[0].asrCompletedAtMs, epoch + 1400);
    await f.pipe.dispose(); assert.deepEqual(f.texts, ['TINA ơi hỏi demo']); assert.equal(f.requests.length, 1);
  } finally { await f.pipe.dispose(); mock.timers.reset(); }
});

test('voice endpoints follow the capture clock when it drifts from indexed audio time', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const hypotheses: VoiceHypothesis[] = [];
  const archived: Array<{captureMs: number; sourceCaptureMs: number}> = [];
  const submitted: Float32Array[] = [];
  const pipe = createGmeetPipeline({
    config: { submitInterval: 100 },
    onAudioFrame: frame => archived.push(frame),
    onHypothesis: value => hypotheses.push(value),
    transcribe: async pcm => {
      submitted.push(pcm);
      return { text: 'TINA ơi hỏi demo', segments: [{ text: 'TINA ơi hỏi demo', start: 0, end: pcm.length / 16000 }] };
    },
    sink: { segment() {}, finalize() {} },
  });
  const samples = new Float32Array(1024).fill(.1);
  try {
    for (let frame = 0; frame < 20; frame++) {
      pipe.feedAudio(0, 'Speaker', samples, epoch + frame * 64 + frame * .5, null, frame * samples.length);
    }
    mock.timers.tick(2000);
    const speechEnd = epoch + 20 * 64 + 19 * .5;
    pipe.requestEndpoint(0, speechEnd);
    await tick();
    assert.equal(hypotheses.at(-1)?.final, true, 'fresh captured speech must reach the VAD endpoint');
    assert.equal(hypotheses.at(-1)?.endMs, speechEnd);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].length, samples.length * 20, 'clock correlation preserves every audio sample');
    assert.equal(archived.at(-1)?.captureMs, epoch + 19 * 64, 'the indexed archive retains its source-local clock');
    assert.equal(archived.at(-1)?.sourceCaptureMs, epoch + 19 * 64 + 19 * .5);
  } finally { await pipe.dispose(); mock.timers.reset(); }
});

test('an already running request covering speech end is reused without parallel or duplicate ASR', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture(true);
  try {
    f.feed(2100); mock.timers.tick(2100); assert.equal(f.requests.length, 1);
    f.pipe.requestEndpoint(0, epoch + 2100); f.pipe.requestEndpoint(0, epoch + 2100);
    assert.equal(f.requests.length, 1); f.pending.shift()!(); await tick();
    assert.equal(f.requests.length, 1); assert.equal(f.hypotheses[0].final, true);
    await f.pipe.dispose(); assert.equal(f.maxActive(), 1); assert.deepEqual(f.texts, ['TINA ơi hỏi demo']);
  } finally { mock.timers.reset(); }
});

test('a completed ASR result is promoted locally without requesting the same audio again', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture();
  try {
    f.feed(2100); mock.timers.tick(2100); await tick(); assert.equal(f.hypotheses[0].final, false);
    f.pipe.requestEndpoint(0, epoch + 2100); await tick();
    assert.equal(f.requests.length, 1); assert.equal(f.hypotheses.at(-1)?.final, true);
    assert.equal(f.hypotheses[0].text, f.hypotheses.at(-1)?.text);
    await f.pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('a missing tail preempts the stale in-flight draft and immediately submits a high-priority covering window', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture(true);
  try {
    f.feed(2100); mock.timers.tick(2100);
    assert.deepEqual(f.requests, [33600]);
    f.feed(600); mock.timers.tick(600);
    // VAD endpoint fires while the 2.1s periodic draft is still in flight -> abort stale draft & submit full 2.7s immediately.
    f.pipe.requestEndpoint(0, epoch + 2700);
    assert.equal(f.abortedCount(), 1, 'stale periodic draft must be aborted immediately');
    assert.deepEqual(f.requests, [33600, 43200], 'covering endpoint window must dispatch without waiting for stale draft');
    assert.deepEqual(f.priorities, [undefined, 'high']);
    assert.equal(f.maxActive(), 1);
    f.pending[1]!(); await tick();
    assert.equal(f.faults.length, 0, 'intentional preemption must not report an STT fault');
    assert.equal(f.hypotheses.length, 1);
    assert.equal(f.hypotheses[0].final, true);
    assert.equal(f.hypotheses[0].endMs, epoch + 2700);
    await f.pipe.dispose(); assert.equal(f.requests.length, 2);
  } finally { mock.timers.reset(); }
});

test('late resolution of a superseded draft is fenced and never corrupts the active endpoint request', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture(true, { honorAbort: false });
  try {
    f.feed(2100); mock.timers.tick(2100);
    f.feed(600); mock.timers.tick(600);
    f.pipe.requestEndpoint(0, epoch + 2700);
    assert.deepEqual(f.requests, [33600, 43200]);
    // Resolve stale draft #1 late while endpoint request #2 is still running.
    f.pending[0]!(); await tick();
    assert.equal(f.hypotheses.length, 0, 'superseded draft must not emit a voice hypothesis');
    // Now resolve endpoint request #2 -> emits final hypothesis cleanly.
    f.pending[1]!(); await tick();
    assert.equal(f.hypotheses.length, 1);
    assert.equal(f.hypotheses[0].final, true);
    assert.equal(f.hypotheses[0].endMs, epoch + 2700);
    assert.equal(f.faults.length, 0);
    await f.pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('when preemption is disabled, a missing tail waits for the current request then submits once', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture(true, { preemptOnEndpoint: false });
  try {
    f.feed(2100); mock.timers.tick(2100);
    f.feed(600); mock.timers.tick(600); f.pipe.requestEndpoint(0, epoch + 2700);
    assert.equal(f.requests.length, 1); f.pending.shift()!(); await tick();
    assert.deepEqual(f.requests, [33600, 43200]); assert.equal(f.hypotheses[0].final, false);
    f.pending.shift()!(); await tick(); assert.equal(f.hypotheses.at(-1)?.final, true);
    assert.equal(f.maxActive(), 1); await f.pipe.dispose(); assert.equal(f.requests.length, 2);
  } finally { mock.timers.reset(); }
});

test('new speech while endpoint ASR is pending prevents premature voice finalization and keeps its audio', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture(true);
  try {
    f.feed(600); mock.timers.tick(1400); f.pipe.requestEndpoint(0, epoch + 600);
    f.feed(700); f.pipe.requestEndpoint(0, null); f.pending.shift()!(); await tick();
    assert.equal(f.hypotheses[0].final, false); assert.equal(f.requests.length, 1);
    f.pipe.requestEndpoint(0, epoch + 1300); assert.equal(f.requests.length, 2);
    f.pending.shift()!(); await tick(); assert.equal(f.hypotheses.at(-1)?.endMs, epoch + 1300);
    await f.pipe.dispose(); assert.equal(f.requests.length, 2);
  } finally { mock.timers.reset(); }
});

test('background sound above the PCM retention floor does not override the VAD speech endpoint', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture();
  try {
    f.feed(600);
    f.pipe.feedAudio(0, 'Speaker', new Float32Array(12800).fill(.001), epoch + 600, null, 9600);
    mock.timers.tick(1400); f.pipe.requestEndpoint(0, epoch + 600); await tick();
    assert.equal(f.requests.length, 1); assert.equal(f.hypotheses[0].final, true);
    await f.pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('late endpoints cannot target a new speaker through its pre-roll or another channel', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture();
  try {
    f.feed(600);
    f.pipe.feedAudio(0, 'Other speaker', new Float32Array(9600).fill(.1), epoch + 600, 'other', 9600);
    await tick(); assert.equal(f.requests.length, 1, 'rotation closes only the old turn');
    f.pipe.requestEndpoint(1, epoch + 1200); f.pipe.requestEndpoint(0, epoch + 500);
    f.pipe.requestEndpoint(0, NaN); f.pipe.requestEndpoint(0, epoch + 10000);
    assert.equal(f.requests.length, 1);
    mock.timers.tick(1200); f.pipe.requestEndpoint(0, epoch + 1200); await tick();
    assert.equal(f.requests.length, 2); assert.equal(f.hypotheses.at(-1)?.speakerKey, 'ch-0:2');
    await f.pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('voice onset excludes pre-roll while the original ASR source span remains intact', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch + 2000 });
  const f = fixture();
  try {
    f.pipe.feedAudio(0, undefined, new Float32Array(3200), epoch + 1900, null, 0);
    f.pipe.feedAudio(0, 'Speaker', new Float32Array(9600).fill(.1), epoch + 2100, null, 3200);
    mock.timers.tick(1500); f.pipe.requestEndpoint(0, epoch + 2700); await tick();
    assert.equal(f.hypotheses[0].startMs, epoch + 1900);
    assert.equal(f.hypotheses[0].speechStartMs, epoch + 2100);
    await f.pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('buffer reset fences late ASR before any voice observer sees it', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const observed: VoiceHypothesis[] = [];
  let resolve!: (value: {text: string}) => void, calls = 0;
  const pipe = createGmeetPipeline({ config: { maxRetainedDuration: 1, minAudioDuration: .1, submitInterval: .1 },
    transcribe: async () => ++calls === 1 ? new Promise(r => { resolve = r; }) : {text: 'fresh words'},
    onHypothesis: h => observed.push(h), sink: { segment() {}, finalize() {} } });
  try {
    pipe.feedAudio(0, 'Speaker', new Float32Array(9600).fill(.1), epoch, null, 0);
    mock.timers.tick(100); pipe.requestEndpoint(0, epoch + 600);
    pipe.feedAudio(0, 'Speaker', new Float32Array(9600).fill(.001), epoch + 600, null, 9600);
    resolve({text: 'TINA ơi old question'}); await tick();
    assert(!observed.some(h => h.text.includes('old question')));
    await pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('endpointed and final windows tag timing.priority=high while periodic cadence stays normal', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const priorities: Array<string | undefined> = [];
  const pipe = createGmeetPipeline({
    config: { submitInterval: 2 },
    transcribe: async (pcm, _prompt, timing) => {
      priorities.push(timing?.priority);
      return { text: 'TINA ơi demo', segments: [{ text: 'TINA ơi demo', start: 0, end: pcm.length / 16000 }] };
    },
    sink: { segment() {}, finalize() {} },
  });
  try {
    // Periodic cadence submission -> normal priority (undefined).
    pipe.feedAudio(0, 'Speaker', new Float32Array(2100 * 16).fill(.1), epoch, null, 0);
    mock.timers.tick(2100);
    await tick();
    assert.deepEqual(priorities, [undefined]);

    // VAD endpoint request on new speech -> high priority.
    pipe.feedAudio(0, 'Speaker', new Float32Array(600 * 16).fill(.1), epoch + 2100, null, 2100 * 16);
    mock.timers.tick(600);
    pipe.requestEndpoint(0, epoch + 2700);
    await tick();
    assert.deepEqual(priorities, [undefined, 'high']);
    await pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('endpoint beyond buffered audio tail never loops or spams high-priority ASR (Meeting 92 regression)', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const requests: number[] = [];
  const priorities: Array<string | undefined> = [];
  const pipe = createGmeetPipeline({
    config: { submitInterval: 2 },
    transcribe: async (pcm, _prompt, timing) => {
      requests.push(pcm.length);
      priorities.push(timing?.priority);
      return { text: '', segments: [] };
    },
    sink: { segment() {}, finalize() {} },
  });
  try {
    // 1.5s of speech followed by silence (feedAudio stops buffering 300ms after lastSpeechMs).
    pipe.feedAudio(0, 'Speaker', new Float32Array(1500 * 16).fill(.1), epoch, null, 0);
    mock.timers.tick(1500);
    // Endpoint slightly past buffered audio (e.g. 500ms after lastSpeechMs, within 1.5s tolerance):
    // must submit at most once (never loop when audioEndMs < endpoint - 2).
    mock.timers.tick(600);
    pipe.requestEndpoint(0, epoch + 2000);
    await tick();
    assert.equal(requests.length, 1, 'unsubmitted tail may run at most one request');
    assert.equal(priorities[0], 'high');

    // Second late/phantom endpoint 5s after lastSpeechMs (like Meeting 92 seq=1060..1074):
    // must be rejected outright with zero additional requests.
    mock.timers.tick(5000);
    pipe.requestEndpoint(0, epoch + 6500);
    await tick();
    assert.equal(requests.length, 1, 'stale phantom endpoint far past lastSpeechMs must not trigger ASR');
    await pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('in-flight request that finishes short of endpoint clears endpoint when no newer audio arrived', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const f = fixture(true, { preemptOnEndpoint: false });
  try {
    f.feed(2100); mock.timers.tick(2100);
    assert.equal(f.requests.length, 1);
    // Endpoint lies 400ms past buffered audio while request #1 is in flight and NO new audio arrives.
    mock.timers.tick(500);
    f.pipe.requestEndpoint(0, epoch + 2500);
    f.pending.shift()!();
    await tick();
    assert.equal(f.requests.length, 1, 'must not resubmit identical audio in a loop when audioEndMs < endpoint');
    await f.pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('preempted in-flight ASR emits a single cancelled diagnostic so inflight counters stay balanced', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const diag: AsrDiagnostic[] = [];
  const pending: Array<() => void> = [];
  let sample = 0;
  const pipe = createGmeetPipeline({
    config: { submitInterval: 2 },
    onAsrDiagnostic: e => diag.push(e),
    transcribe: async (pcm, _prompt, timing) => {
      await new Promise<void>((resolve, reject) => {
        timing?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        pending.push(resolve);
      });
      return { text: 'TINA ơi', segments: [{ text: 'TINA ơi', start: 0, end: pcm.length / 16000 }] };
    },
    sink: { segment() {}, finalize() {} },
  });
  const feed = (ms: number) => {
    pipe.feedAudio(0, 'Speaker', new Float32Array(ms * 16).fill(.1), epoch + sample / 16, null, sample);
    sample += ms * 16;
  };
  try {
    feed(2100); mock.timers.tick(2100);
    feed(600); mock.timers.tick(600);
    pipe.requestEndpoint(0, epoch + 2700);
    await tick();
    const cancelled = diag.filter(d => d.stage === 'cancelled');
    assert.equal(cancelled.length, 1, 'preempted request must emit exactly one cancelled diagnostic');
    assert.equal(cancelled[0].request, 1);
    pending.at(-1)!();
    await tick();
    const completed = diag.filter(d => d.stage === 'completed');
    assert.equal(completed.length, 1);
    assert.equal(completed[0].request, 2);
    assert.equal(diag.filter(d => d.stage === 'failed').length, 0);
    await pipe.dispose();
  } finally { mock.timers.reset(); }
});

test('full-text confirmation matches advanceOffset segmentEndSec so consecutive segments never overlap (Meeting 92 #828/#829)', () => {
  const mgr = new SpeakerStreamManager({
    sampleRate: 16000,
    confirmThreshold: 2,
    scheduleSubmissions: false,
    callbackStampedFrames: true,
  });
  const confirmed: Array<{ text: string; startMs: number; endMs: number }> = [];
  mgr.onSegmentConfirmed = (_id, _name, text, startMs, endMs) => confirmed.push({ text, startMs, endMs });
  let submitted = 0;
  mgr.onSegmentReady = () => { submitted++; };
  try {
    mgr.addSpeaker('ch-0:1', 'Speaker');
    // Feed 4.0s of audio (0..4000ms) in 1s chunks.
    for (let i = 0; i < 4; i++) {
      mgr.feedAudio('ch-0:1', new Float32Array(16000).fill(.1), epoch + i * 1000);
    }
    // Pass 1 & Pass 2 return identical full text ending at 2.5s (1.5s shorter than the 4.0s window).
    mgr.requestEarlySubmit('ch-0:1');
    mgr.handleTranscriptionResult('ch-0:1', 'câu đầu tiên', 2.5, [{ text: 'câu đầu tiên', start: 0, end: 2.5 }], 'vi');
    mgr.requestEarlySubmit('ch-0:1');
    mgr.handleTranscriptionResult('ch-0:1', 'câu đầu tiên', 2.5, [{ text: 'câu đầu tiên', start: 0, end: 2.5 }], 'vi');
    assert.equal(submitted, 2);
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].startMs, epoch);
    assert.equal(confirmed[0].endMs, epoch + 2500, 'confirmed endMs must align with segmentEndSec, not submittedEndSample');

    // Remaining 1.5s tail (2500..4000ms) confirms next and must start at >= previous endMs (zero overlap).
    mgr.requestEarlySubmit('ch-0:1');
    mgr.handleTranscriptionResult('ch-0:1', 'câu thứ hai', 1.5, [{ text: 'câu thứ hai', start: 0, end: 1.5 }], 'vi');
    mgr.requestEarlySubmit('ch-0:1');
    mgr.handleTranscriptionResult('ch-0:1', 'câu thứ hai', 1.5, [{ text: 'câu thứ hai', start: 0, end: 1.5 }], 'vi');
    assert.equal(confirmed.length, 2);
    assert.equal(confirmed[1].startMs, epoch + 2500);
    assert.equal(confirmed[1].endMs, epoch + 4000);
    assert(confirmed[0].endMs <= confirmed[1].startMs, 'consecutive segments must not overlap');
  } finally {
    mgr.removeAll();
  }
});

test('P2.2: trailing silence past endpoint grace closes turn without waiting 15s and keeps turn keys unique', async () => {
  mock.timers.enable({ apis: ['Date', 'setInterval'], now: epoch });
  const published: Array<{ key: string; text: string }> = [];
  let call = 0;
  const pipe = createGmeetPipeline({
    onsetGapMs: 1000,
    config: { submitInterval: 60, idleTimeoutSec: 15 },
    transcribe: async (pcm) => ({
      text: `turn-${++call}`,
      language: 'vi',
      duration: pcm.length / 16000,
      segments: [{ text: `turn-${call}`, start: 0, end: pcm.length / 16000 }],
    }),
    sink: {
      segment(s) { published.push({ key: s.speaker_key, text: s.text }); },
      finalize() {},
    },
  });
  try {
    // Speak 1.0s (0..1000ms), then feed silent frames past 1500ms grace (at 2600ms) -> turn closes immediately!
    pipe.feedAudio(0, 'Alice', new Float32Array(16000).fill(.1), epoch, 'p1', 0);
    pipe.feedAudio(0, 'Alice', new Float32Array(1024), epoch + 2600, 'p1', 16000);
    await tick();
    assert.equal(published.length, 1, 'turn finalized on sustained silence without waiting for 15s idle timeout');
    assert.equal(published[0].key, 'ch-0:1');
    // Subsequent voiced speech on the same channel opens a distinct monotonic turn key (ch-0:2, never colliding with ch-0:1).
    pipe.feedAudio(0, 'Alice', new Float32Array(16000).fill(.1), epoch + 4000, 'p1', 17024);
    await pipe.dispose();
    assert.equal(published.length, 2);
    assert.equal(published[1].key, 'ch-0:2');
  } finally {
    mock.timers.reset();
  }
});
