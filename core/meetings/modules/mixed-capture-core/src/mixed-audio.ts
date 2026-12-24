/**
 * Mixed-audio capture — capture a MIXED audio MediaStream (e.g. a tabCapture
 * stream for Zoom / Teams web) into 16 kHz PCM AND re-play it to the speakers so
 * the user still hears the meeting.
 *
 * THE bug: `getUserMedia({chromeMediaSource:'tab'})` MUTES the tab's own playback.
 * Constraints learned the hard way in the extension OFFSCREEN document:
 *   - the AudioWorklet (createPcmCaptureNode) loads from a `blob:` URL, which the
 *     offscreen's MV3 extension-page CSP blocks ("Unable to load a worklet's
 *     module"), and MV3 forbids `blob:` in both script-src AND worker-src. So
 *     capture here uses a ScriptProcessorNode — no module to load, no CSP issue.
 *     The offscreen is a dedicated, low-load document, so the main-thread stutter
 *     that retired ScriptProcessor in the busy meeting page does not apply.
 *   - a 16 kHz context's OUTPUT won't render on most devices → re-play through it
 *     is silent; and two AudioContexts on one tab track starve each other. So
 *     RE-PLAY uses a separate NATIVE-rate context on a CLONED track.
 *
 * Pure browser code (no node). Consumed by the extension's offscreen document and
 * available to the bot — same contract as the other capture bricks.
 */

export interface MixedAudioCapture {
  /** Stop re-play + capture and release resources. */
  stop(): void;
}

export interface MixedCaptureTimeline {
  startSample: number;
  captureMs: number;
}

export interface MixedAudioOptions {
  includeSilence?:boolean;
  /** PCM target rate (Hz). Default 16000. */
  sampleRate?: number;
  /** Optional ScriptProcessorNode buffer size (power of 2, 256..16384). Default 4096. */
  bufferSize?: number;
  /** Optional legacy peak gate. By default only frames below RMS 0.0001 are skipped. */
  silenceThreshold?: number;
  /** Re-play the stream to the speakers (un-mute the captured tab). Default true. */
  replay?: boolean;
  /** Optional AudioWorklet node factory (e.g. createPcmCaptureNode in the bot's meeting page).
   *  Omitted in the MV3 offscreen document where blob: worklets are CSP-blocked. When provided,
   *  capture runs on the dedicated audio render thread and automatically falls back to
   *  ScriptProcessorNode if worklet initialization fails. */
  createCaptureNode?: (
    ctx: AudioContext,
    onPcm: (pcm: Float32Array, timeline?: MixedCaptureTimeline) => void,
  ) => Promise<AudioNode>;
  log?: (msg: string) => void;
}

export async function createMixedAudioCapture(
  stream: MediaStream,
  onPcm: (pcm:Float32Array,tsMs?:number,startSample?:number) => void,
  opts: MixedAudioOptions = {},
): Promise<MixedAudioCapture> {
  const SR = opts.sampleRate ?? 16000;
  const SILENCE = opts.silenceThreshold;
  const log = opts.log ?? (() => { /* silent */ });

  // ── CAPTURE — 16 kHz context (AudioWorklet when injected & supported, else ScriptProcessor) ──
  const ctx = new AudioContext({ sampleRate: SR });
  // Resume early so the audio clock advances in parallel with async AudioWorklet addModule().
  void ctx.resume().catch(() => { /* best-effort — never await in an offscreen */ });
  let source: MediaStreamAudioSourceNode | null = null;
  let stopped = false;
  let workletNode: AudioNode | null = null;
  let proc: ScriptProcessorNode | null = null;
  let playCtx: AudioContext | null = null;
  let cloned: MediaStreamTrack | null = null;

  const detachWorklet = (node: AudioNode | null) => {
    if (!node) return;
    try {
      const port = (node as any).port;
      if (port) port.onmessage = null;
    } catch { /* */ }
    try { node.disconnect(); } catch { /* */ }
  };

  const cleanup = () => {
    stopped = true;
    detachWorklet(workletNode);
    workletNode = null;
    try { if (proc) { proc.disconnect(); proc.onaudioprocess = null; proc = null; } } catch { /* */ }
    try { source?.disconnect?.(); source = null; } catch { /* */ }
    try { playCtx?.close(); playCtx = null; } catch { /* */ }
    try { cloned?.stop(); cloned = null; } catch { /* */ }
    try { ctx.close(); } catch { /* */ }
  };

  const startMs = Date.now();
  let processedSamples = 0;

  const emitFrame = (input: Float32Array, tsMs: number, startSample: number, mustCopy: boolean) => {
    if (stopped) return;
    let maxVal = 0, energy = 0;
    for (let i = 0; i < input.length; i++) { const a = Math.abs(input[i]); if (a > maxVal) maxVal = a; energy += input[i] * input[i]; }
    const audible = SILENCE === undefined ? Math.sqrt(energy / input.length) >= 0.0001 : maxVal > SILENCE;
    if (audible || opts.includeSilence) onPcm(mustCopy ? new Float32Array(input) : input, tsMs, startSample);
  };

  try {
    source = ctx.createMediaStreamSource(stream);

    if (opts.createCaptureNode && (ctx as any).audioWorklet && typeof (globalThis as any).AudioWorkletNode === 'function') {
      let candidateNode: AudioNode | null = null;
      try {
        candidateNode = await opts.createCaptureNode(ctx, (pcm, timeline) => {
          const tsMs = timeline?.captureMs ?? (startMs + (processedSamples / SR) * 1000);
          const startSample = timeline?.startSample ?? processedSamples;
          processedSamples += pcm.length;
          emitFrame(pcm, tsMs, startSample, false);
        });
        source.connect(candidateNode);
        candidateNode.connect(ctx.destination);
        workletNode = candidateNode;
        log(`pcm capture @ ${SR} Hz (AudioWorklet)`);
      } catch (err: any) {
        detachWorklet(candidateNode);
        workletNode = null;
        log(`AudioWorklet init failed (${err?.message ?? String(err)}) — falling back to ScriptProcessor`);
      }
    }

    if (!workletNode) {
      const spSize = opts.bufferSize && [256, 512, 1024, 2048, 4096, 8192, 16384].includes(opts.bufferSize)
        ? opts.bufferSize
        : 4096;
      proc = ctx.createScriptProcessor(spSize, 1, 1);
      // Accumulated-audio-time clock anchored on the FIRST callback, not before async worklet init.
      // Small event-loop jitter (<= 250ms) stays smooth on the sample clock so VAD, KWS,
      // NoiseSuppressor, and the hint binder see a gapless stream. A genuine main-thread stall
      // (> 250ms drift) re-anchors to wall time so CSRC ownership and KWS never permanently fall
      // seconds behind real time.
      let clockBaseMs: number | null = null;
      let nextSample = 0;
      proc.onaudioprocess = (e: AudioProcessingEvent) => {
        const input = e.inputBuffer.getChannelData(0);
        const frameMs = (input.length / SR) * 1000;
        const wallStartMs = Date.now() - frameMs;
        if (clockBaseMs === null) {
          clockBaseMs = wallStartMs;
        }
        let tsMs = clockBaseMs + (nextSample / SR) * 1000;
        const driftMs = wallStartMs - tsMs;
        if (driftMs > 250) {
          const missingSamples = Math.round((driftMs / 1000) * SR);
          nextSample += missingSamples;
          tsMs = clockBaseMs + (nextSample / SR) * 1000;
        } else if (driftMs < -250) {
          // Monotonically slew clockBaseMs back toward wall time when AudioContext runs faster
          // than wall clock or after a backward NTP step, never rewinding tsMs while staying
          // well within downstream continuity tolerance (<= 20ms and <= 25% of a frame).
          const slewMs = Math.min(-driftMs - 250, Math.min(20, frameMs * 0.25));
          clockBaseMs -= slewMs;
          tsMs = clockBaseMs + (nextSample / SR) * 1000;
        }
        const startSample = nextSample;
        nextSample += input.length;
        emitFrame(input, tsMs, startSample, true);               // copy — the buffer is reused
      };
      source.connect(proc);
      proc.connect(ctx.destination);                             // pull the processor (outputs silence)
      log(`pcm capture @ ${SR} Hz (ScriptProcessor/${spSize})`);
    }

    // ── RE-PLAY — native context (no worklet) on a CLONED track ───────────────────
    if (opts.replay !== false) {
      const track = stream.getAudioTracks()[0];
      cloned = track ? track.clone() : null;
      if (cloned) {
        playCtx = new AudioContext();                        // device-native rate
        playCtx.createMediaStreamSource(new MediaStream([cloned])).connect(playCtx.destination);
        void playCtx.resume().catch(() => { /* best-effort */ });
        log(`re-play @ ${playCtx.sampleRate} Hz (native, cloned track)`);
      }
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  return {
    stop(): void {
      cleanup();
    },
  };
}
