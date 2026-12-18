/**
 * Google Meet document-start audio probe + passive fallback hook.
 *
 * Pure browser code (no Node, no Playwright). Installed pre-navigation for Google Meet
 * via `context.addInitScript` (after `window.TinaBrowserUtils` loads).
 *
 * Why this exists:
 *  Classic Google Meet (e.g. Chromium 141) attaches 3 `<audio>` elements directly to
 *  `document` with live WebRTC `MediaStream`s in `el.srcObject`. Newer Chromium / Meet
 *  bundles (observed on Chromium 160 with `loadNetEqWrapper.O.wasm`) can play remote audio
 *  into Chromium's audio sink WITHOUT placing any audio-bearing `<audio>`/`<video>` in
 *  `document` — e.g. via detached `new Audio()`, Web Audio (`AudioWorkletNode` →
 *  `AudioContext.destination`), Shadow DOM / iframes, or `RTCPeerConnection` tracks.
 *
 * Design invariants:
 *  1. Strictly passive & non-destructive: every wrapped native API executes the original
 *     method first and returns its exact result; hook logic runs in `try/catch`.
 *  2. Zero speaker audio doubling: never injects unmuted `<audio>` elements.
 *  3. Zero feedback loops: ignores any `AudioContext` marked `__tinaInternalAudioCtx = true`
 *     and any media element marked `data-tina-injected="true"`.
 *  4. Native DOM `<audio, video>` remains Priority 1 — fallback streams are only consumed
 *     when DOM scanning finds 0 audio-bearing elements.
 */

export interface GmeetAudioHookOptions {
  log?: (msg: string) => void;
}

export interface DomMediaSummary {
  tag: string;
  paused: boolean;
  muted: boolean;
  readyState: number;
  hasSrcObject: boolean;
  isMediaStream: boolean;
  audioTracks: number;
  liveAudioTracks: number;
  videoTracks: number;
  inShadow: boolean;
  inIframe: boolean;
  injected: boolean;
}

export interface GmeetAudioProbe {
  hookInstalled: boolean;
  domTotal: number;
  domEligible: number;
  domShadowOrIframe: number;
  domSample: DomMediaSummary[];
  detachedCount: number;
  detachedLiveStreams: number;
  webAudioContexts: number;
  webAudioRunning: number;
  webAudioTotalConnects: number;
  webAudioSample: Array<{ state: string; sampleRate: number; connects: number; streamId: string }>;
  rtcPeerConnections: number;
  rtcAudioTracks: number;
  rtcLiveAudioTracks: number;
  selectedSource: GmeetAudioSourceKind;
  selectedStreams: number;
}

export type GmeetAudioSourceKind = 'dom' | 'detached' | 'webaudio' | 'rtc' | 'none';

export interface GmeetFallbackResult {
  source: Exclude<GmeetAudioSourceKind, 'dom'>;
  streams: MediaStream[];
}

interface DetachedEntry {
  el: any;
  stream: MediaStream;
  seenAt: number;
}

interface WebAudioEntry {
  ctx: any;
  dest: MediaStreamAudioDestinationNode;
  stream: MediaStream;
  connectedNodes: WeakMap<object, Set<number>>;
  connectCount: number;
  createdAt: number;
}

interface RtcTrackEntry {
  trackId: string;
  track: MediaStreamTrack;
  stream: MediaStream;
  seenAt: number;
}

interface GmeetHookRegistry {
  installed: boolean;
  detached: Map<object, DetachedEntry>;
  webAudioByCtx: WeakMap<object, WebAudioEntry>;
  webAudioList: WebAudioEntry[];
  rtcPeerConnections: Set<any>;
  rtcTracks: Map<string, RtcTrackEntry>;
  listeners: Set<() => void>;
  onMediaChange: (cb: () => void) => () => void;
  getFallbackStreams: () => MediaStream[];
  inspect: (selectedSource?: GmeetAudioSourceKind, selectedStreams?: number) => GmeetAudioProbe;
}

const HOOK_KEY = '__tinaGmeetAudioHook';
const MAX_DOM_NODES_WALKED = 4000;
const MAX_PROBE_SAMPLES = 8;

function isLiveAudioTrack(t: any): boolean {
  return Boolean(t && (t.kind === undefined || t.kind === 'audio') && t.readyState !== 'ended');
}

function isAudioMediaStream(val: any): val is MediaStream {
  return Boolean(
    val
    && typeof val === 'object'
    && typeof val.getAudioTracks === 'function'
    && (typeof MediaStream !== 'function' || val instanceof MediaStream || typeof val.id === 'string'),
  );
}

function hasLiveAudioTracks(stream: any): boolean {
  if (!isAudioMediaStream(stream)) return false;
  try {
    const tracks = stream.getAudioTracks();
    return Array.isArray(tracks) && tracks.some(isLiveAudioTrack);
  } catch {
    return false;
  }
}

function getAllWindows(): Window[] {
  const wins: Window[] = [];
  if (typeof window === 'undefined') return wins;
  wins.push(window);
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return wins;
  try {
    const iframes = Array.from(document.querySelectorAll('iframe'));
    for (const iframe of iframes) {
      try {
        if (String((iframe as any)?.tagName || '').toUpperCase() !== 'IFRAME') continue;
        const cw = (iframe as HTMLIFrameElement).contentWindow;
        if (cw && cw !== window && !wins.includes(cw)) {
          // Accessing document verifies same-origin without throwing later.
          void cw.document;
          wins.push(cw);
        }
      } catch {
        // Cross-origin iframe — skip safely.
      }
    }
  } catch { /* ignore */ }
  return wins;
}

/**
 * Scan the main document, open Shadow DOM roots, and accessible same-origin iframes
 * for all `<audio>` and `<video>` elements, plus a filtered list of live unpaused
 * audio-bearing native elements (excluding TINA's own injected elements).
 */
export function collectDomAudioElements(): {
  eligible: HTMLMediaElement[];
  totalCount: number;
  allSummaries: DomMediaSummary[];
  shadowOrIframeCount: number;
} {
  const eligible: HTMLMediaElement[] = [];
  const allSummaries: DomMediaSummary[] = [];
  let shadowOrIframeCount = 0;

  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return { eligible, totalCount: 0, allSummaries, shadowOrIframeCount };
  }

  const seenEls = new Set<any>();

  const inspectEl = (el: any, inShadow: boolean, inIframe: boolean) => {
    if (!el || seenEls.has(el)) return;
    seenEls.add(el);
    if (inShadow || inIframe) shadowOrIframeCount++;
    const injected = Boolean(el.dataset?.tinaInjected === 'true' || el.dataset?.tinaSilentPump === 'true');
    const srcObj = el.srcObject;
    const isMs = isAudioMediaStream(srcObj);
    let audioTracks = 0;
    let liveAudioTracks = 0;
    let videoTracks = 0;
    if (isMs) {
      try {
        const aTracks = srcObj.getAudioTracks();
        audioTracks = aTracks.length;
        liveAudioTracks = aTracks.filter(isLiveAudioTrack).length;
        videoTracks = typeof srcObj.getVideoTracks === 'function' ? srcObj.getVideoTracks().length : 0;
      } catch { /* ignore */ }
    }
    if (allSummaries.length < MAX_PROBE_SAMPLES) {
      allSummaries.push({
        tag: String(el.tagName || el.nodeName || '').toLowerCase(),
        paused: Boolean(el.paused),
        muted: Boolean(el.muted),
        readyState: typeof el.readyState === 'number' ? el.readyState : -1,
        hasSrcObject: srcObj !== null && srcObj !== undefined,
        isMediaStream: isMs,
        audioTracks,
        liveAudioTracks,
        videoTracks,
        inShadow,
        inIframe,
        injected,
      });
    }
    if (!injected && !el.paused && isMs && liveAudioTracks > 0) {
      eligible.push(el as HTMLMediaElement);
    }
  };

  const scanRoot = (root: Document | ShadowRoot, inShadow: boolean, inIframe: boolean, budget: { left: number }) => {
    try {
      const media = Array.from(root.querySelectorAll('audio, video'));
      for (const el of media) inspectEl(el, inShadow, inIframe);
    } catch { /* ignore */ }

    if (budget.left <= 0) return;
    try {
      const all = root.querySelectorAll('*');
      const len = Math.min(all.length, budget.left);
      for (let i = 0; i < len; i++) {
        budget.left--;
        const node = all[i] as any;
        if (node && node.shadowRoot) {
          scanRoot(node.shadowRoot, true, inIframe, budget);
        }
      }
    } catch { /* ignore */ }
  };

  const budget = { left: MAX_DOM_NODES_WALKED };
  scanRoot(document, false, false, budget);

  // Also scan accessible same-origin iframes.
  try {
    const iframes = Array.from(document.querySelectorAll('iframe'));
    for (const iframe of iframes) {
      try {
        if (String((iframe as any)?.tagName || '').toUpperCase() !== 'IFRAME') continue;
        const doc = (iframe as HTMLIFrameElement).contentDocument;
        if (doc && doc !== document) {
          scanRoot(doc, false, true, budget);
        }
      } catch {
        // Cross-origin iframe.
      }
    }
  } catch { /* ignore */ }

  return { eligible, totalCount: seenEls.size, allSummaries, shadowOrIframeCount };
}

function getRegistries(): GmeetHookRegistry[] {
  const regs: GmeetHookRegistry[] = [];
  const seen = new Set<GmeetHookRegistry>();
  const addFrom = (target: any) => {
    const r = target?.[HOOK_KEY] as GmeetHookRegistry | undefined;
    if (r && r.installed && !seen.has(r)) {
      seen.add(r);
      regs.push(r);
    }
  };
  addFrom(globalThis);
  for (const w of getAllWindows()) addFrom(w);
  return regs;
}

function collectDetachedLiveStreams(regs: GmeetHookRegistry[]): MediaStream[] {
  const unpaused: MediaStream[] = [];
  const paused: MediaStream[] = [];
  const seenIds = new Set<string>();
  for (const reg of regs) {
    for (const [el, entry] of Array.from(reg.detached.entries())) {
      const current = (el as any)?.srcObject;
      if (current !== entry.stream) {
        reg.detached.delete(el);
        continue;
      }
      if (!hasLiveAudioTracks(entry.stream)) continue;
      // Skip elements already actively connected + playing in DOM (handled by Priority 1 DOM scan).
      if ((el as any)?.isConnected === true && !(el as any)?.paused) continue;
      const id = entry.stream.id || `detached-${unpaused.length + paused.length}`;
      if (!seenIds.has(id)) {
        seenIds.add(id);
        if ((el as any)?.paused) paused.push(entry.stream);
        else unpaused.push(entry.stream);
      }
    }
  }
  return unpaused.length > 0 ? unpaused : paused;
}

function collectWebAudioDestStreams(regs: GmeetHookRegistry[]): {
  streams: MediaStream[];
  totalContexts: number;
  runningContexts: number;
  totalConnects: number;
  sample: Array<{ state: string; sampleRate: number; connects: number; streamId: string }>;
} {
  const running: WebAudioEntry[] = [];
  const other: WebAudioEntry[] = [];
  let totalContexts = 0;
  let runningContexts = 0;
  let totalConnects = 0;
  const sample: Array<{ state: string; sampleRate: number; connects: number; streamId: string }> = [];

  for (const reg of regs) {
    // Prune closed contexts.
    reg.webAudioList = reg.webAudioList.filter((e) => e.ctx && e.ctx.state !== 'closed');
    for (const entry of reg.webAudioList) {
      totalContexts++;
      totalConnects += entry.connectCount;
      const state = String(entry.ctx.state || 'unknown');
      if (state === 'running') {
        runningContexts++;
        running.push(entry);
      } else {
        other.push(entry);
      }
      if (sample.length < MAX_PROBE_SAMPLES) {
        sample.push({
          state,
          sampleRate: typeof entry.ctx.sampleRate === 'number' ? entry.ctx.sampleRate : 0,
          connects: entry.connectCount,
          streamId: String(entry.stream?.id || '').slice(0, 12),
        });
      }
    }
  }

  const ordered = running.length > 0 ? running : other;
  const streams: MediaStream[] = [];
  const seenIds = new Set<string>();
  for (const entry of ordered) {
    if (!hasLiveAudioTracks(entry.stream)) continue;
    const id = entry.stream.id || `webaudio-${streams.length}`;
    if (!seenIds.has(id)) {
      seenIds.add(id);
      streams.push(entry.stream);
    }
  }

  return { streams, totalContexts, runningContexts, totalConnects, sample };
}

function collectRtcAudioStreams(regs: GmeetHookRegistry[]): {
  streams: MediaStream[];
  pcCount: number;
  totalTracks: number;
  liveTracks: number;
} {
  let pcCount = 0;
  let totalTracks = 0;
  let liveTracks = 0;
  const streams: MediaStream[] = [];
  const seenTrackIds = new Set<string>();
  const seenStreamIds = new Set<string>();

  for (const reg of regs) {
    // Also sweep getReceivers() on open PCs in case a receiver arrived without firing our listener.
    for (const pc of Array.from(reg.rtcPeerConnections)) {
      if (pc?.connectionState === 'closed' || pc?.signalingState === 'closed') {
        reg.rtcPeerConnections.delete(pc);
        continue;
      }
      pcCount++;
      try {
        const receivers = typeof pc.getReceivers === 'function' ? pc.getReceivers() : [];
        for (const r of receivers) {
          const track = r?.track;
          if (track && track.kind === 'audio' && !reg.rtcTracks.has(track.id)) {
            if (typeof MediaStream === 'function') {
              reg.rtcTracks.set(track.id, {
                trackId: track.id,
                track,
                stream: new MediaStream([track]),
                seenAt: Date.now(),
              });
            }
          }
        }
      } catch { /* ignore */ }
    }

    for (const [trackId, entry] of Array.from(reg.rtcTracks.entries())) {
      totalTracks++;
      if (!isLiveAudioTrack(entry.track)) {
        if (entry.track?.readyState === 'ended') reg.rtcTracks.delete(trackId);
        continue;
      }
      liveTracks++;
      if (seenTrackIds.has(trackId)) continue;
      seenTrackIds.add(trackId);
      const s = entry.stream;
      const sid = s?.id || `rtc-${trackId}`;
      if (s && !seenStreamIds.has(sid)) {
        seenStreamIds.add(sid);
        streams.push(s);
      }
    }
  }

  return { streams, pcCount, totalTracks, liveTracks };
}

/**
 * Collect fallback streams for ONE specific anchored fallback tier so a higher-priority tier
 * becoming non-empty later (e.g. a join chime in `webaudio` or a paused `<video>` in `detached`)
 * can never shadow newly arriving late-joiner streams on the anchored tier.
 */
export function collectGmeetFallbackStreamsFor(
  source: Exclude<GmeetAudioSourceKind, 'dom' | 'none'>,
): MediaStream[] {
  const regs = getRegistries();
  if (regs.length === 0) return [];
  if (source === 'detached') return collectDetachedLiveStreams(regs);
  if (source === 'webaudio') return collectWebAudioDestStreams(regs).streams;
  if (source === 'rtc') return collectRtcAudioStreams(regs).streams;
  return [];
}

/**
 * Select the best non-DOM fallback audio streams in strict priority order:
 *   1. `detached` — off-DOM `HTMLMediaElement.srcObject` assignments (`new Audio()`).
 *   2. `webaudio` — page `AudioContext.destination` tees (catches WASM NetEq / AudioWorklet).
 *   3. `rtc`      — passive `RTCPeerConnection` remote audio tracks.
 */
export function collectGmeetFallbackStreams(): GmeetFallbackResult {
  const regs = getRegistries();
  if (regs.length === 0) return { source: 'none', streams: [] };

  const detached = collectDetachedLiveStreams(regs);
  if (detached.length > 0) return { source: 'detached', streams: detached };

  const webAudio = collectWebAudioDestStreams(regs);
  if (webAudio.streams.length > 0) return { source: 'webaudio', streams: webAudio.streams };

  const rtc = collectRtcAudioStreams(regs);
  if (rtc.streams.length > 0) return { source: 'rtc', streams: rtc.streams };

  return { source: 'none', streams: [] };
}

/**
 * Produce a complete structured diagnostic snapshot of every potential audio source
 * visible in the Google Meet page (DOM/Shadow/iframe, detached media, WebAudio, WebRTC).
 */
export function inspectGmeetAudioSources(
  selectedSource: GmeetAudioSourceKind = 'none',
  selectedStreams = 0,
): GmeetAudioProbe {
  const dom = collectDomAudioElements();
  const regs = getRegistries();
  const detachedCount = regs.reduce((acc, r) => acc + r.detached.size, 0);
  const detachedStreams = collectDetachedLiveStreams(regs);
  const webAudio = collectWebAudioDestStreams(regs);
  const rtc = collectRtcAudioStreams(regs);

  return {
    hookInstalled: regs.length > 0,
    domTotal: dom.totalCount,
    domEligible: dom.eligible.length,
    domShadowOrIframe: dom.shadowOrIframeCount,
    domSample: dom.allSummaries,
    detachedCount,
    detachedLiveStreams: detachedStreams.length,
    webAudioContexts: webAudio.totalContexts,
    webAudioRunning: webAudio.runningContexts,
    webAudioTotalConnects: webAudio.totalConnects,
    webAudioSample: webAudio.sample,
    rtcPeerConnections: rtc.pcCount,
    rtcAudioTracks: rtc.totalTracks,
    rtcLiveAudioTracks: rtc.liveTracks,
    selectedSource,
    selectedStreams,
  };
}

/**
 * Subscribe to passive media-element / audio-graph transition notifications from installed
 * Google Meet audio hooks (e.g. a new DOM `<audio>` receiving `srcObject` or starting playback,
 * or WebAudio disconnecting so capture/recording can promote `webaudio → dom` immediately).
 */
export function subscribeGmeetAudioChange(cb: () => void): () => void {
  const unsubs: Array<() => void> = [];
  for (const reg of getRegistries()) {
    if (typeof reg.onMediaChange === 'function') {
      unsubs.push(reg.onMediaChange(cb));
    }
  }
  return () => {
    for (const unsub of unsubs.splice(0)) {
      try { unsub(); } catch { /* ignore */ }
    }
  };
}

/**
 * Install the passive Google Meet audio probe + fallback hooks (idempotent).
 * Must run at document-start BEFORE Google Meet creates its AudioContexts,
 * HTMLMediaElements, or RTCPeerConnections.
 */
export function installGmeetAudioHook(opts: GmeetAudioHookOptions = {}): boolean {
  const g = (typeof window !== 'undefined' ? window : globalThis) as any;
  const log = (m: string) => {
    try { (opts.log || g.logBot || (() => {}))(m); } catch { /* ignore */ }
  };

  if (g[HOOK_KEY]?.installed) return false;

  const listeners = new Set<() => void>();
  let notifyQueued = false;
  const scheduleMicrotask = typeof queueMicrotask === 'function'
    ? queueMicrotask
    : (fn: () => void) => { void Promise.resolve().then(fn); };
  const scheduleNotify = () => {
    if (notifyQueued || listeners.size === 0) return;
    notifyQueued = true;
    scheduleMicrotask(() => {
      notifyQueued = false;
      for (const cb of Array.from(listeners)) {
        try { cb(); } catch { /* passive hook: listener failure must never break page */ }
      }
    });
  };
  const watchedPlayElements = new WeakSet<object>();
  const watchedStreams = new WeakSet<object>();

  const registry: GmeetHookRegistry = {
    installed: true,
    detached: new Map(),
    webAudioByCtx: new WeakMap(),
    webAudioList: [],
    rtcPeerConnections: new Set(),
    rtcTracks: new Map(),
    listeners,
    onMediaChange: (cb: () => void) => {
      if (typeof cb !== 'function') return () => {};
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    getFallbackStreams: () => collectGmeetFallbackStreams().streams,
    inspect: (selectedSource, selectedStreams) => inspectGmeetAudioSources(selectedSource, selectedStreams),
  };
  g[HOOK_KEY] = registry;
  if (typeof globalThis !== 'undefined' && globalThis !== g) {
    (globalThis as any)[HOOK_KEY] = registry;
  }

  const installedParts: string[] = [];

  // 1) HTMLMediaElement.prototype.srcObject observer (catches detached `new Audio()`).
  try {
    const proto = g.HTMLMediaElement?.prototype;
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'srcObject') : undefined;
    if (proto && desc && typeof desc.set === 'function' && desc.configurable) {
      const origGet = desc.get;
      const origSet = desc.set;
      Object.defineProperty(proto, 'srcObject', {
        configurable: true,
        enumerable: desc.enumerable ?? true,
        get(this: any) {
          return origGet ? origGet.call(this) : undefined;
        },
        set(this: any, value: any) {
          const res = origSet.call(this, value);
          try {
            if (!this?.dataset?.tinaInjected && !this?.dataset?.tinaSilentPump) {
              if (isAudioMediaStream(value)) {
                registry.detached.set(this, { el: this, stream: value, seenAt: Date.now() });
                if (typeof this.addEventListener === 'function' && !watchedPlayElements.has(this)) {
                  watchedPlayElements.add(this);
                  const onPlay = () => {
                    try {
                      if (!this?.dataset?.tinaInjected && !this?.dataset?.tinaSilentPump
                        && isAudioMediaStream(this?.srcObject) && hasLiveAudioTracks(this.srcObject)) {
                        scheduleNotify();
                      }
                    } catch { /* passive hook */ }
                  };
                  this.addEventListener('play', onPlay);
                  this.addEventListener('playing', onPlay);
                }
                if (typeof value.addEventListener === 'function' && !watchedStreams.has(value)) {
                  watchedStreams.add(value);
                  value.addEventListener('addtrack', (ev: any) => {
                    try {
                      if (!ev?.track || ev.track.kind === 'audio') scheduleNotify();
                    } catch { /* passive hook */ }
                  });
                }
                if (hasLiveAudioTracks(value)) {
                  scheduleNotify();
                }
              } else {
                registry.detached.delete(this);
              }
            }
          } catch { /* never break page srcObject assignment */ }
          return res;
        },
      });
      installedParts.push('srcObject');
    }
  } catch { /* non-fatal */ }

  // 2) AudioNode.prototype.connect / disconnect tee (catches WASM NetEq → AudioContext.destination).
  try {
    const audioNodeProto = g.AudioNode?.prototype;
    if (audioNodeProto && typeof audioNodeProto.connect === 'function') {
      const origConnect = audioNodeProto.connect;
      const origDisconnect = typeof audioNodeProto.disconnect === 'function' ? audioNodeProto.disconnect : null;

      const getOrCreateTee = (ctx: any): WebAudioEntry | null => {
        const existing = registry.webAudioByCtx.get(ctx);
        if (existing) return existing;
        try {
          const dest: MediaStreamAudioDestinationNode = ctx.createMediaStreamDestination();
          const entry: WebAudioEntry = {
            ctx,
            dest,
            stream: dest.stream,
            connectedNodes: new WeakMap(),
            connectCount: 0,
            createdAt: Date.now(),
          };
          registry.webAudioByCtx.set(ctx, entry);
          registry.webAudioList.push(entry);
          if (typeof ctx.addEventListener === 'function') {
            ctx.addEventListener('statechange', () => {
              if (ctx.state === 'closed') {
                registry.webAudioList = registry.webAudioList.filter((e) => e !== entry);
              }
            });
          }
          return entry;
        } catch {
          return null;
        }
      };

      audioNodeProto.connect = function (this: any, target: any, ...rest: any[]) {
        const result = origConnect.apply(this, [target, ...rest]);
        try {
          const ctx = this?.context;
          const OfflineCtx = g.OfflineAudioContext;
          if (
            ctx
            && !ctx.__tinaInternalAudioCtx
            && target
            && target === ctx.destination
            && typeof ctx.createMediaStreamDestination === 'function'
            && (typeof OfflineCtx !== 'function' || !(ctx instanceof OfflineCtx))
          ) {
            const tee = getOrCreateTee(ctx);
            if (tee) {
              const outputIdx = typeof rest[0] === 'number' ? rest[0] : undefined;
              const outKey = outputIdx ?? 0;
              let outputs = tee.connectedNodes.get(this);
              if (!outputs || !outputs.has(outKey)) {
                if (outputIdx !== undefined) origConnect.call(this, tee.dest, outputIdx, 0);
                else origConnect.call(this, tee.dest);
                if (!outputs) {
                  outputs = new Set<number>();
                  tee.connectedNodes.set(this, outputs);
                }
                outputs.add(outKey);
                tee.connectCount++;
              }
            }
          }
        } catch { /* never break page audio graph */ }
        return result;
      };

      if (origDisconnect) {
        audioNodeProto.disconnect = function (this: any, ...args: any[]) {
          const result = origDisconnect.apply(this, args);
          try {
            const ctx = this?.context;
            const tee = ctx && !ctx.__tinaInternalAudioCtx ? registry.webAudioByCtx.get(ctx) : undefined;
            const outputs = tee?.connectedNodes.get(this);
            if (tee && outputs) {
              let detachedAny = false;
              if (args.length === 0) {
                tee.connectedNodes.delete(this);
                detachedAny = true;
              } else if (typeof args[0] === 'number') {
                const outKey = args[0];
                if (outputs.has(outKey)) {
                  try { origDisconnect.call(this, tee.dest, outKey); } catch { /* ignore */ }
                  outputs.delete(outKey);
                  if (outputs.size === 0) tee.connectedNodes.delete(this);
                  detachedAny = true;
                }
              } else if (args[0] === ctx.destination) {
                if (typeof args[1] === 'number') {
                  const outKey = args[1];
                  if (outputs.has(outKey)) {
                    try { origDisconnect.call(this, tee.dest, outKey); } catch { /* ignore */ }
                    outputs.delete(outKey);
                    if (outputs.size === 0) tee.connectedNodes.delete(this);
                    detachedAny = true;
                  }
                } else {
                  try { origDisconnect.call(this, tee.dest); } catch { /* ignore */ }
                  tee.connectedNodes.delete(this);
                  detachedAny = true;
                }
              }
              if (detachedAny) scheduleNotify();
            }
          } catch { /* never break page disconnect */ }
          return result;
        };
      }
      installedParts.push('webAudio');
    }
  } catch { /* non-fatal */ }

  // 3) Passive RTCPeerConnection remote audio observer (no unmuted DOM injection, zero doubling).
  try {
    const OriginalPC = g.RTCPeerConnection;
    if (typeof OriginalPC === 'function' && !g.__tinaRemoteAudioHookInstalled) {
      const handleTrack = (event: any) => {
        try {
          const track = event?.track;
          if (!track || track.kind !== 'audio') return;
          if (registry.rtcTracks.has(track.id)) return;
          const rawStream: MediaStream | undefined = event.streams && event.streams[0];
          const rawAudioTracks = rawStream && typeof rawStream.getAudioTracks === 'function'
            ? rawStream.getAudioTracks()
            : [];
          const streamAlreadyUsed = Boolean(
            rawStream && Array.from(registry.rtcTracks.values()).some(
              (entry) => entry.stream === rawStream || (rawStream.id && entry.stream?.id === rawStream.id),
            ),
          );
          // Isolate each track into its own MediaStream when multiple remote audio tracks share one
          // event.streams[0] so collectRtcAudioStreams and createMediaStreamSource never drop track 2+.
          const needsIsolation = !rawStream || rawAudioTracks.length > 1 || streamAlreadyUsed;
          const stream: MediaStream | undefined = needsIsolation && typeof g.MediaStream === 'function'
            ? new g.MediaStream([track])
            : rawStream;
          if (!stream) return;
          registry.rtcTracks.set(track.id, {
            trackId: track.id,
            track,
            stream,
            seenAt: Date.now(),
          });
          if (typeof track.addEventListener === 'function') {
            track.addEventListener('ended', () => { registry.rtcTracks.delete(track.id); }, { once: true });
          }
        } catch { /* never break page WebRTC */ }
      };

      const WrappedPC = function RTCPeerConnection(this: any, ...args: any[]) {
        const pc: any = Reflect.construct(OriginalPC, args, new.target === WrappedPC ? OriginalPC : new.target);
        try {
          registry.rtcPeerConnections.add(pc);
          if (typeof pc.addEventListener === 'function') {
            pc.addEventListener('track', handleTrack);
            pc.addEventListener('connectionstatechange', () => {
              if (pc.connectionState === 'closed') registry.rtcPeerConnections.delete(pc);
            });
          }
        } catch { /* never break page WebRTC */ }
        return pc;
      } as any;

      WrappedPC.prototype = OriginalPC.prototype;
      Object.setPrototypeOf(WrappedPC, OriginalPC);
      try {
        WrappedPC.toString = () => Function.prototype.toString.call(OriginalPC);
      } catch { /* ignore */ }
      g.RTCPeerConnection = WrappedPC;
      installedParts.push('rtc');
    }
  } catch { /* non-fatal */ }

  log(`[GmeetAudioHook] installed passive observers: ${installedParts.join(', ') || 'none'}`);
  return true;
}
