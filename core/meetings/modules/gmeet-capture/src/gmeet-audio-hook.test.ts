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

class FakeMediaStream {
  constructor(public id: string, private tracks: FakeTrack[] = [new FakeTrack(`trk-${id}`)]) {}
  getAudioTracks() { return this.tracks.filter((t) => t.kind === 'audio'); }
  getVideoTracks() { return this.tracks.filter((t) => t.kind === 'video'); }
  getTracks() { return this.tracks; }
}

class FakeHTMLMediaElement {
  private _src: any = null;
  paused = false;
  muted = false;
  autoplay = false;
  readyState = 4;
  tagName = 'AUDIO';
  isConnected = false;
  dataset: Record<string, string> = {};
  play() { return Promise.resolve(); }
  pause() { this.paused = true; }
  get srcObject() { return this._src; }
  set srcObject(v: any) { this._src = v; }
}

class FakeAudioNode {
  connectedTo: any[] = [];
  constructor(public context: any) {}
  connect(target: any) {
    this.connectedTo.push(target);
    return target;
  }
  disconnect(target?: any) {
    if (target === undefined) this.connectedTo = [];
    else this.connectedTo = this.connectedTo.filter((t) => t !== target);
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

if (failed) {
  console.error(`\n❌ gmeet-audio-hook: ${failed} checks FAILED.`);
  process.exit(1);
}
console.log('\n✅ gmeet-audio-hook: all probe + fallback checks passed.');
