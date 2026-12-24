/**
 * mixed-capture-core L2 — the PURE signal-gating logic, no browser. Shims a
 * minimal AudioContext/MediaStream so we can drive the real createMixedAudioCapture
 * ScriptProcessor callback with synthetic buffers and assert: near-silent frames
 * are dropped (silenceThreshold), audible frames are forwarded as a COPY (the
 * source buffer is reused by the engine), and stop() tears down. The actual
 * device capture + re-play is live-validated. installRemoteAudioHook is a no-op
 * without RTCPeerConnection — assert that contract too.
 * Run: npm test  or  npx tsx src/mixed-capture-core.test.ts
 */
import { createMixedAudioCapture, installRemoteAudioHook } from './index.js';

let failed = 0;
const check = (name: string, cond: boolean) => { console.log(`  ${cond ? '✅' : '❌'} ${name}`); if (!cond) failed++; };

// ── Minimal Web Audio / MediaStream shim ──────────────────────────────────────
const g = globalThis as any;
let lastProc: any = null;            // the most-recently-created ScriptProcessor
const closed: any[] = [];            // contexts that got .close()

class FakeAudioContext {
  sampleRate: number;
  destination = { _id: 'dest' };
  constructor(opts?: { sampleRate?: number }) { this.sampleRate = opts?.sampleRate ?? 48000; }
  createMediaStreamSource() { return { connect() {} }; }
  createScriptProcessor() {
    const proc: any = { onaudioprocess: null, connect() {}, disconnect() {} };
    lastProc = proc;
    return proc;
  }
  resume() { return Promise.resolve(); }
  close() { closed.push(this); return Promise.resolve(); }
}
class FakeTrack { stopped = false; clone() { return new FakeTrack(); } stop() { this.stopped = true; } }
class FakeMediaStream {
  private tracks: FakeTrack[];
  constructor(tracks?: FakeTrack[]) { this.tracks = tracks ?? [new FakeTrack()]; }
  getAudioTracks() { return this.tracks; }
}
g.AudioContext = FakeAudioContext;
g.MediaStream = FakeMediaStream;

// Fire one audio buffer through the live ScriptProcessor callback.
const fire = (samples: Float32Array) => {
  lastProc.onaudioprocess({ inputBuffer: { getChannelData: () => samples } });
};

// ── silence gate ──────────────────────────────────────────────────────────────
{
  const pcms: Float32Array[] = [];
  const cap = await createMixedAudioCapture(new FakeMediaStream() as any, (pcm) => pcms.push(pcm), { replay: false });
  fire(new Float32Array(4096));
  fire(new Float32Array(4096).fill(1 / 32768));
  check('default gate rejects silence and PCM16 residue', pcms.length === 0);
  fire(new Float32Array(4096).fill(0.0005));
  check('default gate preserves quiet speech below the old peak floor', pcms.length === 1);
  const click = new Float32Array(4096); click[0] = 0.005;
  fire(click);
  check('a near-zero-energy click does not pass the RMS gate', pcms.length === 1);
  cap.stop();
}
{
  const pcms: Float32Array[] = [];
  const cap = await createMixedAudioCapture(new FakeMediaStream() as any, (pcm) => pcms.push(pcm), { sampleRate: 16000, silenceThreshold: 0.01 });
  fire(new Float32Array(8).fill(0.001));   // below threshold → dropped
  check('near-silent frame is dropped', pcms.length === 0);
  fire(new Float32Array(8).fill(0.5));     // above threshold → forwarded
  check('audible frame is forwarded', pcms.length === 1);
  check('forwarded PCM has the right length', pcms[0]?.length === 8);
  cap.stop();
}
{
  // The forwarded PCM must be a COPY — the engine reuses the input buffer, so a
  // forwarded reference would alias and corrupt downstream.
  const pcms: Float32Array[] = [];
  const cap = await createMixedAudioCapture(new FakeMediaStream() as any, (pcm) => pcms.push(pcm), { silenceThreshold: 0.01 });
  const shared = new Float32Array(4).fill(0.5);
  fire(shared);
  shared.fill(0.0);                        // mutate the engine's buffer after the callback
  check('forwarded PCM is a copy (not aliased to the engine buffer)', pcms[0]?.every((v) => v === 0.5) === true);
  cap.stop();
}
{
  // replay:false → no second (native-rate) context; stop() closes the capture ctx.
  const cap = await createMixedAudioCapture(new FakeMediaStream() as any, () => {}, { replay: false });
  const before = closed.length;
  cap.stop();
  check('stop() closes the capture context', closed.length === before + 1);
}

// ── optional AudioWorklet path + automatic fallback to ScriptProcessor ─────────
{
  const pcms: Array<{ pcm: Float32Array; tsMs?: number; startSample?: number }> = [];
  let workletDisconnected = false;
  let factoryCalled = 0;
  let emitWorklet!: (pcm: Float32Array, tl?: { startSample: number; captureMs: number }) => void;
  (FakeAudioContext.prototype as any).audioWorklet = {};

  // Regression (P2 #5): when AudioWorkletNode is missing globally, skips createCaptureNode and uses ScriptProcessor directly.
  delete g.AudioWorkletNode;
  const noNodeCap = await createMixedAudioCapture(
    new FakeMediaStream() as any,
    () => {},
    {
      replay: false,
      createCaptureNode: async () => { factoryCalled++; return { connect() {}, disconnect() {} } as any; },
    },
  );
  check('skips createCaptureNode when AudioWorkletNode global is absent', factoryCalled === 0);
  noNodeCap.stop();

  g.AudioWorkletNode = class {};
  const beforeProc = lastProc;
  const cap = await createMixedAudioCapture(
    new FakeMediaStream() as any,
    (pcm, tsMs, startSample) => pcms.push({ pcm, tsMs, startSample }),
    {
      replay: false,
      createCaptureNode: async (_ctx, onPcm) => {
        emitWorklet = onPcm;
        return { connect() {}, disconnect() { workletDisconnected = true; } } as any;
      },
    },
  );
  check('createCaptureNode skips ScriptProcessor when AudioWorklet succeeds', lastProc === beforeProc);
  emitWorklet(new Float32Array(4096).fill(0.2), { startSample: 4096, captureMs: 1700000000256 });
  check('AudioWorklet frames forward PCM and timeline cleanly',
    pcms.length === 1 && pcms[0].tsMs === 1700000000256 && pcms[0].startSample === 4096);
  cap.stop();
  check('stop() disconnects the AudioWorklet node', workletDisconnected === true);

  // When createCaptureNode rejects (e.g. CSP), falls back to ScriptProcessor seamlessly.
  const fbPcms: Float32Array[] = [];
  const fbCap = await createMixedAudioCapture(
    new FakeMediaStream() as any,
    (pcm) => fbPcms.push(pcm),
    {
      replay: false,
      createCaptureNode: async () => { throw new Error('CSP blocked blob worklet'); },
    },
  );
  check('AudioWorklet failure falls back to ScriptProcessor', lastProc !== beforeProc);
  fire(new Float32Array(4096).fill(0.25));
  check('ScriptProcessor fallback captures frames after worklet failure', fbPcms.length === 1);
  fbCap.stop();

  // Regression (round-2 P1 #2): ctx.resume() runs before createCaptureNode, stop() clears worklet port.onmessage,
  // and partial init failure (fallback throw) closes ctx without leaking.
  let resumedBeforeWorklet = false;
  let resumeCalls = 0;
  const origResume = FakeAudioContext.prototype.resume;
  FakeAudioContext.prototype.resume = function () { resumeCalls++; return Promise.resolve(); };
  const fakePort: { onmessage: (() => void) | null } = { onmessage: () => {} };
  const resumeCap = await createMixedAudioCapture(
    new FakeMediaStream() as any,
    () => {},
    {
      replay: false,
      createCaptureNode: async () => {
        resumedBeforeWorklet = resumeCalls > 0;
        return { port: fakePort, connect() {}, disconnect() {} } as any;
      },
    },
  );
  check('ctx.resume() starts before createCaptureNode resolves', resumedBeforeWorklet === true);
  resumeCap.stop();
  check('stop() clears workletNode.port.onmessage', fakePort.onmessage === null);
  FakeAudioContext.prototype.resume = origResume;

  const origCreateSP = FakeAudioContext.prototype.createScriptProcessor;
  FakeAudioContext.prototype.createScriptProcessor = () => { throw new Error('ScriptProcessor blocked'); };
  const closedBeforeThrow = closed.length;
  let initThrew = false;
  try {
    await createMixedAudioCapture(
      new FakeMediaStream() as any,
      () => {},
      {
        replay: false,
        createCaptureNode: async () => { throw new Error('worklet blocked'); },
      },
    );
  } catch {
    initThrew = true;
  } finally {
    FakeAudioContext.prototype.createScriptProcessor = origCreateSP;
  }
  check('partial init failure rejects and closes capture AudioContext (no leak)',
    initThrew === true && closed.length === closedBeforeThrow + 1);

  delete g.AudioWorkletNode;
  delete (FakeAudioContext.prototype as any).audioWorklet;
}

// ── ScriptProcessor bufferSize, includeSilence, and wall-clock stall re-anchoring ──
{
  let capturedBufferSize: number | undefined;
  const origCreateSP = FakeAudioContext.prototype.createScriptProcessor;
  FakeAudioContext.prototype.createScriptProcessor = function (size?: number) {
    capturedBufferSize = size;
    return origCreateSP.call(this);
  };
  let fakeNow = 1_700_000_000_000;
  const origDateNow = Date.now;
  Date.now = () => fakeNow;
  try {
    const events: Array<{ tsMs?: number; startSample?: number; len: number }> = [];
    const cap = await createMixedAudioCapture(
      new FakeMediaStream() as any,
      (pcm, tsMs, startSample) => events.push({ tsMs, startSample, len: pcm.length }),
      { replay: false, includeSilence: true, bufferSize: 2048 },
    );
    check('bufferSize option is passed to ScriptProcessorNode', capturedBufferSize === 2048);

    // 1. Async delay before first callback (e.g. 900ms startup) does NOT leave tsMs 900ms behind wall clock.
    fakeNow += 900;
    fire(new Float32Array(2048)); // silent frame still delivered when includeSilence: true
    check('includeSilence forwards silent frames and anchors first frame to wall clock',
      events.length === 1 && events[0].tsMs === fakeNow - 128 && events[0].startSample === 0);

    // 2. Small event-loop jitter (<= 250ms) stays smooth on the sample clock (zero gap).
    fakeNow += 150;
    fire(new Float32Array(2048).fill(0.1));
    check('small jitter preserves exact sample-clock contiguity',
      events.length === 2 && events[1].startSample === 2048 && events[1].tsMs === events[0].tsMs! + 128);

    // 3. Genuine main-thread stall (> 250ms) re-anchors tsMs and advances startSample truthfully.
    fakeNow += 1128; // +1000ms extra stall beyond one 128ms frame
    fire(new Float32Array(2048).fill(0.1));
    check('main-thread stall re-anchors ScriptProcessor clock back to wall time',
      events.length === 3
        && Math.abs(events[2].tsMs! - (fakeNow - 128)) <= 2
        && events[2].startSample! > 4096);

    // 4. Backward wall-clock jump (driftMs < -250) stays strictly monotonic AND slews back to wall time.
    const prevTsMs = events[2].tsMs!;
    fakeNow -= 2000;
    fire(new Float32Array(2048).fill(0.1));
    check('backward wall-clock step keeps tsMs strictly monotonic while slewing toward wall time',
      events.length === 4
        && events[3].tsMs! > prevTsMs
        && events[3].tsMs! < prevTsMs + 128
        && (prevTsMs + 128 - events[3].tsMs!) <= 20);

    // Sustained frames converge back within 250ms of wall time without ever rewinding tsMs.
    let lastTs = events[3].tsMs!;
    let allMonotonic = true;
    for (let i = 0; i < 120; i++) {
      fakeNow += 128;
      fire(new Float32Array(2048).fill(0.1));
      const curTs = events[events.length - 1].tsMs!;
      if (curTs <= lastTs) allMonotonic = false;
      lastTs = curTs;
    }
    const finalDriftMs = Math.abs((fakeNow - 128) - lastTs);
    check('monotonic slew converges back within 250ms of wall time',
      allMonotonic && finalDriftMs <= 255);

    cap.stop();
  } finally {
    Date.now = origDateNow;
    FakeAudioContext.prototype.createScriptProcessor = origCreateSP;
  }
}

// ── installRemoteAudioHook contract: no RTCPeerConnection → no-op false ─────────
{
  g.window = {};
  delete g.RTCPeerConnection;
  check('hook returns false when RTCPeerConnection is unavailable', installRemoteAudioHook({ log: () => {} }) === false);
}

if (failed) { console.error(`\n❌ mixed-capture-core: ${failed} checks FAILED.`); process.exit(1); }
console.log(`\n✅ mixed-capture-core: silence-gate + copy-on-forward + teardown pass. (device capture/re-play is live-validated.)`);
