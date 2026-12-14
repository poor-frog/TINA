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

export interface GmeetCaptureOptions {
  includeSilence?:boolean;
  /** One per-element PCM chunk (already 16 kHz). index is the stable track index. */
  onAudio: (index:number,pcm:Float32Array,timeline?:PcmTimeline) => void;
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
  const contexts: AudioContext[] = [];
  const cleanups: Array<() => void> = [];
  let nextIndex = 0;

  function findMediaElements(): HTMLMediaElement[] {
    return Array.from(document.querySelectorAll('audio, video')).filter((el: any) =>
      !el.paused &&
      el.srcObject instanceof MediaStream &&
      el.srcObject.getAudioTracks().length > 0
    ) as HTMLMediaElement[];
  }

  function connectElement(el: HTMLMediaElement, index: number): boolean {
    let ctx: AudioContext | null = null;
    try {
      const stream: MediaStream = (el as any).srcObject;
      if (!stream || stream.getAudioTracks().length === 0) return false;
      const streamId = stream.id;
      if (connectedStreamIds.has(streamId)) return false;

      const audioCtx = new AudioContext({ sampleRate: SR });
      ctx = audioCtx;
      // Chrome's autoplay policy can create the context SUSPENDED (no user gesture) → the worklet
      // never runs → zero PCM even while people talk. Resume it explicitly. (L4 capture fix.)
      void audioCtx.resume().then(() => log(`stream ${index} ctx.state=${audioCtx.state}`)).catch(() => { /* */ });
      const source = audioCtx.createMediaStreamSource(stream);
      // AudioWorklet (audio-thread) instead of the deprecated ScriptProcessor,
      // which duplicates/drops buffers under main-thread load — the captured-audio
      // stutter. connectElement is sync, so wire the node when addModule resolves.
      const gen = runGen;
      const isLiveSession = () => running && gen === runGen && audioCtx.state !== 'closed';
      const detachNode = (node: AudioWorkletNode) => {
        try { if (node.port) node.port.onmessage = null; } catch { /* */ }
        try { node.disconnect(); } catch { /* */ }
      };
      const evictFailedStream = () => {
        connectedStreamIds.delete(streamId);
        const idx = contexts.indexOf(audioCtx);
        if (idx >= 0) contexts.splice(idx, 1);
        try { source.disconnect(); } catch { /* */ }
        try { audioCtx.close(); } catch { /* */ }
      };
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
      contexts.push(audioCtx);

      const track = stream.getAudioTracks()[0];
      track.addEventListener('ended', () => { connectedStreamIds.delete(streamId); });

      log(`stream ${index} connected (track ${track.id.substring(0, 8)})`);
      return true;
    } catch (err: any) {
      if (ctx) { try { ctx.close(); } catch { /* */ } }
      log(`stream ${index} error: ${err.message}`);
      return false;
    }
  }

  return {
    async start(): Promise<void> {
      if (running) return;
      running = true;
      const gen = ++runGen;

      let mediaElements: HTMLMediaElement[] = [];
      for (let attempt = 0; attempt < FIND_RETRIES && running && gen === runGen; attempt++) {
        mediaElements = findMediaElements();
        if (mediaElements.length > 0) break;
        await new Promise(r => setTimeout(r, FIND_DELAY));
      }
      if (!running || gen !== runGen) return;

      for (let i = 0; i < mediaElements.length; i++) {
        if (connectElement(mediaElements[i], i)) nextIndex = i + 1;
      }
      nextIndex = Math.max(nextIndex, mediaElements.length);

      rescanTimer = setInterval(() => {
        if (!running || gen !== runGen) return;
        for (const el of findMediaElements()) {
          const stream: MediaStream = (el as any).srcObject;
          if (stream && !connectedStreamIds.has(stream.id)) {
            if (connectElement(el, nextIndex)) nextIndex++;
          }
        }
      }, RESCAN);

      log(`capture started with ${connectedStreamIds.size} stream(s)`);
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
      nextIndex = 0;
      log('capture stopped');
    },

    streamCount(): number { return connectedStreamIds.size; },
  };
}
