/**
 * Google Meet per-participant audio capture — THE shared implementation.
 *
 * Pure browser code (no Node, no Playwright). Consumed by BOTH:
 *  - the bot: bundled into browser-utils.global.js; index.ts installs it in-page
 *    and feeds onAudio → __tinaPerSpeakerAudioData (the Playwright bridge).
 *  - the extension: imported by inpage.ts; onAudio → postMessage to the WS.
 *
 * Google Meet renders each participant's audio as a separate <audio>/<video>
 * element whose srcObject is a live MediaStream. This wires each into a
 * dedicated AudioContext → AudioWorklet, resampled to 16 kHz, and delivers
 * per-element PCM chunks via onAudio(index, pcm). It rescans for late joiners /
 * recycled elements and silence-gates each chunk. The track index is stable per
 * stream id (the basis for per-track speaker attribution in gmeet-speakers.ts).
 */

import { createPcmCaptureNode, type PcmTimeline } from './pcm-capture.js';
import {
  collectDomAudioElements,
  collectGmeetFallbackStreams,
  collectGmeetFallbackStreamsFor,
  inspectGmeetAudioSources,
  subscribeGmeetAudioChange,
  type GmeetAudioProbe,
  type GmeetAudioSourceKind,
} from './gmeet-audio-hook.js';

export interface GmeetCaptureOptions {
  includeSilence?:boolean;
  /** One per-element PCM chunk (already 16 kHz). index is the stable track index. */
  onAudio: (index:number,pcm:Float32Array,timeline?:PcmTimeline) => void;
  /** Optional structured audio-source probe callback (invoked when falling back or finding 0 streams). */
  onProbe?: (probe: GmeetAudioProbe) => void;
  log?: (msg: string) => void;
  targetSampleRate?: number;   // default 16000
  bufferSize?: number;         // 1024 (64 ms) or default 4096 (256 ms), at 16 kHz
  silenceThreshold?: number;   // optional legacy peak gate; default uses RMS 0.0001
  rescanMs?: number;           // default 15000 — discover late joiners while anchored on DOM
  fallbackRescanMs?: number;   // default 250 — fast DOM promotion poll while anchored on fallback
  findRetries?: number;        // default 40 (~10 s max wait at 250 ms poll)
  findDelayMs?: number;        // default 250
}

export interface GmeetCapture {
  start(): Promise<void>;
  stop(): void;
  /** Number of currently-connected participant streams. */
  streamCount(): number;
}

export function createGmeetCapture(opts: GmeetCaptureOptions): GmeetCapture {
  const log = opts.log || (() => { /* silent */ });
  const SR = opts.targetSampleRate ?? 16000;
  const SILENCE = opts.silenceThreshold;
  const RESCAN = opts.rescanMs ?? 15000;
  const FALLBACK_RESCAN = Math.max(1, Math.min(RESCAN, opts.fallbackRescanMs ?? 250));
  const FIND_DELAY = opts.findDelayMs ?? 250;
  const FIND_RETRIES = opts.findRetries ?? 40;

  let running = false;
  let runGen = 0;
  let rescanTimer: ReturnType<typeof setInterval> | null = null;
  let rescanIntervalMs: number | null = null;
  let unsubscribeMediaChange: (() => void) | null = null;
  let rescanning = false;
  const connectedStreamIds = new Set<string>();
  const connectedTrackIds = new Set<string>();
  let connectedStreams = new WeakSet<MediaStream>();
  // Share ONE 16 kHz AudioContext across all connected streams (avoids Chromium's concurrent
  // AudioContext cap in large meetings and prevents per-stream AudioContext leaks on track churn).
  let sharedAudioCtx: AudioContext | null = null;
  const streamCleanups = new Map<string, () => void>();
  let nextIndex = 0;
  let activeSource: GmeetAudioSourceKind = 'none';
  let loggedRescanZeroProbe = false;

  function findMediaElements(): HTMLMediaElement[] {
    return collectDomAudioElements().eligible;
  }

  function emitProbe(source: GmeetAudioSourceKind): void {
    try {
      const probe = inspectGmeetAudioSources(source, connectedStreamIds.size);
      log(`audio-probe ${JSON.stringify(probe)}`);
      opts.onProbe?.(probe);
    } catch { /* diagnostics must never break capture */ }
  }

  function ensureSharedAudioContext(): AudioContext {
    if (sharedAudioCtx && sharedAudioCtx.state !== 'closed') {
      return sharedAudioCtx;
    }
    const audioCtx = new AudioContext({ sampleRate: SR });
    (audioCtx as any).__tinaInternalAudioCtx = true;
    sharedAudioCtx = audioCtx;
    // Chrome's autoplay policy can create the context SUSPENDED (no user gesture) → the worklet
    // never runs → zero PCM even while people talk. Resume it explicitly. (L4 capture fix.)
    void audioCtx.resume().then(() => log(`shared ctx.state=${audioCtx.state}`)).catch(() => { /* */ });
    return audioCtx;
  }

  function closeSharedAudioContext(): void {
    const ctx = sharedAudioCtx;
    sharedAudioCtx = null;
    if (ctx && ctx.state !== 'closed') {
      try { ctx.close(); } catch { /* ignore */ }
    }
  }

  function teardownAllStreams(): void {
    for (const cleanup of Array.from(streamCleanups.values())) {
      try { cleanup(); } catch { /* ignore */ }
    }
    streamCleanups.clear();
    connectedStreamIds.clear();
    connectedTrackIds.clear();
    connectedStreams = new WeakSet<MediaStream>();
    closeSharedAudioContext();
    activeSource = 'none';
  }

  function connectStream(stream: MediaStream, index: number, sourceKind: GmeetAudioSourceKind): boolean {
    let pumpEl: HTMLAudioElement | null = null;
    let source: MediaStreamAudioSourceNode | null = null;
    let createdNewCtx = false;
    let audioCtx: AudioContext | null = null;
    try {
      if (!stream || typeof stream.getAudioTracks !== 'function') return false;
      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) return false;
      const liveTracks = audioTracks.filter((t: any) => t && t.readyState !== 'ended');
      if (liveTracks.length === 0) return false;
      const track = liveTracks[0];
      const streamId = stream.id || `stream-${index}`;
      const trackId = track?.id || '';
      if (connectedStreams.has(stream)) return false;
      if (connectedStreamIds.has(streamId)) return false;
      if (sourceKind !== 'webaudio' && trackId && connectedTrackIds.has(trackId)) return false;

      // Chromium bug 933677: a WebRTC remote MediaStream tapped via AudioContext may stay silent
      // unless attached to a playing <audio> element. For the passive `rtc` fallback only, create
      // a muted off-DOM pump element (zero speaker output, marked tinaSilentPump so DOM scans skip it).
      if (sourceKind === 'rtc' && typeof document !== 'undefined' && typeof document.createElement === 'function') {
        try {
          const el = document.createElement('audio');
          el.muted = true;
          el.autoplay = true;
          if (el.dataset) el.dataset.tinaSilentPump = 'true';
          (el as any).srcObject = stream;
          el.play?.().catch(() => { /* best-effort */ });
          pumpEl = el;
        } catch { /* best-effort */ }
      }

      createdNewCtx = !sharedAudioCtx || sharedAudioCtx.state === 'closed';
      audioCtx = ensureSharedAudioContext();
      const boundCtx = audioCtx;
      source = boundCtx.createMediaStreamSource(stream);
      const boundSource = source;
      // AudioWorklet (audio-thread) instead of the deprecated ScriptProcessor,
      // which duplicates/drops buffers under main-thread load — the captured-audio
      // stutter. connectStream is sync, so wire the node when addModule resolves.
      const gen = runGen;
      let streamLive = true;
      let activeWorklet: AudioWorkletNode | null = null;
      let activeProc: ScriptProcessorNode | null = null;
      const isLiveSession = () => running && streamLive && gen === runGen && boundCtx.state !== 'closed';
      const detachNode = (node: AudioWorkletNode) => {
        try { if (node.port) node.port.onmessage = null; } catch { /* */ }
        try { node.disconnect(); } catch { /* */ }
      };
      const releasePump = () => {
        if (!pumpEl) return;
        try { pumpEl.pause?.(); (pumpEl as any).srcObject = null; } catch { /* */ }
        pumpEl = null;
      };
      let removeTrackListener: (() => void) | null = null;
      const teardownStream = () => {
        if (!streamLive) return;
        streamLive = false;
        connectedStreamIds.delete(streamId);
        connectedStreams.delete(stream);
        if (trackId) connectedTrackIds.delete(trackId);
        if (removeTrackListener) {
          try { removeTrackListener(); } catch { /* */ }
          removeTrackListener = null;
        }
        if (streamCleanups.get(streamId) === teardownStream) {
          streamCleanups.delete(streamId);
        }
        if (activeWorklet) {
          detachNode(activeWorklet);
          activeWorklet = null;
        }
        if (activeProc) {
          try { activeProc.onaudioprocess = null; activeProc.disconnect(); } catch { /* */ }
          activeProc = null;
        }
        releasePump();
        try { boundSource.disconnect(); } catch { /* */ }
        if (connectedStreamIds.size === 0) {
          if (sharedAudioCtx === boundCtx) {
            closeSharedAudioContext();
          } else if (boundCtx.state !== 'closed') {
            try { boundCtx.close(); } catch { /* */ }
          }
          if (gen === runGen) {
            activeSource = 'none';
          }
        }
      };
      streamCleanups.set(streamId, teardownStream);
      let seen = 0, emitted = 0; // L4 frame-flow diagnostic
      const handleFrame = (data: Float32Array, timeline?: PcmTimeline) => {
        if (!isLiveSession()) return;
        seen++;
        let maxVal = 0, energy = 0;
        for (let i = 0; i < data.length; i++) { const a = Math.abs(data[i]); if (a > maxVal) maxVal = a; energy += data[i] * data[i]; }
        // Energy only rejects near-zero residue; backend VAD decides whether this is speech.
        const audible = SILENCE === undefined ? Math.sqrt(energy / data.length) >= 0.0001 : maxVal > SILENCE;
        if (audible || opts.includeSilence) { emitted++; if (emitted === 1 || emitted % 100 === 0) log(`stream ${index} AUDIO seen=${seen} emitted=${emitted} max=${maxVal.toFixed(3)}`); opts.onAudio(index,data,timeline); } // worklet already yields a fresh copy
        else if (seen % 250 === 0) log(`stream ${index} silent seen=${seen} emitted=${emitted} max=${maxVal.toFixed(4)} ctx=${boundCtx.state}`);
      };
      const attachFallbackScriptProcessor = (reason: string) => {
        if (!isLiveSession()) return;
        const block = opts.bufferSize ?? 4096;
        log(`stream ${index} AudioWorklet unavailable (${reason}) — falling back to ScriptProcessor(${block})`);
        const proc = boundCtx.createScriptProcessor(block, 1, 1);
        const epochMs = Date.now() - performance.now();
        let nextStartSample = 0;
        proc.onaudioprocess = (e: AudioProcessingEvent) => {
          if (!isLiveSession()) return;
          const input = e.inputBuffer.getChannelData(0);
          const frameMs = (input.length / SR) * 1000;
          const captureMs = epochMs + performance.now() - frameMs;
          const startSample = nextStartSample;
          nextStartSample += input.length;
          handleFrame(new Float32Array(input), { startSample, captureMs });
        };
        try {
          boundSource.connect(proc);
          proc.connect(boundCtx.destination);
        } catch (connectErr) {
          try { proc.onaudioprocess = null; proc.disconnect(); } catch { /* */ }
          throw connectErr;
        }
        activeProc = proc;
      };
      createPcmCaptureNode(boundCtx, handleFrame, undefined, opts.bufferSize).then((node) => {
        if (!isLiveSession()) {
          detachNode(node);
          return;
        }
        try {
          boundSource.connect(node);
          node.connect(boundCtx.destination);
        } catch (connectErr) {
          detachNode(node);
          throw connectErr;
        }
        activeWorklet = node;
      }).catch((err: any) => {
        if (!isLiveSession()) return;
        log(`stream ${index} worklet init failed: ${err?.message ?? String(err)}`);
        try { attachFallbackScriptProcessor(err?.message ?? String(err)); } catch (fbErr: any) {
          teardownStream();
          log(`stream ${index} ScriptProcessor fallback failed: ${fbErr?.message ?? String(fbErr)}`);
        }
      });
      connectedStreamIds.add(streamId);
      connectedStreams.add(stream);
      if (sourceKind !== 'webaudio' && trackId) connectedTrackIds.add(trackId);

      const endedTracks = new Set<any>();
      const maybeTeardownIfNoLiveTracks = () => {
        const currentTracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : [];
        const tracksToCheck = currentTracks.length > 0 ? currentTracks : liveTracks;
        if (tracksToCheck.every((t: any) => !t || endedTracks.has(t) || t.readyState === 'ended')) {
          teardownStream();
        }
      };
      for (const liveTrack of liveTracks) {
        if (typeof liveTrack.addEventListener === 'function') {
          liveTrack.addEventListener('ended', () => {
            endedTracks.add(liveTrack);
            maybeTeardownIfNoLiveTracks();
          }, { once: true });
        }
      }
      if (typeof (stream as any).addEventListener === 'function') {
        const onRemoveTrack = (ev: any) => {
          if (ev?.track) endedTracks.add(ev.track);
          maybeTeardownIfNoLiveTracks();
        };
        (stream as any).addEventListener('removetrack', onRemoveTrack);
        removeTrackListener = () => {
          (stream as any).removeEventListener?.('removetrack', onRemoveTrack);
        };
      }

      const sourceSuffix = sourceKind === 'dom' ? '' : ` via=${sourceKind}`;
      log(`stream ${index} connected (track ${(trackId || streamId).substring(0, 8)}${sourceSuffix})`);
      return true;
    } catch (err: any) {
      if (pumpEl) { try { pumpEl.pause?.(); (pumpEl as any).srcObject = null; } catch { /* */ } }
      if (source) { try { source.disconnect(); } catch { /* */ } }
      if (createdNewCtx && audioCtx && connectedStreamIds.size === 0) {
        if (sharedAudioCtx === audioCtx) closeSharedAudioContext();
        else { try { audioCtx.close(); } catch { /* */ } }
      }
      log(`stream ${index} error: ${err.message}`);
      return false;
    }
  }

  function connectElement(el: HTMLMediaElement, index: number): boolean {
    return connectStream((el as any).srcObject, index, 'dom');
  }

  return {
    async start(): Promise<void> {
      if (running) return;
      running = true;
      const gen = ++runGen;
      activeSource = 'none';
      loggedRescanZeroProbe = false;

      // Give native DOM <audio> elements a brief grace window (~750 ms at the 250 ms default poll;
      // classic Meet creates them in ~100 ms). Once the grace window elapses with 0 DOM elements,
      // accept passive hook fallbacks immediately (detached new Audio() → WebAudio tee → RTC).
      const nativeGraceAttempts = Math.min(
        Math.max(1, Math.min(3, Math.ceil(750 / Math.max(1, FIND_DELAY)))),
        Math.max(1, FIND_RETRIES - 1),
      );
      let mediaElements: HTMLMediaElement[] = [];
      let fallbackStreams: MediaStream[] = [];
      let fallbackSource: Exclude<GmeetAudioSourceKind, 'dom'> = 'none';

      for (let attempt = 0; attempt < FIND_RETRIES && running && gen === runGen; attempt++) {
        mediaElements = findMediaElements();
        if (mediaElements.length > 0) break;
        if (attempt >= nativeGraceAttempts || attempt === FIND_RETRIES - 1) {
          const fb = collectGmeetFallbackStreams();
          if (fb.streams.length > 0) {
            fallbackStreams = fb.streams;
            fallbackSource = fb.source;
            break;
          }
        }
        await new Promise(r => setTimeout(r, FIND_DELAY));
      }
      if (!running || gen !== runGen) return;

      if (mediaElements.length > 0) {
        for (let i = 0; i < mediaElements.length; i++) {
          if (connectElement(mediaElements[i], nextIndex)) nextIndex++;
        }
        if (connectedStreamIds.size > 0) activeSource = 'dom';
      } else if (fallbackStreams.length > 0) {
        for (const stream of fallbackStreams) {
          if (connectStream(stream, nextIndex, fallbackSource)) nextIndex++;
        }
        if (connectedStreamIds.size > 0) activeSource = fallbackSource;
      }

      if (activeSource !== 'dom') {
        emitProbe(activeSource);
      }

      const syncRescanTimer = () => {
        if (!running || gen !== runGen) return;
        const desiredMs = activeSource === 'dom' ? RESCAN : FALLBACK_RESCAN;
        if (rescanTimer !== null && rescanIntervalMs === desiredMs) return;
        if (rescanTimer !== null) {
          clearInterval(rescanTimer);
          rescanTimer = null;
        }
        rescanIntervalMs = desiredMs;
        rescanTimer = setInterval(runRescan, desiredMs);
      };

      const runRescan = () => {
        if (!running || gen !== runGen || rescanning) return;
        rescanning = true;
        try {
          // 1. Always check native DOM <audio> elements first: if the bot joined an empty room or
          //    Chromium routed initial playback via WebAudio before mounting `<audio>`, promote
          //    atomically to DOM once real participant `<audio>` elements mount — tearing down the
          //    fallback streams first so DOM and fallback never double-capture the same speech.
          const domElements = findMediaElements();
          if (domElements.length > 0) {
            const promotedFrom = activeSource !== 'dom' && activeSource !== 'none' ? activeSource : null;
            if (promotedFrom) {
              teardownAllStreams();
            }
            let newlyConnectedDom = 0;
            for (const el of domElements) {
              const stream: MediaStream = (el as any).srcObject;
              if (stream && !connectedStreams.has(stream) && (!stream.id || !connectedStreamIds.has(stream.id))) {
                if (connectElement(el, nextIndex)) {
                  nextIndex++;
                  newlyConnectedDom++;
                }
              }
            }
            if (connectedStreamIds.size > 0) {
              activeSource = 'dom';
              syncRescanTimer();
              if (promotedFrom) {
                log(`promoted audio capture from ${promotedFrom} to dom (${newlyConnectedDom} stream(s))`);
                emitProbe('dom');
              }
              return;
            }
            // Every DOM candidate failed to connect — fall through to fallback recovery in this same
            // tick instead of leaving capture deaf for an entire RESCAN interval.
          }
          // 2. When no native DOM <audio> elements are mounted, stay on one fallback plane at a time.
          //    If all prior streams ended, reset activeSource so any plane can re-anchor; otherwise
          //    query the anchored tier directly so unrelated higher-priority tiers cannot shadow late
          //    joiners on the anchored tier.
          if (activeSource !== 'dom') {
            if (connectedStreamIds.size === 0) {
              activeSource = 'none';
            }
            let candidateSource: Exclude<GmeetAudioSourceKind, 'dom'> = 'none';
            let candidateStreams: MediaStream[] = [];
            if (activeSource === 'none') {
              const fb = collectGmeetFallbackStreams();
              candidateSource = fb.source;
              candidateStreams = fb.streams;
            } else {
              candidateSource = activeSource;
              candidateStreams = collectGmeetFallbackStreamsFor(activeSource);
            }
            let newlyConnectedFallback = 0;
            if (candidateSource !== 'none') {
              for (const stream of candidateStreams) {
                const sid = stream.id || '';
                if (!connectedStreams.has(stream) && (!sid || !connectedStreamIds.has(sid))) {
                  if (connectStream(stream, nextIndex, candidateSource)) {
                    nextIndex++;
                    newlyConnectedFallback++;
                  }
                }
              }
            }
            if (newlyConnectedFallback > 0) {
              activeSource = candidateSource;
              emitProbe(activeSource);
            } else if (connectedStreamIds.size === 0 && !loggedRescanZeroProbe) {
              loggedRescanZeroProbe = true;
              emitProbe('none');
            }
            syncRescanTimer();
          }
        } finally {
          rescanning = false;
        }
      };

      if (unsubscribeMediaChange) {
        try { unsubscribeMediaChange(); } catch { /* ignore */ }
      }
      unsubscribeMediaChange = subscribeGmeetAudioChange(runRescan);
      syncRescanTimer();

      const viaLabel = activeSource === 'dom' || activeSource === 'none' ? '' : ` (via ${activeSource})`;
      log(`capture started with ${connectedStreamIds.size} stream(s)${viaLabel}`);
    },

    stop(): void {
      running = false;
      runGen++;
      if (unsubscribeMediaChange) {
        try { unsubscribeMediaChange(); } catch { /* ignore */ }
        unsubscribeMediaChange = null;
      }
      if (rescanTimer !== null) { clearInterval(rescanTimer); rescanTimer = null; }
      rescanIntervalMs = null;
      teardownAllStreams();
      nextIndex = 0;
      loggedRescanZeroProbe = false;
      log('capture stopped');
    },

    streamCount(): number { return connectedStreamIds.size; },
  };
}
