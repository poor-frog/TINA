/** micDictation — REAL-TIME streaming dictation for the chat composer.
 *
 *  Ports the meetings pipeline's delivery mechanism (see
 *  core/meetings/modules/gmeet-pipeline/src/speaker-streams.ts and
 *  core/meetings/modules/buffer — LocalAgreement) to the single-speaker case:
 *
 *   - capture 16 kHz PCM (same ScriptProcessor technique as @tina/mixed-capture-core);
 *   - a sliding window: every SUBMIT_MS the UNCONFIRMED audio
 *     is re-submitted to /api/stt with the confirmed text as the Whisper prompt
 *     (context continuity, exactly like the meeting pipeline);
 *   - LocalAgreement-2: words stable across two consecutive passes CONFIRM; confirmed
 *     audio is trimmed through the last confirmed word's end timestamp;
 *     the unstable tail is published as the live
 *     PENDING draft;
 *   - a window cap force-confirms so pending text is never stranded (the pipeline's
 *     TTL idle-finalize equivalent).
 *
 *  Duplicated rather than imported because the terminal image is a self-contained
 *  npm build (no @tina/* workspace deps — see clients/terminal/Dockerfile).
 *  Transcription stays server-side (/api/stt) so STT credentials never reach the
 *  browser.
 */

import { recordAsrTiming, type BrowserAsrTiming } from "../lib/asrTelemetry";

export interface SttWord { word: string; start: number; end: number }

export interface StreamingDictation {
  /** Stop capturing, flush the last window, and resolve the FULL final text. */
  stop(): Promise<string>;
  /** Abort immediately: release the mic, discard everything. */
  cancel(): void;
  /** Sample normalized [0..1] microphone levels mapped across `barCount` speech bands (null after release). */
  getLevels?(barCount?: number): Float32Array | null;
}

export interface StreamingDictationOptions {
  /** Live progress: confirmed text + the unstable pending tail. */
  onUpdate?: (confirmed: string, pending: string) => void;
  /** Non-fatal mid-stream STT failures (the window is retried on the next tick). */
  onError?: (message: string) => void;
}

const SAMPLE_RATE = 16000;
const SUBMIT_MS = 2500;               // meeting pipeline submits ~every 2s; dictation matches
const MIN_WINDOW_SAMPLES = SAMPLE_RATE; // ≥1s of unconfirmed audio before a submission
const FORCE_CONFIRM_SEC = 25;         // window cap: force-confirm so pending never strands
const STT_TIMEOUT_MS = 40_000;        // Allow for the server's settings lookup and ASR deadlines.

const norm = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/** Longest common word prefix across two passes (the buffer module's agreement core). */
function agreedPrefixLen(prev: SttWord[], cur: SttWord[]): number {
  let n = 0;
  while (n < prev.length && n < cur.length && norm(prev[n].word) === norm(cur[n].word)) n++;
  return n;
}

export async function startStreamingDictation(opts: StreamingDictationOptions = {}): Promise<StreamingDictation> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("Microphone dictation requires a secure context (HTTPS or localhost).");
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  let audioCtx: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode;
  let proc: ScriptProcessorNode;
  try {
    audioCtx = new AudioContext({ sampleRate: SAMPLE_RATE });
    source = audioCtx.createMediaStreamSource(stream);
    proc = audioCtx.createScriptProcessor(4096, 1, 1);
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    void audioCtx?.close().catch(() => { /* best-effort */ });
    throw err;
  }
  const ctx = audioCtx;

  const chunks: Float32Array[] = [];
  let totalSamples = 0;
  let capturedAtMs = 0;
  let lastPcmRms = 0;
  let analyser: AnalyserNode | null = null;
  let freqData: Uint8Array<ArrayBuffer> | null = null;
  let levelOut: Float32Array | null = null;
  if (typeof ctx.createAnalyser === "function") {
    try {
      const node = ctx.createAnalyser();
      node.fftSize = 256;
      node.smoothingTimeConstant = 0.72;
      source.connect(node);
      analyser = node;
      freqData = new Uint8Array(new ArrayBuffer(node.frequencyBinCount));
    } catch {
      analyser = null;
      freqData = null;
    }
  }
  proc.onaudioprocess = (e: AudioProcessingEvent) => {
    const copy = new Float32Array(e.inputBuffer.getChannelData(0));  // copy — the buffer is reused
    chunks.push(copy);
    totalSamples += copy.length;
    capturedAtMs = Date.now();
    if (!analyser && copy.length > 0) {
      let sumSq = 0;
      for (let i = 0; i < copy.length; i++) sumSq += copy[i] * copy[i];
      const rms = Math.sqrt(sumSq / copy.length);
      lastPcmRms = rms < 0.01 ? 0 : Math.min(1, (rms - 0.01) * 4.2);
    }
  };
  source.connect(proc);
  proc.connect(ctx.destination);  // pull the processor (outputs silence)
  void ctx.resume().catch(() => { /* best-effort */ });

  // Chunks hold only audio that has not been confirmed yet.
  let confirmedText = "";
  let pendingText = "";
  let prevWords: SttWord[] = [];
  let inFlight = false;
  let stopped = false;
  const controller = new AbortController();

  const publish = (pending: string) => {
    pendingText = pending;
    opts.onUpdate?.(confirmedText, pending);
  };

  const windowEnd = () => Math.min(totalSamples, FORCE_CONFIRM_SEC * SAMPLE_RATE);
  const windowPcm = (end: number): Float32Array => {
    const out = new Float32Array(end);
    let off = 0;
    for (const c of chunks) {
      const count = Math.min(c.length, end - off);
      out.set(c.subarray(0, count), off);
      off += count;
      if (off === end) break;
    }
    return out;
  };

  const consumeAudio = (samples: number) => {
    let remaining = Math.min(Math.max(samples, 0), totalSamples);
    totalSamples -= remaining;
    let count = 0;
    while (count < chunks.length && remaining >= chunks[count].length) {
      remaining -= chunks[count].length;
      count++;
    }
    chunks.splice(0, count);
    if (remaining > 0) chunks[0] = chunks[0].slice(remaining);
  };

  const transcribeWindow = async (pcm: Float32Array): Promise<{ text: string; words: SttWord[] }> => {
    const submittedAt = performance.now();
    const audioEndMs = capturedAtMs - (totalSamples - pcm.length) / SAMPLE_RATE * 1000;
    const q = confirmedText ? `?prompt=${encodeURIComponent(confirmedText.slice(-400))}` : "";
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(STT_TIMEOUT_MS)]);
    const r = await fetch(`/api/stt${q}`, { method: "POST", headers: {
      "Content-Type": "audio/wav", "X-ASR-Capture-Ms": String(Math.max(0, Date.now() - audioEndMs)),
    }, body: pcmToWav(pcm), signal });
    const d = (await r.json().catch(() => ({}))) as { text?: string; words?: SttWord[]; error?: string };
    signal.throwIfAborted();
    const receivedAt = performance.now();
    const timing: BrowserAsrTiming = { source: "dictation", at_ms: Date.now(),
      request_id: r.headers.get("X-ASR-Request-ID") ?? undefined,
      http_ms: receivedAt - submittedAt, frame_ms: null };
    recordAsrTiming(timing);
    if (timing.request_id && !document.hidden && document.hasFocus()) {
      requestAnimationFrame(() => {
        if (!document.hidden && document.hasFocus()) recordAsrTiming({ ...timing, frame_ms: performance.now() - receivedAt });
      });
    }
    if (!r.ok) throw new Error(d.error || `transcription failed (${r.status})`);
    return { text: (d.text ?? "").trim(), words: d.words ?? [] };
  };

  const joinWords = (ws: SttWord[]) => ws.map((w) => w.word).join("").trim();

  const submit = async () => {
    if (inFlight || stopped) return;
    if (totalSamples < MIN_WINDOW_SAMPLES) return;
    inFlight = true;
    try {
      const submittedSamples = windowEnd();
      const { text, words } = await transcribeWindow(windowPcm(submittedSamples));
      if (stopped) return;
      if (words.length === 0) {
        prevWords = [];
        if (submittedSamples >= FORCE_CONFIRM_SEC * SAMPLE_RATE) {
          // Text-only backends confirm a whole submitted window; newly captured audio stays buffered.
          if (text) confirmedText = confirmedText ? `${confirmedText} ${text}` : text;
          consumeAudio(submittedSamples);
          publish("");
        } else {
          publish(text);
        }
        return;
      }
      const windowSec = submittedSamples / SAMPLE_RATE;
      let n = agreedPrefixLen(prevWords, words);
      if (n === 0 && windowSec >= FORCE_CONFIRM_SEC) n = words.length;
      if (n > 0) {
        const confirmed = joinWords(words.slice(0, n));
        if (confirmed) confirmedText = confirmedText ? `${confirmedText} ${confirmed}` : confirmed;
        consumeAudio(Math.min(Math.round(words[n - 1].end * SAMPLE_RATE), submittedSamples));
        prevWords = [];                                      // window moved — old pass is incomparable
      } else {
        prevWords = words;
      }
      publish(joinWords(words.slice(n)));
    } catch (e) {
      if (!stopped) opts.onError?.(e instanceof Error ? e.message : "transcription failed");
    } finally { inFlight = false; }
  };

  const timer = setInterval(() => { void submit(); }, SUBMIT_MS);

  const release = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try { proc.disconnect(); proc.onaudioprocess = null; } catch { /* */ }
    try { analyser?.disconnect(); } catch { /* */ }
    analyser = null;
    freqData = null;
    lastPcmRms = 0;
    stream.getTracks().forEach((t) => t.stop());
    void ctx.close().catch(() => { /* */ });
  };

  const getLevels = (barCount = 16): Float32Array | null => {
    if (stopped) return null;
    const count = Math.max(1, Math.min(64, Math.floor(barCount)));
    if (!levelOut || levelOut.length !== count) levelOut = new Float32Array(count);

    if (analyser && freqData) {
      analyser.getByteFrequencyData(freqData);
      const sr = ctx.sampleRate || SAMPLE_RATE;
      const fftSize = analyser.fftSize || 256;
      const binHz = sr / fftSize;
      const maxBin = Math.max(1, Math.min(freqData.length - 1, Math.floor(Math.min(4000, sr * 0.5) / binHz)));
      const minBin = Math.max(1, Math.min(maxBin, Math.floor(100 / binHz)));
      const half = Math.ceil(count / 2);
      const ratio = maxBin > minBin ? maxBin / minBin : 1;

      for (let b = 0; b < half; b++) {
        const startF = minBin * Math.pow(ratio, b / half);
        const endF = minBin * Math.pow(ratio, (b + 1) / half);
        const lo = Math.max(minBin, Math.floor(startF));
        const hi = Math.min(maxBin, Math.max(lo, Math.ceil(endF) - 1));
        let sum = 0;
        let peak = 0;
        let n = 0;
        for (let k = lo; k <= hi; k++) {
          const v = freqData[k] / 255;
          sum += v;
          if (v > peak) peak = v;
          n++;
        }
        const raw = n > 0 ? (sum / n) * 0.45 + peak * 0.55 : 0;
        const denoised = raw <= 0.06 ? 0 : Math.min(1, (raw - 0.06) / 0.72);
        const shaped = Math.pow(denoised, 0.78);
        // Mirror symmetrically from the center outward so voice energy blooms naturally
        const leftIdx = half - 1 - b;
        const rightIdx = count - 1 - leftIdx;
        if (leftIdx >= 0 && leftIdx < count) levelOut[leftIdx] = shaped;
        if (rightIdx >= 0 && rightIdx < count) levelOut[rightIdx] = shaped;
      }
      return levelOut;
    }

    const center = (count - 1) / 2;
    const maxDist = Math.max(1, center);
    for (let i = 0; i < count; i++) {
      const weight = 1 - Math.abs(i - center) / maxDist * 0.42;
      levelOut[i] = Math.min(1, Math.max(0, lastPcmRms * weight));
    }
    return levelOut;
  };

  const waitIdle = async () => { while (inFlight) await new Promise((r) => setTimeout(r, 60)); };

  return {
    async stop(): Promise<string> {
      release();
      await waitIdle();
      // Flush bounded windows until all remaining audio is covered.
      while (!controller.signal.aborted && totalSamples >= MIN_WINDOW_SAMPLES / 4) {
        try {
          const submittedSamples = windowEnd();
          const { text } = await transcribeWindow(windowPcm(submittedSamples));
          if (text) confirmedText = confirmedText ? `${confirmedText} ${text}` : text;
          consumeAudio(submittedSamples);
          pendingText = "";
        } catch (e) {
          if (!controller.signal.aborted) opts.onError?.(e instanceof Error ? e.message : "transcription failed");
          break;
        }
      }
      if (controller.signal.aborted) return "";
      publish(pendingText);
      return [confirmedText, pendingText].filter(Boolean).join(" ");
    },
    cancel(): void { controller.abort(); release(); },
    getLevels,
  };
}

/** 16-bit PCM mono WAV (mirrors the whisper module's float32ToWav). */
export function pcmToWav(samples: Float32Array, sampleRate = SAMPLE_RATE): ArrayBuffer {
  const dataSize = samples.length * 2;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const ascii = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  ascii(0, "RIFF"); v.setUint32(4, 36 + dataSize, true); ascii(8, "WAVE");
  ascii(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  ascii(36, "data"); v.setUint32(40, dataSize, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}
