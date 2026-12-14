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
  inspectGmeetAudioSources,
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
  rescanMs?: number;           // default 15000 — discover late joiners
  findRetries?: number;        // default 10
  findDelayMs?: number;        // default 2000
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
  const FIND_RETRIES = opts.findRetries ?? 10;
  const FIND_DELAY = opts.findDelayMs ?? 2000;

  let running = false;
  let runGen = 0;
  let rescanTimer: ReturnType<typeof setInterval> | null = null;
  const connectedStreamIds = new Set<string>();
  const connectedTrackIds = new Set<string>();
  const contexts: AudioContext[] = [];
  const cleanups: Array<() => void> = [];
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

  function connectStream(stream: MediaStream, index: number, sourceKind: GmeetAudioSourceKind): boolean {
    let ctx: AudioContext | null = null;
    let pumpEl: HTMLAudioElement | null = null;
    try {
      if (!stream || typeof stream.getAudioTracks !== 'function') return false;
      const audioTracks = stream.getAudioTracks();
      if (audioTracks.length === 0) return false;
      const track = audioTracks.find((t: any) => t?.readyState !== 'ended') ?? audioTracks[0];
      const streamId = stream.id || `stream-${index}`;
      const trackId = track?.id || '';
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

      const audioCtx = new AudioContext({ sampleRate: SR });
      (audioCtx as any).__tinaInternalAudioCtx = true;
      ctx = audioCtx;
      // Chrome's autoplay policy can create the context SUSPENDED (no user gesture) → the worklet
      // never runs → zero PCM even while people talk. Resume it explicitly. (L4 capture fix.)
      void audioCtx.resume().then(() => log(`stream ${index} ctx.state=${audioCtx.state}`)).catch(() => { /* */ });
      const source = audioCtx.createMediaStreamSource(stream);
      // AudioWorklet (audio-thread) instead of the deprecated ScriptProcessor,
      // which duplicates/drops buffers under main-thread load — the captured-audio
      // stutter. connectStream is sync, so wire the node when addModule resolves.
      const gen = runGen;
      const isLiveSession = () => running && gen === runGen && audioCtx.state !== 'closed';
      const detachNode = (node: AudioWorkletNode) => {
        try { if (node.port) node.port.onmessage = null; } catch { /* */ }
        try { node.disconnect(); } catch { /* */ }
      };
      const releasePump = () => {
        if (!pumpEl) return;
        try { pumpEl.pause?.(); (pumpEl as any).srcObject = null; } catch { /* */ }
        pumpEl = null;
      };
      const evictFailedStream = () => {
        connectedStreamIds.delete(streamId);
        if (trackId) connectedTrackIds.delete(trackId);
        const idx = contexts.indexOf(audioCtx);
        if (idx >= 0) contexts.splice(idx, 1);
        releasePump();
        try { source.disconnect(); } catch { /* */ }
        try { audioCtx.close(); } catch { /* */ }
      };
      if (pumpEl) cleanups.push(releasePump);
      let seen = 0, emitted = 0; // L4 frame-flow diagnostic
      const handleFrame = (data: Float32Array, timeline?: PcmTimeline) => {
        if (!isLiveSession()) return;
        seen++;
        let maxVal = 0, energy = 0;
        for (let i = 0; i < data.length; i++) { const a = Math.abs(data[i]); if (a > maxVal) maxVal = a; energy += data[i] * data[i]; }
        // Energy only rejects near-zero residue; backend VAD decides whether this is speech.
        const audible = SILENCE === undefined ? Math.sqrt(energy / data.length) >= 0.0001 : maxVal > SILENCE;
        if (audible || opts.includeSilence) { emitted++; if (emitted === 1 || emitted % 100 === 0) log(`stream ${index} AUDIO seen=${seen} emitted=${emitted} max=${maxVal.toFixed(3)}`); opts.onAudio(index,data,timeline); } // worklet already yields a fresh copy
        else if (seen % 250 === 0) log(`stream ${index} silent seen=${seen} emitted=${emitted} max=${maxVal.toFixed(4)} ctx=${audioCtx.state}`);
      };
      const attachFallbackScriptProcessor = (reason: string) => {
        if (!isLiveSession()) return;
        const block = opts.bufferSize ?? 4096;
        log(`stream ${index} AudioWorklet unavailable (${reason}) — falling back to ScriptProcessor(${block})`);
        const proc = audioCtx.createScriptProcessor(block, 1, 1);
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
          source.connect(proc);
          proc.connect(audioCtx.destination);
        } catch (connectErr) {
          try { proc.onaudioprocess = null; proc.disconnect(); } catch { /* */ }
          throw connectErr;
        }
        cleanups.push(() => {
          try { proc.onaudioprocess = null; proc.disconnect(); source.disconnect(); } catch { /* */ }
        });
      };
      createPcmCaptureNode(audioCtx, handleFrame, undefined, opts.bufferSize).then((node) => {
        if (!isLiveSession()) {
          detachNode(node);
          return;
        }
        try {
          source.connect(node);
          node.connect(audioCtx.destination);
        } catch (connectErr) {
          detachNode(node);
          throw connectErr;
        }
        cleanups.push(() => {
          detachNode(node);
          try { source.disconnect(); } catch { /* */ }
        });
      }).catch((err: any) => {
        if (!isLiveSession()) return;
        log(`stream ${index} worklet init failed: ${err?.message ?? String(err)}`);
        try { attachFallbackScriptProcessor(err?.message ?? String(err)); } catch (fbErr: any) {
          evictFailedStream();
          log(`stream ${index} ScriptProcessor fallback failed: ${fbErr?.message ?? String(fbErr)}`);
        }
      });
      connectedStreamIds.add(streamId);
      if (sourceKind !== 'webaudio' && trackId) connectedTrackIds.add(trackId);
      contexts.push(audioCtx);

      if (track && typeof track.addEventListener === 'function') {
        track.addEventListener('ended', () => {
          connectedStreamIds.delete(streamId);
          if (trackId) connectedTrackIds.delete(trackId);
        }, { once: true });
      }

      const sourceSuffix = sourceKind === 'dom' ? '' : ` via=${sourceKind}`;
      log(`stream ${index} connected (track ${(trackId || streamId).substring(0, 8)}${sourceSuffix})`);
      return true;
    } catch (err: any) {
      if (pumpEl) { try { pumpEl.pause?.(); (pumpEl as any).srcObject = null; } catch { /* */ } }
      if (ctx) { try { ctx.close(); } catch { /* */ } }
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

      // Give native DOM <audio> elements a brief grace window first (classic Meet creates them in ~100ms).
      // Once the grace window elapses with 0 DOM elements, accept passive hook fallbacks immediately
      // (detached new Audio() → WebAudio destination tee → RTCPeerConnection tracks).
      const nativeGraceAttempts = Math.min(2, Math.max(1, FIND_RETRIES - 1));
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

      rescanTimer = setInterval(() => {
        if (!running || gen !== runGen) return;
        // Stay anchored on one audio plane so DOM and WebAudio/RTC never double-capture the same speech.
        if (activeSource === 'dom' || activeSource === 'none') {
          let newlyConnectedDom = 0;
          for (const el of findMediaElements()) {
            const stream: MediaStream = (el as any).srcObject;
            if (stream && !connectedStreamIds.has(stream.id)) {
              if (connectElement(el, nextIndex)) {
                nextIndex++;
                newlyConnectedDom++;
              }
            }
          }
          if (newlyConnectedDom > 0 && activeSource === 'none') {
            activeSource = 'dom';
          }
        }
        // Only pull fallback streams when we are NOT anchored on native DOM elements.
        if (activeSource !== 'dom') {
          const fb = collectGmeetFallbackStreams();
          const allowSource = activeSource === 'none' || fb.source === activeSource;
          let newlyConnectedFallback = 0;
          if (allowSource && fb.source !== 'none') {
            for (const stream of fb.streams) {
              const sid = stream.id || '';
              if (!sid || !connectedStreamIds.has(sid)) {
                if (connectStream(stream, nextIndex, fb.source)) {
                  nextIndex++;
                  newlyConnectedFallback++;
                }
              }
            }
          }
          if (newlyConnectedFallback > 0) {
            activeSource = fb.source;
            emitProbe(activeSource);
          } else if (connectedStreamIds.size === 0 && !loggedRescanZeroProbe) {
            loggedRescanZeroProbe = true;
            emitProbe('none');
          }
        }
      }, RESCAN);

      const viaLabel = activeSource === 'dom' || activeSource === 'none' ? '' : ` (via ${activeSource})`;
      log(`capture started with ${connectedStreamIds.size} stream(s)${viaLabel}`);
    },

    stop(): void {
      running = false;
      runGen++;
      if (rescanTimer !== null) { clearInterval(rescanTimer); rescanTimer = null; }
      for (const cleanup of cleanups) { try { cleanup(); } catch { /* ignore */ } }
      cleanups.length = 0;
      for (const ctx of contexts) { try { ctx.close(); } catch { /* ignore */ } }
      contexts.length = 0;
      connectedStreamIds.clear();
      connectedTrackIds.clear();
      nextIndex = 0;
      activeSource = 'none';
      loggedRescanZeroProbe = false;
      log('capture stopped');
    },

    streamCount(): number { return connectedStreamIds.size; },
  };
}
