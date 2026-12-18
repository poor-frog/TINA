/**
 * Unit tests for Google Meet document-start audio probe + passive fallback hook.
 *
 * Covers:
 *  1. Detached HTMLMediaElement.prototype.srcObject observer (new Audio()) + eviction on null.
 *  2. AudioNode.prototype.connect/disconnect tee (WASM NetEq → AudioContext.destination),
 *     ignoring __tinaInternalAudioCtx and OfflineAudioContext, preferring running contexts.
 *  3. Passive RTCPeerConnection remote audio observer (no unmuted DOM injection, muted pump
 *     only when createGmeetCapture activates rtc fallback, released on stop()).
 *  4. Deep DOM scan (Shadow DOM + same-origin iframe) & Priority 1 native DOM precedence.
 *  5. Structured audio-probe payload emitted on fallback / 0-stream start.
 */

import {
  installGmeetAudioHook,
  inspectGmeetAudioSources,
  collectGmeetFallbackStreams,
  collectDomAudioElements,
} from './gmeet-audio-hook.js';
import { createGmeetCapture } from './gmeet-capture.js';

let failed = 0;
const check = (name: string, cond: boolean, detail?: string) => {
  console.log(`  ${cond ? '✅' : '❌'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!cond) failed++;
};

class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  private listeners: Array<() => void> = [];
  constructor(public id: string, public kind: 'audio' | 'video' = 'audio') {}
  addEventListener(ev: string, fn: () => void) {
    if (ev === 'ended') this.listeners.push(fn);
  }
  end() {
    this.readyState = 'ended';
    for (const fn of this.listeners) fn();
  }
}

let synthStreamSeq = 0;
class FakeMediaStream {
  id: string;
  private tracks: FakeTrack[];
  constructor(idOrTracks: string | FakeTrack[], tracks?: FakeTrack[]) {
    if (Array.isArray(idOrTracks)) {
      this.id = `synth-stream-${++synthStreamSeq}`;
      this.tracks = idOrTracks;
    } else {
      this.id = idOrTracks;
      this.tracks = tracks ?? [new FakeTrack(`trk-${idOrTracks}`)];
    }
  }
  getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); }
  getTracks() { return this.tracks; }
}

class FakeHTMLMediaElement {
  private _src: any = null;
  private eventListeners = new Map<string, Array<(ev?: any) => void>>();
  paused = false;
  muted = false;
  autoplay = false;
  readyState = 4;
  tagName = 'AUDIO';
  isConnected = false;
  dataset: Record<string, string> = {};
  addEventListener(ev: string, fn: (e?: any) => void) {
    const arr = this.eventListeners.get(ev) ?? [];
    arr.push(fn);
    this.eventListeners.set(ev, arr);
  }
  dispatchEvent(ev: string) {
    for (const fn of this.eventListeners.get(ev) ?? []) fn({ type: ev });
  }
  play() {
    this.paused = false;
    this.dispatchEvent('play');
    return Promise.resolve();
  }
  pause() { this.paused = true; }
  get srcObject() { return this._src; }
  set srcObject(v: any) { this._src = v; }
}

class FakeAudioNode {
  connectedTo: any[] = [];
  connectedEdges: Array<{ target: any; output?: number }> = [];
  constructor(public context: any) {}
  connect(target: any, output?: number) {
    this.connectedTo.push(target);
    this.connectedEdges.push({ target, output });
    return target;
  }
  disconnect(targetOrOutput?: any, output?: number) {
    if (targetOrOutput === undefined) {
      this.connectedTo = [];
      this.connectedEdges = [];
    } else if (typeof targetOrOutput === 'number') {
      this.connectedEdges = this.connectedEdges.filter((e) => (e.output ?? 0) !== targetOrOutput);
      this.connectedTo = this.connectedEdges.map((e) => e.target);
    } else if (typeof output === 'number') {
      this.connectedEdges = this.connectedEdges.filter((e) => !(e.target === targetOrOutput && (e.output ?? 0) === output));
      this.connectedTo = this.connectedEdges.map((e) => e.target);
    } else {
      this.connectedEdges = this.connectedEdges.filter((e) => e.target !== targetOrOutput);
      this.connectedTo = this.connectedEdges.map((e) => e.target);
    }
  }
}

let destSeq = 0;
class FakeAudioContext {
  state: 'running' | 'suspended' | 'closed' = 'running';
  sampleRate = 48000;
  destination = { kind: 'destination' };
  audioWorklet = { addModule: async () => {} };
  private stateListeners: Array<() => void> = [];
  createMediaStreamDestination() {
    const id = `webaudio-dest-${++destSeq}`;
    return { kind: 'media-stream-dest', stream: new FakeMediaStream(id) };
  }
  createMediaStreamSource(_s: any) {
    return new FakeAudioNode(this);
  }
  addEventListener(ev: string, fn: () => void) {
    if (ev === 'statechange') this.stateListeners.push(fn);
  }
  resume() { this.state = 'running'; return Promise.resolve(); }
  close() {
    this.state = 'closed';
    for (const fn of this.stateListeners) fn();
    return Promise.resolve();
  }
}

class FakeOfflineAudioContext extends FakeAudioContext {}

class FakeRTCPeerConnection {
  connectionState = 'connected';
  signalingState = 'stable';
  private trackListeners: Array<(e: any) => void> = [];
  private stateListeners: Array<() => void> = [];
  private receivers: any[] = [];
  addEventListener(ev: string, fn: any) {
    if (ev === 'track') this.trackListeners.push(fn);
    if (ev === 'connectionstatechange') this.stateListeners.push(fn);
  }
  getReceivers() { return this.receivers; }
  emitTrack(track: FakeTrack, stream?: FakeMediaStream) {
    const s = stream ?? new FakeMediaStream(`rtc-${track.id}`, [track]);
    this.receivers.push({ track });
    for (const fn of this.trackListeners) fn({ track, streams: [s] });
  }
  close() {
    this.connectionState = 'closed';
    for (const fn of this.stateListeners) fn();
  }
}

class FakeWorkletNode extends FakeAudioNode {
  port = { onmessage: null as any };
  constructor(ctx: any) { super(ctx); }
}

const g = globalThis as any;
g.window = g;
g.MediaStream = FakeMediaStream;
g.HTMLMediaElement = FakeHTMLMediaElement;
g.AudioNode = FakeAudioNode;
g.AudioContext = FakeAudioContext;
g.OfflineAudioContext = FakeOfflineAudioContext;
g.RTCPeerConnection = FakeRTCPeerConnection;
g.AudioWorkletNode = FakeWorkletNode;

const createdAudioEls: FakeHTMLMediaElement[] = [];
let domMedia: any[] = [];
let shadowHost: any = null;
let sameOriginIframe: any = null;

g.document = {
  createElement(tag: string) {
    const el = new FakeHTMLMediaElement();
    el.tagName = tag.toUpperCase();
    createdAudioEls.push(el);
    return el;
  },
  querySelectorAll(sel: string) {
    if (sel === 'audio, video') return domMedia;
    if (sel === '*') return shadowHost ? [shadowHost] : [];
    if (sel === 'iframe') return sameOriginIframe ? [sameOriginIframe] : [];
    return [];
  },
};

const logs: string[] = [];
check('installGmeetAudioHook installs cleanly', installGmeetAudioHook({ log: (m) => logs.push(m) }) === true);
check('installGmeetAudioHook is idempotent', installGmeetAudioHook() === false);

// 1. Detached HTMLMediaElement.prototype.srcObject fallback
{
  const detachedAudio = new FakeHTMLMediaElement();
  const sDetached = new FakeMediaStream('detached-1');
  detachedAudio.srcObject = sDetached;

  const fb = collectGmeetFallbackStreams();
  check('detached new Audio() captured as Priority 2 fallback', fb.source === 'detached' && fb.streams.length === 1 && fb.streams[0].id === 'detached-1');

  // Assigning null evicts it
  detachedAudio.srcObject = null;
  check('clearing srcObject evicts detached element', collectGmeetFallbackStreams().source === 'none');
}

// 2. WebAudio destination tee (WASM NetEq → AudioContext.destination)
{
  // Internal TINA AudioContext must NEVER be tapped
  const internalCtx: any = new FakeAudioContext();
  internalCtx.__tinaInternalAudioCtx = true;
  const internalNode = new FakeAudioNode(internalCtx);
  internalNode.connect(internalCtx.destination);
  check('internal __tinaInternalAudioCtx is ignored by WebAudio tee', collectGmeetFallbackStreams().source === 'none');

  // OfflineAudioContext must NEVER be tapped
  const offlineCtx = new FakeOfflineAudioContext();
  const offlineNode = new FakeAudioNode(offlineCtx);
  offlineNode.connect(offlineCtx.destination);
  check('OfflineAudioContext is ignored by WebAudio tee', collectGmeetFallbackStreams().source === 'none');

  // Suspended page AudioContext + running page AudioContext → running preferred
  const suspendedCtx = new FakeAudioContext();
  suspendedCtx.state = 'suspended';
  new FakeAudioNode(suspendedCtx).connect(suspendedCtx.destination);

  const netEqCtx = new FakeAudioContext();
  netEqCtx.state = 'running';
  const netEqWorklet = new FakeAudioNode(netEqCtx);
  netEqWorklet.connect(netEqCtx.destination);

  const fb = collectGmeetFallbackStreams();
  check('running page AudioContext destination tee wins over suspended context',
    fb.source === 'webaudio' && fb.streams.length === 1 && netEqWorklet.connectedTo.length === 2,
    `source=${fb.source} n=${fb.streams.length} edges=${netEqWorklet.connectedTo.length}`);

  // Targeted disconnect(ctx.destination) also disconnects tee and allows clean reconnect
  netEqWorklet.disconnect(netEqCtx.destination);
  check('disconnect(ctx.destination) detaches tee edge too', netEqWorklet.connectedTo.length === 0);
  netEqWorklet.connect(netEqCtx.destination);
  check('re-connecting after disconnect re-tees cleanly', netEqWorklet.connectedTo.length === 2);

  // Closing contexts clears them from fallback list
  netEqCtx.close();
  suspendedCtx.close();
  check('closed AudioContexts are pruned from fallback', collectGmeetFallbackStreams().source === 'none');
}

// 3. Passive RTCPeerConnection observer + muted pump in createGmeetCapture
{
  const pc = new (g.RTCPeerConnection as any)();
  const track = new FakeTrack('remote-audio-1', 'audio');
  pc.emitTrack(track);
  // Video track must be ignored
  pc.emitTrack(new FakeTrack('remote-video-1', 'video'));

  const fb = collectGmeetFallbackStreams();
  check('passive RTC observer captures live remote audio track without injecting DOM elements',
    fb.source === 'rtc' && fb.streams.length === 1 && createdAudioEls.length === 0);

  const probes: any[] = [];
  const cap = createGmeetCapture({
    onAudio: () => {},
    onProbe: (p) => probes.push(p),
    findRetries: 1,
    findDelayMs: 5,
    rescanMs: 60000,
    log: (m) => logs.push(m),
  });
  await cap.start();
  check('createGmeetCapture activates rtc fallback when DOM is empty', cap.streamCount() === 1);
  check('rtc fallback creates muted tinaSilentPump element (zero speaker doubling)',
    createdAudioEls.length === 1 && createdAudioEls[0].muted === true && createdAudioEls[0].dataset.tinaSilentPump === 'true');
  check('audio-probe callback emitted with rtc source details',
    probes.length === 1 && probes[0].selectedSource === 'rtc' && probes[0].rtcLiveAudioTracks === 1 && probes[0].domEligible === 0);

  cap.stop();
  check('stop() releases muted RTC pump srcObject', createdAudioEls[0].srcObject === null);
  pc.close();
  track.end();
}

// 4. Deep DOM scan (Shadow DOM + same-origin iframe) & Priority 1 precedence
{
  const shadowAudio = new FakeHTMLMediaElement();
  shadowAudio.isConnected = true;
  shadowAudio.srcObject = new FakeMediaStream('shadow-stream-1');
  shadowHost = {
    shadowRoot: {
      querySelectorAll(sel: string) {
        if (sel === 'audio, video') return [shadowAudio];
        return [];
      },
    },
  };
  const iframeAudio = new FakeHTMLMediaElement();
  iframeAudio.isConnected = true;
  iframeAudio.srcObject = new FakeMediaStream('iframe-stream-1');
  sameOriginIframe = {
    tagName: 'IFRAME',
    contentWindow: { document: {} },
    contentDocument: {
      querySelectorAll(sel: string) {
        if (sel === 'audio, video') return [iframeAudio];
        return [];
      },
    },
  };

  const dom = collectDomAudioElements();
  check('deep DOM scan discovers Shadow DOM and same-origin iframe audio elements',
    dom.eligible.length === 2 && dom.shadowOrIframeCount === 2,
    `eligible=${dom.eligible.length} shadowOrIframe=${dom.shadowOrIframeCount}`);

  // Even if a WebAudio context is running, Priority 1 native DOM wins and does not emit fallback probe
  const pageCtx = new FakeAudioContext();
  new FakeAudioNode(pageCtx).connect(pageCtx.destination);
  const probes: any[] = [];
  const cap = createGmeetCapture({
    onAudio: () => {},
    onProbe: (p) => probes.push(p),
    findRetries: 2,
    findDelayMs: 5,
    rescanMs: 60000,
  });
  await cap.start();
  check('native DOM elements take Priority 1 over WebAudio fallback', cap.streamCount() === 2 && probes.length === 0);
  cap.stop();
  pageCtx.close();

  const probe = inspectGmeetAudioSources('dom', 2);
  check('inspectGmeetAudioSources reports hookInstalled and shadow/iframe counts',
    probe.hookInstalled === true && probe.domTotal === 2 && probe.domShadowOrIframe === 2);
  shadowHost = null;
  sameOriginIframe = null;
}

// 5. P0 #1 Regression: DOM promotion after chime WebAudio latch + no tier shadowing on late joiners
{
  // 5a: Bot joins before participants; join chime creates a running WebAudio context → latches webaudio.
  // Once a real DOM <audio> mounts, rescan must tear down the fallback and promote atomically to DOM.
  domMedia = [];
  const chimeCtx = new FakeAudioContext();
  new FakeAudioNode(chimeCtx).connect(chimeCtx.destination);
  const probes: any[] = [];
  const cap = createGmeetCapture({
    onAudio: () => {},
    onProbe: (p) => probes.push(p),
    findRetries: 1,
    findDelayMs: 5,
    rescanMs: 15,
  });
  await cap.start();
  check('empty-room chime latches webaudio initially',
    cap.streamCount() === 1 && probes.at(-1)?.selectedSource === 'webaudio');

  // Human joins and Meet mounts a real DOM <audio> element.
  const humanAudio = new FakeHTMLMediaElement();
  humanAudio.isConnected = true;
  humanAudio.srcObject = new FakeMediaStream('human-dom-1');
  domMedia = [humanAudio];
  await new Promise((r) => setTimeout(r, 35));
  check('rescan promotes from webaudio fallback to native DOM without double-capturing',
    cap.streamCount() === 1 && probes.at(-1)?.selectedSource === 'dom',
    `count=${cap.streamCount()} source=${probes.at(-1)?.selectedSource}`);
  cap.stop();
  domMedia = [];
  chimeCtx.close();

  // 5b: Anchored on rtc with track 1; later a chime enters webaudio (higher tier) AND track 2 joins rtc.
  // Rescan must query the anchored rtc tier directly and discover track 2 instead of being shadowed.
  const pc = new (g.RTCPeerConnection as any)();
  const t1 = new FakeTrack('rtc-late-1', 'audio');
  pc.emitTrack(t1);
  const capRtc = createGmeetCapture({
    onAudio: () => {},
    findRetries: 1,
    findDelayMs: 5,
    rescanMs: 15,
  });
  await capRtc.start();
  check('rtc anchor starts with 1 stream', capRtc.streamCount() === 1);

  const shadowChimeCtx = new FakeAudioContext();
  new FakeAudioNode(shadowChimeCtx).connect(shadowChimeCtx.destination);
  const t2 = new FakeTrack('rtc-late-2', 'audio');
  pc.emitTrack(t2);
  await new Promise((r) => setTimeout(r, 35));
  check('higher-priority webaudio chime does not shadow late-joining rtc track 2',
    capRtc.streamCount() === 2, `count=${capRtc.streamCount()}`);
  capRtc.stop();
  shadowChimeCtx.close();
  pc.close();
  t1.end();
  t2.end();
}

// 6. P1.1 Regressions: multi-output AudioNode tee + multi-track shared RTCPeerConnection stream
{
  // 6a: Multi-output AudioNode connects output 0 and output 1 to ctx.destination → BOTH outputs tee cleanly,
  //     and disconnecting output 0 removes only output 0 while preserving output 1.
  const multiCtx = new FakeAudioContext();
  const splitter = new FakeAudioNode(multiCtx);
  splitter.connect(multiCtx.destination, 0);
  splitter.connect(multiCtx.destination, 1);
  const teeEdges = () => splitter.connectedEdges.filter((e) => e.target !== multiCtx.destination);
  check('P1.1: multi-output AudioNode tees both output 0 and output 1',
    teeEdges().length === 2 && teeEdges().some((e) => e.output === 0) && teeEdges().some((e) => e.output === 1),
    JSON.stringify(teeEdges()));
  // Re-connecting output 1 must NOT duplicate tee edge.
  splitter.connect(multiCtx.destination, 1);
  check('P1.1: duplicate output 1 connect does not double-tee', teeEdges().length === 2);
  // Disconnecting output 0 detaches only output 0; output 1 stays teed and output 0 can reconnect.
  splitter.disconnect(multiCtx.destination, 0);
  check('P1.1: disconnect(dest, 0) removes only output 0 tee edge',
    teeEdges().length === 1 && teeEdges()[0].output === 1, JSON.stringify(teeEdges()));
  splitter.connect(multiCtx.destination, 0);
  check('P1.1: reconnecting output 0 re-tees cleanly', teeEdges().length === 2);
  // Numeric overload disconnect(1) detaches output 1 too.
  splitter.disconnect(1);
  check('P1.1: disconnect(outputIdx) removes that output tee edge',
    teeEdges().length === 1 && teeEdges()[0].output === 0, JSON.stringify(teeEdges()));
  multiCtx.close();

  // 6b: Two remote RTC audio tracks sharing the SAME event.streams[0] are isolated so track 2 is never dropped.
  const pcMulti = new (g.RTCPeerConnection as any)();
  const mt1 = new FakeTrack('shared-trk-1', 'audio');
  const mt2 = new FakeTrack('shared-trk-2', 'audio');
  const sharedStream = new FakeMediaStream('shared-rtc-stream', [mt1, mt2]);
  pcMulti.emitTrack(mt1, sharedStream);
  pcMulti.emitTrack(mt2, sharedStream);
  const fbShared = collectGmeetFallbackStreams();
  check('P1.1: two RTC audio tracks sharing event.streams[0] both survive as distinct streams',
    fbShared.source === 'rtc' && fbShared.streams.length === 2
      && fbShared.streams[0].id !== fbShared.streams[1].id
      && fbShared.streams[0].getAudioTracks()[0].id === 'shared-trk-1'
      && fbShared.streams[1].getAudioTracks()[0].id === 'shared-trk-2',
    `source=${fbShared.source} n=${fbShared.streams.length}`);
  pcMulti.close();
  mt1.end();
  mt2.end();
}

// 7. Meeting 94 P0 Regression: instant webaudio → dom promotion via hook events + fast 250ms fallback timer
{
  // 7a: Instant promotion on srcObject assignment even with rescanMs=60000 & fallbackRescanMs=60000 (no timer tick!)
  domMedia = [];
  const waCtx = new FakeAudioContext();
  new FakeAudioNode(waCtx).connect(waCtx.destination);
  const probes: any[] = [];
  const capInstant = createGmeetCapture({
    onAudio: () => {},
    onProbe: (p) => probes.push(p),
    findRetries: 1,
    findDelayMs: 5,
    rescanMs: 60000,
    fallbackRescanMs: 60000,
  });
  await capInstant.start();
  check('M94-P0 (7a): starts on webaudio fallback', capInstant.streamCount() === 1 && probes.at(-1)?.selectedSource === 'webaudio');

  const domAudio = new FakeHTMLMediaElement();
  domAudio.isConnected = true;
  domMedia = [domAudio];
  domAudio.srcObject = new FakeMediaStream('m94-dom-instant');
  await new Promise((r) => queueMicrotask(() => r(undefined)));
  check('M94-P0 (7a): promotes webaudio → dom immediately on srcObject without waiting for 15s rescan',
    capInstant.streamCount() === 1 && probes.at(-1)?.selectedSource === 'dom',
    `count=${capInstant.streamCount()} source=${probes.at(-1)?.selectedSource}`);

  // 7d: Late joiner #2 mounts DOM <audio> while already on DOM (rescanMs=60000) → connects immediately!
  const domAudio2 = new FakeHTMLMediaElement();
  domAudio2.isConnected = true;
  domMedia = [domAudio, domAudio2];
  domAudio2.srcObject = new FakeMediaStream('m94-dom-late-2');
  await new Promise((r) => queueMicrotask(() => r(undefined)));
  check('M94-P0 (7d): late DOM participant connects immediately on srcObject without waiting 15s',
    capInstant.streamCount() === 2, `count=${capInstant.streamCount()}`);

  capInstant.stop();
  domMedia = [];
  waCtx.close();

  // 7b: Meet assigns srcObject while paused=true, then calls play() later → promotes on 'play' event!
  const waCtx2 = new FakeAudioContext();
  new FakeAudioNode(waCtx2).connect(waCtx2.destination);
  const probes2: any[] = [];
  const capPlay = createGmeetCapture({
    onAudio: () => {},
    onProbe: (p) => probes2.push(p),
    findRetries: 1,
    findDelayMs: 5,
    rescanMs: 60000,
    fallbackRescanMs: 60000,
  });
  await capPlay.start();
  const pausedEl = new FakeHTMLMediaElement();
  pausedEl.isConnected = true;
  pausedEl.paused = true;
  domMedia = [pausedEl];
  pausedEl.srcObject = new FakeMediaStream('m94-dom-play-later');
  await new Promise((r) => queueMicrotask(() => r(undefined)));
  check('M94-P0 (7b): paused DOM element does not prematurely promote away from webaudio',
    probes2.at(-1)?.selectedSource === 'webaudio', `source=${probes2.at(-1)?.selectedSource}`);

  await pausedEl.play();
  await new Promise((r) => queueMicrotask(() => r(undefined)));
  check('M94-P0 (7b): play() on DOM element triggers instant webaudio → dom promotion',
    capPlay.streamCount() === 1 && probes2.at(-1)?.selectedSource === 'dom',
    `count=${capPlay.streamCount()} source=${probes2.at(-1)?.selectedSource}`);
  capPlay.stop();
  domMedia = [];
  waCtx2.close();

  // 7c: Adaptive timer cadence — 250ms while on fallback, slows to 15000ms upon promotion to DOM; stop() unsubscribes!
  const origSetInterval = g.setInterval;
  const origClearInterval = g.clearInterval;
  const scheduledMs: number[] = [];
  let clearedCount = 0;
  g.setInterval = (_fn: () => void, ms?: number) => { scheduledMs.push(ms ?? 0); return scheduledMs.length; };
  g.clearInterval = () => { clearedCount++; };
  const waCtx3 = new FakeAudioContext();
  new FakeAudioNode(waCtx3).connect(waCtx3.destination);
  const capCadence = createGmeetCapture({ onAudio: () => {}, findRetries: 1, findDelayMs: 1 });
  try {
    await capCadence.start();
    const afterStartMs = [...scheduledMs];
    const promoEl = new FakeHTMLMediaElement();
    promoEl.isConnected = true;
    domMedia = [promoEl];
    promoEl.srcObject = new FakeMediaStream('m94-dom-cadence');
    await new Promise((r) => queueMicrotask(() => r(undefined)));
    check('M94-P0 (7c): fallback starts at 250ms poll and adapts to 15000ms after DOM promotion',
      afterStartMs.length === 1 && afterStartMs[0] === 250
        && scheduledMs.length === 2 && scheduledMs[1] === 15000 && clearedCount >= 1,
      `scheduled=${JSON.stringify(scheduledMs)} cleared=${clearedCount}`);
  } finally {
    capCadence.stop();
    domMedia = [];
    waCtx3.close();
    g.setInterval = origSetInterval;
    g.clearInterval = origClearInterval;
  }
  const remainingListeners = (g.__tinaGmeetAudioHook?.listeners?.size ?? -1);
  check('M94-P0 (7e): stop() unsubscribes all hook media-change listeners (zero leaks)',
    remainingListeners === 0, `listeners=${remainingListeners}`);
}

if (failed) {
  console.error(`\n❌ gmeet-audio-hook: ${failed} checks FAILED.`);
  process.exit(1);
}
console.log('\n✅ gmeet-audio-hook: all probe + fallback checks passed.');
