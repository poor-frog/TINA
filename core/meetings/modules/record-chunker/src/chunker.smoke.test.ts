/**
 * chunker.smoke — the MediaRecorder loop in isolation (no browser).
 *
 * record-chunker is the pure-logic recording brick: it wraps a MediaRecorder over
 * a combined audio stream and emits recording.v1 chunks (base64 + chunkSeq + isFinal
 * + mimeType). This test stubs the four browser globals it touches (MediaRecorder,
 * AudioContext-free path via direct MediaRecorderChunker, btoa, window/logBot) and
 * drives the REAL class to prove the contract the server reconciler depends on:
 *   1. chunkSeq increments monotonically from 0 across timeslice chunks;
 *   2. each chunk's base64 is the base64 of the blob body (round-trips);
 *   3. mimeType is the negotiated supported type;
 *   4. stop() emits exactly one extra chunk with isFinal=true (empty body OK)
 *      and resolves only AFTER that final onChunk completes.
 *
 * No assertion lib — same shape as mixed/pipeline's *.smoke.test.ts (tsx + exit code).
 */

// ── minimal browser-global stubs (installed before importing the brick) ─────────
const enc = (s: string): string => Buffer.from(s, 'binary').toString('base64');
(globalThis as any).btoa = (s: string) => enc(s);
// the brick reads isTypeSupported off window.MediaRecorder, so the stub must live there too.
(globalThis as any).window = { logBot: (_m: string) => {} };

/** A fake Blob whose arrayBuffer() yields the bytes we seeded. */
class FakeBlob {
  constructor(private bytes: Uint8Array) {}
  get size() { return this.bytes.length; }
  async arrayBuffer(): Promise<ArrayBuffer> {
    return this.bytes.buffer.slice(this.bytes.byteOffset, this.bytes.byteOffset + this.bytes.byteLength);
  }
}

/** A fake MediaRecorder that lets the test fire ondataavailable / stop on demand. */
class FakeMediaRecorder {
  static isTypeSupported(mime: string) { return mime === 'audio/webm;codecs=opus'; }
  onstart: (() => void) | null = null;
  ondataavailable: ((e: any) => void) | null = null;
  onstop: (() => void) | null = null;
  state: 'inactive' | 'recording' = 'inactive';
  mimeType: string;
  constructor(_stream: any, opts?: { mimeType?: string }) { this.mimeType = opts?.mimeType ?? ''; }
  start(_timeslice?: number) { this.state = 'recording'; this.onstart?.(); }
  stop() { this.state = 'inactive'; this.onstop?.(); }
  /** test helper — deliver a timeslice blob */
  emit(bytes: Uint8Array) { this.ondataavailable?.({ data: new FakeBlob(bytes) }); }
}
(globalThis as any).MediaRecorder = FakeMediaRecorder;
(globalThis as any).window.MediaRecorder = FakeMediaRecorder; // brick reads window.MediaRecorder.isTypeSupported

// import AFTER globals exist (the module reads window/MediaRecorder lazily at runtime)
import { MediaRecorderChunker, createRecordingTap, type RecordingChunk } from './index';

const decode = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'));
const eqBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

async function main() {
  const got: RecordingChunk[] = [];
  let started = 0;
  const chunker = new MediaRecorderChunker({
    stream: {} as any, // unused by the FakeMediaRecorder
    timesliceMs: 1000,
    onChunk: async (c) => { got.push(c); return true; },
    onStarted: () => { started++; },
  });

  await chunker.start();
  const mr = chunker.getMediaRecorder() as unknown as FakeMediaRecorder;
  if (!mr) { console.log('❌ FAIL — start() did not create a MediaRecorder'); process.exit(1); }

  // two timeslice chunks with distinct bodies
  const body0 = new Uint8Array([1, 2, 3, 4, 250, 0, 127]);
  const body1 = new Uint8Array([9, 8, 7]);
  mr.emit(body0);
  mr.emit(body1);
  // let the async ondataavailable handlers settle
  await new Promise((r) => setTimeout(r, 10));

  await chunker.stop(); // → onstop → final chunk

  // ── assertions ────────────────────────────────────────────────────────────────
  const fails: string[] = [];
  if (started !== 1) fails.push(`onStarted fired ${started}× (want 1)`);
  if (got.length !== 3) fails.push(`emitted ${got.length} chunks (want 3: 2 data + 1 final)`);

  const [c0, c1, cF] = got;
  if (c0) {
    if (c0.chunkSeq !== 0) fails.push(`chunk0 seq=${c0.chunkSeq} (want 0)`);
    if (c0.isFinal) fails.push('chunk0 isFinal=true (want false)');
    if (!eqBytes(decode(c0.base64), body0)) fails.push('chunk0 base64 did not round-trip body0');
    if (c0.mimeType !== 'audio/webm;codecs=opus') fails.push(`chunk0 mimeType=${c0.mimeType} (want negotiated opus)`);
  }
  if (c1) {
    if (c1.chunkSeq !== 1) fails.push(`chunk1 seq=${c1.chunkSeq} (want 1)`);
    if (!eqBytes(decode(c1.base64), body1)) fails.push('chunk1 base64 did not round-trip body1');
  }
  if (cF) {
    if (cF.chunkSeq !== 2) fails.push(`final seq=${cF.chunkSeq} (want 2)`);
    if (!cF.isFinal) fails.push('final chunk isFinal=false (want true)');
    if (cF.base64 !== '') fails.push(`final chunk body=${JSON.stringify(cF.base64)} (want empty)`);
  }

  console.log(`chunks: ${JSON.stringify(got.map((c) => ({ seq: c.chunkSeq, final: c.isFinal, bytes: decode(c.base64).length })))}`);
  if (fails.length) {
    console.log('❌ FAIL — ' + fails.join('; '));
    process.exit(1);
  }
  console.log('✅ PASS — seq increments 0,1, bodies round-trip base64, final chunk isFinal=true(empty), mimeType negotiated');

  // ── dynamic late-stream attachment (Meet stream 3 mid-meeting regression) ──────
  class FakeTrack {
    endedListeners: (() => void)[] = [];
    stopped = false;
    addEventListener(ev: string, fn: () => void) { if (ev === 'ended') this.endedListeners.push(fn); }
    stop() { this.stopped = true; }
    fireEnded() { for (const fn of this.endedListeners) fn(); }
  }
  class FakeMediaStream {
    constructor(public id: string, private tracks: FakeTrack[] = [new FakeTrack()]) {}
    getAudioTracks() { return this.tracks; }
    getTracks() { return this.tracks; }
  }
  (globalThis as any).MediaStream = FakeMediaStream;

  const attachedIds: string[] = [];
  let disconnectedCount = 0;
  let ctxClosed = false;
  (globalThis as any).AudioContext = class FakeAudioContext {
    createMediaStreamDestination() { return { stream: new FakeMediaStream('dest-mix') }; }
    createMediaStreamSource(s: FakeMediaStream) {
      attachedIds.push(s.id);
      return {
        connect(_dest: any) {},
        disconnect() { disconnectedCount++; },
      };
    }
    async close() { ctxClosed = true; }
  };

  const track0 = new FakeTrack();
  const els: any[] = [{ paused: false, srcObject: new FakeMediaStream('stream-0', [track0]) }];
  (globalThis as any).document = { querySelectorAll: () => els };

  const tapChunks: RecordingChunk[] = [];
  const tap = createRecordingTap({
    timesliceMs: 1000,
    rescanMs: 25,
    onChunk: async (c) => { tapChunks.push(c); return true; },
  });
  await tap.start();
  if (attachedIds.length !== 1 || attachedIds[0] !== 'stream-0') {
    console.log('❌ FAIL — initial stream not attached:', attachedIds);
    process.exit(1);
  }

  // Simulate Google Meet spawning a new remote audio stream mid-meeting (stream 3).
  els.push({ paused: false, srcObject: new FakeMediaStream('stream-3') });
  await new Promise((r) => setTimeout(r, 70));
  if (!attachedIds.includes('stream-3')) {
    console.log('❌ FAIL — late stream-3 was not dynamically attached:', attachedIds);
    process.exit(1);
  }
  // Duplicate rescan ticks must not double-attach the same stream.
  const countBefore = attachedIds.length;
  await new Promise((r) => setTimeout(r, 60));
  if (attachedIds.length !== countBefore) {
    console.log('❌ FAIL — duplicate attachment detected:', attachedIds);
    process.exit(1);
  }
  // Ended stream can reconnect if recycled.
  track0.fireEnded();
  await new Promise((r) => setTimeout(r, 50));
  if (attachedIds.filter((id) => id === 'stream-0').length !== 2) {
    console.log('❌ FAIL — ended stream did not reconnect on rescan:', attachedIds);
    process.exit(1);
  }

  await tap.stop();
  if (!ctxClosed || disconnectedCount < 2) {
    console.log('❌ FAIL — tap.stop() did not clean up AudioContext/sources');
    process.exit(1);
  }
  console.log('✅ PASS — createRecordingTap dynamically attaches late streams, deduplicates, reconnects ended tracks, and cleans up');

  // ── passive hook fallback when DOM has 0 media elements + atomic promotion to DOM ──
  els.length = 0;
  attachedIds.length = 0;
  disconnectedCount = 0;
  ctxClosed = false;
  let throwOnStreamId: string | null = null;
  (globalThis as any).AudioContext = class FakePromotableAudioContext {
    state: 'running' | 'suspended' = 'suspended';
    resumed = false;
    async resume() { this.state = 'running'; this.resumed = true; }
    createMediaStreamDestination() { return { stream: new FakeMediaStream('dest-mix') }; }
    createMediaStreamSource(s: FakeMediaStream) {
      if (throwOnStreamId && s.id === throwOnStreamId) throw new Error('simulated DOM source error');
      attachedIds.push(s.id);
      return {
        connect(_dest: any) {},
        disconnect() { disconnectedCount++; },
      };
    }
    async close() { ctxClosed = true; }
  };
  const fbStream = new FakeMediaStream('webaudio-fallback-1');
  (globalThis as any).__tinaGmeetAudioHook = {
    getFallbackStreams: () => [fbStream],
  };
  const fallbackTap = createRecordingTap({
    timesliceMs: 1000,
    rescanMs: 25,
    findDelayMs: 5,
    onChunk: async () => true,
  });
  await fallbackTap.start();
  if (attachedIds.length !== 1 || attachedIds[0] !== 'webaudio-fallback-1') {
    console.log('❌ FAIL — hook fallback stream was not attached when DOM was empty:', attachedIds);
    process.exit(1);
  }

  // A paused or ended DOM <audio> element must NOT falsely promote away from the live fallback.
  const endedTrack = new FakeTrack();
  (endedTrack as any).readyState = 'ended';
  els.push({ paused: false, srcObject: new FakeMediaStream('dead-dom', [endedTrack]) });
  els.push({ paused: true, srcObject: new FakeMediaStream('paused-dom') });
  els.push({ paused: false, dataset: { tinaInjected: 'true' }, srcObject: new FakeMediaStream('injected-dom') });
  await new Promise((r) => setTimeout(r, 60));
  if (attachedIds.length !== 1 || disconnectedCount !== 0) {
    console.log('❌ FAIL — dead/paused/injected DOM falsely triggered promotion:', { attachedIds, disconnectedCount });
    process.exit(1);
  }

  // If DOM promotion throws on connect, fallback must re-attach in the same tick (zero silent gap).
  throwOnStreamId = 'broken-dom';
  els.push({ paused: false, srcObject: new FakeMediaStream('broken-dom') });
  await new Promise((r) => setTimeout(r, 60));
  if (attachedIds.filter((id) => id === 'webaudio-fallback-1').length < 2) {
    console.log('❌ FAIL — failed DOM promotion did not recover fallback in same tick:', attachedIds);
    process.exit(1);
  }
  throwOnStreamId = null;
  els.length = 0;

  // Real unpaused DOM <audio> mounts mid-meeting (Google Meet webaudio -> dom promotion):
  // old fallback source is disconnected and DOM stream is attached cleanly without double-mix.
  const domTrack = new FakeTrack();
  const discBeforePromo = disconnectedCount;
  els.push({ paused: false, srcObject: new FakeMediaStream('dom-promoted-1', [domTrack]) });
  await new Promise((r) => setTimeout(r, 60));
  if (!attachedIds.includes('dom-promoted-1') || disconnectedCount <= discBeforePromo) {
    console.log('❌ FAIL — fallback did not promote atomically to DOM:', { attachedIds, disconnectedCount, discBeforePromo });
    process.exit(1);
  }

  // Reverse recovery: if all DOM streams end and disappear while hook fallback exists, fall back cleanly.
  const fbCountBeforeReverse = attachedIds.filter((id) => id === 'webaudio-fallback-1').length;
  els.length = 0;
  domTrack.fireEnded();
  await new Promise((r) => setTimeout(r, 60));
  if (attachedIds.filter((id) => id === 'webaudio-fallback-1').length <= fbCountBeforeReverse) {
    console.log('❌ FAIL — ended DOM stream did not fall back to hook audio:', attachedIds);
    process.exit(1);
  }

  await fallbackTap.stop();
  delete (globalThis as any).__tinaGmeetAudioHook;
  if (!ctxClosed) {
    console.log('❌ FAIL — fallbackTap.stop() did not close AudioContext');
    process.exit(1);
  }
  console.log('✅ PASS — createRecordingTap promotes fallback → DOM atomically, guards dead/paused DOM, recovers on DOM error, and falls back when DOM ends');

  // Regression (P0.2): default createRecordingTap poll cadence attaches fallback in 3 × 250 ms = 750 ms (not 4000 ms).
  const origSetTimeout = globalThis.setTimeout;
  const delays: number[] = [];
  (globalThis as any).setTimeout = (fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    queueMicrotask(fn);
    return delays.length;
  };
  els.length = 0;
  (globalThis as any).__tinaGmeetAudioHook = { getFallbackStreams: () => [fbStream] };
  const fastTap = createRecordingTap({ timesliceMs: 1000, rescanMs: 25, onChunk: async () => true });
  try {
    await fastTap.start();
    globalThis.setTimeout = origSetTimeout;
    const totalMs = delays.reduce((a, b) => a + b, 0);
    if (delays.length !== 3 || !delays.every((d) => d === 250) || totalMs !== 750) {
      console.log('❌ FAIL — default recording tap grace poll expected [250,250,250], got:', delays);
      process.exit(1);
    }
    console.log('✅ PASS — createRecordingTap default fallback grace poll is 3 × 250 ms = 750 ms');
  } finally {
    globalThis.setTimeout = origSetTimeout;
    await fastTap.stop();
    delete (globalThis as any).__tinaGmeetAudioHook;
  }

  // Regression (Meeting 94 P0): instant fallback → DOM promotion via __tinaGmeetAudioHook.onMediaChange + adaptive 250ms→2000ms timer.
  const origSetInterval = globalThis.setInterval;
  const origClearInterval = globalThis.clearInterval;
  const intervalMs: number[] = [];
  let intervalClears = 0;
  (globalThis as any).setInterval = (_fn: () => void, ms?: number) => { intervalMs.push(ms ?? 0); return intervalMs.length; };
  (globalThis as any).clearInterval = () => { intervalClears++; };
  els.length = 0;
  attachedIds.length = 0;
  const hookListeners = new Set<() => void>();
  (globalThis as any).__tinaGmeetAudioHook = {
    getFallbackStreams: () => [fbStream],
    onMediaChange: (cb: () => void) => {
      hookListeners.add(cb);
      return () => { hookListeners.delete(cb); };
    },
  };
  const instantTap = createRecordingTap({
    timesliceMs: 1000,
    findDelayMs: 5,
    onChunk: async () => true,
  });
  try {
    await instantTap.start();
    if (intervalMs.length !== 1 || intervalMs[0] !== 250 || hookListeners.size !== 1) {
      console.log('❌ FAIL — fallback recording tap expected 250ms poll + 1 hook listener:', { intervalMs, listeners: hookListeners.size });
      process.exit(1);
    }
    // Mount DOM <audio> and fire onMediaChange without waiting for ANY interval tick.
    els.push({ paused: false, srcObject: new FakeMediaStream('dom-instant-rec') });
    for (const cb of Array.from(hookListeners)) cb();
    if (!attachedIds.includes('dom-instant-rec') || intervalMs.length !== 2 || intervalMs[1] !== 2000 || intervalClears < 1) {
      console.log('❌ FAIL — onMediaChange did not instantly promote recording tap & adapt timer to 2000ms:', { attachedIds, intervalMs, intervalClears });
      process.exit(1);
    }
  } finally {
    await instantTap.stop();
    globalThis.setInterval = origSetInterval;
    globalThis.clearInterval = origClearInterval;
    delete (globalThis as any).__tinaGmeetAudioHook;
  }
  if (hookListeners.size !== 0) {
    console.log('❌ FAIL — instantTap.stop() leaked hook media-change listener:', hookListeners.size);
    process.exit(1);
  }
  console.log('✅ PASS — createRecordingTap promotes immediately on onMediaChange, adapts 250ms→2000ms timer, and cleans up listener');
  process.exit(0);
}

main().catch((e) => { console.error('❌ FAIL —', e?.message || e); process.exit(1); });
