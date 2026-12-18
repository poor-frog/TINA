/**
 * @tina/record-chunker — the shared browser MediaRecorder driver.
 *
 * Runs in browser context. Wraps a MediaRecorder over a combined audio
 * MediaStream, encodes each timeslice to base64, and hands it to an injected
 * `onChunk` callback (the recording.v1 chunk shape). On stop it emits one final
 * chunk with `isFinal: true`. NO master assembly here — the master is built
 * server-side (meeting-api `recording_finalizer.py`) from the chunk_seq sequence.
 *
 * Both lane recording taps use this once: `@tina/gmeet-capture` (gmeet) and
 * `@tina/mixed-capture-core` (mixed/teams). The combine-the-audio step differs
 * per lane (gmeet builds a combined stream from its media elements; mixed
 * already has one mixed stream) — that lives in each lane; the MediaRecorder
 * loop is identical and lives here.
 *
 * No fallbacks: if `onChunk` throws or returns false we splice the chunk anyway
 * and log (the server-side reconciler re-fetches via the chunk_seq contract);
 * if no supported mimeType exists we log and refuse to start.
 */

/** One recording chunk, ready for upload. Mirrors the recording.v1 wire shape. */
export interface RecordingChunk {
  base64: string;
  chunkSeq: number;
  isFinal: boolean;
  mimeType: string;
}

/** A lane recording tap — what `createGmeetRecordingTap` / `createMixedRecordingTap` return. */
export interface RecordingTap {
  start(): Promise<void>;
  stop(): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
}

/** Options a host passes to a lane recording tap. */
export interface RecordingTapOptions {
  /** MediaRecorder timeslice in ms (default 15000 — matches the WAV chunk size). */
  timesliceMs?: number;
  /** Receives each chunk. Return false / throw → the chunk is spliced anyway (reconciler re-fetches). */
  onChunk: (chunk: RecordingChunk) => Promise<boolean> | boolean;
  /** Fired ONCE on MediaRecorder.onstart — t=0 of the master (segment↔audio alignment). */
  onStarted?: () => void;
}

export interface MediaRecorderChunkerOptions extends RecordingTapOptions {
  /** Combined audio stream to record (lane-built). */
  stream: MediaStream;
}

const BUFFER_CAP = 10;

/** The 4-byte EBML magic every valid webm/Matroska stream starts with (`1a 45 df a3`). */
const EBML_MAGIC = [0x1a, 0x45, 0xdf, 0xa3];

/** True when `bytes` begins with the EBML header (i.e. it is a self-describing webm init segment,
 *  not a cluster-only continuation chunk). */
function isWebmHeader(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && EBML_MAGIC.every((b, i) => bytes[i] === b);
}

const blog = (msg: string) => { try { (window as any).logBot?.(msg); } catch { /* */ } };

/**
 * Drives a MediaRecorder over `stream`, emitting base64 chunks via `onChunk`.
 * Lifecycle: start() → chunks per timeslice → stop() resolves AFTER the final
 * chunk callback completes.
 */
export class MediaRecorderChunker implements RecordingTap {
  private opts: MediaRecorderChunkerOptions;
  private recorder: MediaRecorder | null = null;
  private chunkSeq = 0;
  private delivery: Promise<void> = Promise.resolve();
  private stopping: Promise<void> | null = null;
  private pending: Blob[] = [];
  private resolveFinalChunk: ((error?: Error) => void) | null = null;
  private completion: Promise<Error | undefined> | null = null;
  private mimeType = "audio/webm";
  /**
   * The webm EBML init segment retained from the FIRST self-describing blob (chunk 0:
   * `1a 45 df a3` EBML + Segment + Tracks + first Cluster). Held so it can be re-attached to a
   * later surviving chunk when chunk 0's own delivery fails over the page→Node base64 bridge;
   * without it the assembler would build a headerless (mid-Matroska `43 b6 75 …`) master from the
   * cluster-only survivors, which no player accepts. */
  private initSegment: Uint8Array | null = null;
  /** False until a chunk carrying the EBML header has been ACK'd by `onChunk` (returned truthy). */
  private initSegmentDelivered = false;

  constructor(opts: MediaRecorderChunkerOptions) {
    this.opts = opts;
  }

  /** The underlying MediaRecorder (null until start()). */
  getMediaRecorder(): MediaRecorder | null {
    return this.recorder;
  }

  async start(): Promise<void> {
    if (this.recorder) {
      blog("[record-chunker] start() called twice — ignoring");
      return;
    }

    // Pick the best supported mimeType. No fallback beyond the candidate list.
    const candidates = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/ogg"];
    let chosen = "";
    for (const mime of candidates) {
      try {
        if ((window as any).MediaRecorder?.isTypeSupported?.(mime)) { chosen = mime; break; }
      } catch { /* */ }
    }

    let recorder: MediaRecorder;
    try {
      recorder = chosen
        ? new MediaRecorder(this.opts.stream, { mimeType: chosen })
        : new MediaRecorder(this.opts.stream);
    } catch (err: any) {
      blog(`[record-chunker] Failed to construct MediaRecorder: ${err?.message || err}`);
      return;
    }

    this.recorder = recorder;
    this.completion = new Promise(resolve => { this.resolveFinalChunk = resolve; });
    this.mimeType = recorder.mimeType || chosen || "audio/webm";

    // t=0 of the master — listeners align segment timestamps to audio origin.
    recorder.onstart = () => { try { this.opts.onStarted?.(); } catch { /* */ } };

    const deliver = async (event: BlobEvent) => {
      if (!(event.data && event.data.size > 0)) {
        blog("[record-chunker] dataavailable fired with empty data (skipping)");
        return;
      }

      // Defensive buffer + cap — successful callbacks splice; the cap should
      // never trip in normal operation (the reconciler re-fetches if it does).
      this.pending.push(event.data);
      if (this.pending.length > BUFFER_CAP) {
        const dropped = this.pending.shift();
        blog(`[record-chunker] WARN buffer exceeded cap ${BUFFER_CAP}, dropped oldest (${dropped?.size ?? 0} bytes); reconciler will re-fetch`);
      }

      const seq = this.chunkSeq;
      this.chunkSeq = seq + 1;

      try {
        const arrBuffer = await event.data.arrayBuffer();
        let bytes = new Uint8Array(arrBuffer);

        // Retain the EBML init segment from the FIRST self-describing blob. webm/Matroska always
        // starts with `1a 45 df a3`; MediaRecorder puts EBML + Segment + Tracks in chunk 0.
        if (!this.initSegment && isWebmHeader(bytes)) this.initSegment = bytes;

        // If the init segment has NOT yet been delivered (chunk 0's own send failed over the
        // bridge) and THIS chunk is cluster-only, PREPEND the retained header so the master is
        // never assembled headerless. The byte-concat codec keeps this valid: a chunk that is
        // [EBML init][cluster] is exactly what a self-describing chunk 0 looks like.
        if (this.initSegment && !this.initSegmentDelivered && !isWebmHeader(bytes)) {
          const merged = new Uint8Array(this.initSegment.length + bytes.length);
          merged.set(this.initSegment, 0);
          merged.set(bytes, this.initSegment.length);
          bytes = merged;
          blog(`[record-chunker] chunk ${seq} re-attached EBML init segment (${this.initSegment.length}B) — chunk 0 delivery was lost`);
        }

        const carriesHeader = isWebmHeader(bytes);
        // OPTIMISTICALLY mark the init segment delivered the moment a header-bearing chunk is
        // DISPATCHED (not after its await resolves), so a chunk emitted while chunk 0 is still
        // in flight does not redundantly re-attach the header. On a confirmed failure below we
        // clear the flag again so the NEXT surviving chunk carries the retained init segment.
        if (carriesHeader) this.initSegmentDelivered = true;

        let binary = "";
        const encodeChunkSize = 0x8000;
        for (let i = 0; i < bytes.length; i += encodeChunkSize) {
          binary += String.fromCharCode(...bytes.subarray(i, i + encodeChunkSize));
        }
        const base64 = btoa(binary);
        blog(`[record-chunker] chunk ${seq} (${bytes.length} bytes)`);
        try {
          const ok = await this.opts.onChunk({ base64, chunkSeq: seq, isFinal: false, mimeType: this.mimeType });
          // A header-bearing chunk that the sink REJECTED is not delivered — clear the flag so the
          // retained init segment is re-attached to the next surviving (cluster-only) chunk.
          if (!ok && carriesHeader) this.initSegmentDelivered = false;
          if (!ok) blog(`[record-chunker] chunk ${seq} callback returned false — sink rejected; reconciler will re-fetch`);
        } catch (cbErr: any) {
          if (carriesHeader) this.initSegmentDelivered = false;
          blog(`[record-chunker] chunk ${seq} callback threw: ${cbErr?.message || cbErr}; reconciler will re-fetch`);
        } finally {
          const idx = this.pending.indexOf(event.data);
          if (idx >= 0) this.pending.splice(idx, 1);
        }
      } catch (err: any) {
        const idx = this.pending.indexOf(event.data);
        if (idx >= 0) this.pending.splice(idx, 1);
        blog(`[record-chunker] chunk ${seq} encode FAILED: ${err?.message || err}; spliced`);
      }
    };

    recorder.ondataavailable = (event: BlobEvent) => {
      this.delivery = this.delivery.then(() => deliver(event));
    };

    recorder.onstop = async () => {
      let failure: Error | undefined;
      // Final chunk (empty body OK — server treats isFinal=true as the COMPLETED signal).
      try {
        await this.delivery;
        const finalSeq = this.chunkSeq;
        this.chunkSeq = finalSeq + 1;
        const accepted = await this.opts.onChunk({ base64: "", chunkSeq: finalSeq, isFinal: true, mimeType: this.mimeType });
        if (!accepted) throw new Error("Recording final chunk was rejected");
        blog(`[record-chunker] final chunk emitted (seq=${finalSeq})`);
      } catch (err: any) {
        failure = err instanceof Error ? err : new Error(String(err));
        blog(`[record-chunker] final chunk callback failed: ${err?.message || err}`);
      } finally {
        if (this.resolveFinalChunk) { this.resolveFinalChunk(failure); this.resolveFinalChunk = null; }
      }
    };

    recorder.start(this.opts.timesliceMs ?? 15000);
    blog(`[record-chunker] MediaRecorder started (${this.mimeType}, timeslice=${this.opts.timesliceMs ?? 15000}ms)`);
  }

  async pause(): Promise<void> { await this.setPaused(true); }
  async resume(): Promise<void> { await this.setPaused(false); }
  private async setPaused(paused: boolean): Promise<void> {
    const recorder = this.recorder;
    if (!recorder || recorder.state === 'inactive' || recorder.state === (paused ? 'paused' : 'recording')) return;
    await new Promise<void>((resolve, reject) => {
      const event = paused ? 'pause' : 'resume';
      const done = () => { clearTimeout(timer); recorder.removeEventListener(event, done); resolve(); };
      const timer = setTimeout(() => { recorder.removeEventListener(event, done); reject(new Error('Recording pause/resume timed out')); }, 3000);
      recorder.addEventListener(event, done, { once: true });
      try { if (paused) recorder.pause(); else recorder.resume(); }
      catch (error) { clearTimeout(timer); recorder.removeEventListener(event, done); reject(error); }
    });
  }
  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (!this.recorder) return;
    this.stopping = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (this.recorder!.state !== 'inactive') this.recorder!.stop();
        const error = await Promise.race([
          this.completion!,
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Recording flush timed out')), 10000); }),
        ]);
        if (error) throw error;
      } finally { if (timer) clearTimeout(timer); }
    })();
    return this.stopping;
  }
}

// ───────────────────────────────────────────────────────────────────────
// createRecordingTap — the full browser recording tap (generic, all platforms)
// ───────────────────────────────────────────────────────────────────────

/** True when a MediaStream carries at least one non-ended audio track. */
function hasLiveAudioTrack(stream: any): boolean {
  if (!stream || typeof stream.getAudioTracks !== "function") return false;
  const tracks = stream.getAudioTracks();
  return Array.isArray(tracks) && tracks.some((t: any) => t && t.readyState !== "ended");
}

function isInjectedMediaElement(element: any): boolean {
  return element?.dataset?.tinaSilentPump === "true" || element?.dataset?.tinaInjected === "true";
}

/** Extract a playable audio MediaStream from a media element (srcObject or captureStream fallback). */
function streamFromElement(element: any): MediaStream | null {
  try {
    if (isInjectedMediaElement(element)) return null;
    const direct = element?.srcObject;
    if (direct instanceof MediaStream) {
      return hasLiveAudioTrack(direct) ? direct : null;
    }
    if (typeof element?.captureStream === "function") {
      const cap = element.captureStream();
      if (cap instanceof MediaStream && hasLiveAudioTrack(cap)) return cap;
    }
    if (typeof element?.mozCaptureStream === "function") {
      const cap = element.mozCaptureStream();
      if (cap instanceof MediaStream && hasLiveAudioTrack(cap)) return cap;
    }
  } catch { /* not probeable; skip */ }
  return null;
}

/** Collect <audio>/<video> across main document, open shadow roots, and same-origin iframes. */
function queryAllMediaElementsDeep(): HTMLMediaElement[] {
  const out: HTMLMediaElement[] = [];
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return out;
  const seen = new Set<any>();
  const add = (el: any) => {
    if (!el || seen.has(el) || isInjectedMediaElement(el)) return;
    seen.add(el);
    out.push(el as HTMLMediaElement);
  };
  const scan = (root: Document | ShadowRoot, budget: { left: number }) => {
    try {
      for (const el of Array.from(root.querySelectorAll("audio, video"))) add(el);
    } catch { /* ignore */ }
    if (budget.left <= 0) return;
    try {
      const nodes = root.querySelectorAll("*");
      const len = Math.min(nodes.length, budget.left);
      for (let i = 0; i < len; i++) {
        budget.left--;
        const sr = (nodes[i] as any)?.shadowRoot;
        if (sr) scan(sr, budget);
      }
    } catch { /* ignore */ }
  };
  const budget = { left: 4000 };
  scan(document, budget);
  try {
    for (const iframe of Array.from(document.querySelectorAll("iframe"))) {
      try {
        if (String((iframe as any)?.tagName || "").toUpperCase() !== "IFRAME") continue;
        const doc = (iframe as HTMLIFrameElement).contentDocument;
        if (doc && doc !== document) scan(doc, budget);
      } catch { /* cross-origin */ }
    }
  } catch { /* ignore */ }
  return out;
}

/** Optional passive fallback streams exposed by @tina/gmeet-capture's document-start hook
 *  (detached new Audio(), WebAudio destination tees, or passive RTC tracks). Zero cross-module coupling. */
function collectHookFallbackStreams(): MediaStream[] {
  try {
    const hook = (globalThis as any).__tinaGmeetAudioHook;
    if (hook && typeof hook.getFallbackStreams === "function") {
      const streams = hook.getFallbackStreams();
      if (Array.isArray(streams)) {
        return streams.filter((s: any) => hasLiveAudioTrack(s));
      }
    }
  } catch { /* best-effort */ }
  return [];
}

/** Snapshot current audio-bearing media elements on the page (strict unpaused first, else relaxed). */
function scanMediaElements(strictOnly = false): HTMLMediaElement[] {
  const all = queryAllMediaElementsDeep();
  const strict = all.filter((el: any) =>
    !el.paused && el.srcObject instanceof MediaStream && hasLiveAudioTrack(el.srcObject)
  ) as HTMLMediaElement[];
  if (strict.length > 0 || strictOnly) return strict;
  return all.filter((el: any) => streamFromElement(el) !== null) as HTMLMediaElement[];
}

/**
 * Find active media elements (or passive hook fallback streams) that expose audio.
 * Two-pass DOM (strict → relaxed), then passive hook fallback after native grace window.
 */
async function findAudioSources(retries = 40, delay = 250): Promise<{
  elements: HTMLMediaElement[];
  fallbackStreams: MediaStream[];
}> {
  const nativeGraceAttempts = Math.min(
    Math.max(1, Math.min(3, Math.ceil(750 / Math.max(1, delay)))),
    Math.max(1, retries - 1),
  );
  for (let i = 0; i < retries; i++) {
    const all = queryAllMediaElementsDeep();
    let els = all.filter((el: any) =>
      !el.paused && el.srcObject instanceof MediaStream && hasLiveAudioTrack(el.srcObject)
    ) as HTMLMediaElement[];
    if (els.length > 0) { blog(`[record-chunker] ${els.length} media elements (strict)`); return { elements: els, fallbackStreams: [] }; }

    els = all.filter((el: any) => streamFromElement(el) !== null) as HTMLMediaElement[];
    if (els.length > 0) { blog(`[record-chunker] ${els.length} media elements (relaxed)`); return { elements: els, fallbackStreams: [] }; }

    if (i >= nativeGraceAttempts || i === retries - 1) {
      const fb = collectHookFallbackStreams();
      if (fb.length > 0) {
        blog(`[record-chunker] ${fb.length} fallback audio stream(s) (hook)`);
        return { elements: [], fallbackStreams: fb };
      }
    }

    await new Promise((r) => setTimeout(r, delay));
  }
  return { elements: [], fallbackStreams: [] };
}

/** Mix every media element's audio (or fallback streams) into one MediaStream via a destination node,
 *  and periodically rescan so late-arriving / rotated Meet streams join the live mix and
 *  fallback recordings atomically promote once real DOM <audio> elements mount. */
async function buildCombinedStream(
  mediaElements: HTMLMediaElement[],
  rescanMs = 2000,
  fallbackStreams: MediaStream[] = [],
  fallbackRescanMs = 250,
): Promise<{ stream: MediaStream; close: () => Promise<void> }> {
  if (mediaElements.length === 0 && fallbackStreams.length === 0) {
    throw new Error("[record-chunker] no media elements to combine");
  }
  const ctx = new AudioContext();
  (ctx as any).__tinaInternalAudioCtx = true;
  if (ctx.state === "suspended" && typeof ctx.resume === "function") {
    await ctx.resume().catch(() => { /* best-effort */ });
  }
  const dest = ctx.createMediaStreamDestination();
  const connectedStreamIds = new Set<string>();
  const connectedSources = new Map<string, MediaStreamAudioSourceNode>();
  let connectedSeq = 0;
  let anchoredOnDom = mediaElements.length > 0;

  const disconnectAllSources = () => {
    for (const src of connectedSources.values()) { try { src.disconnect(); } catch { /* */ } }
    connectedSources.clear();
    connectedStreamIds.clear();
  };

  const attachStream = (s: MediaStream | null, label: string, dynamic: boolean): boolean => {
    try {
      if (!s || !hasLiveAudioTrack(s)) return false;
      const streamId = s.id || `anon-${connectedSeq}`;
      if (connectedStreamIds.has(streamId)) return false;
      const src = ctx.createMediaStreamSource(s);
      src.connect(dest);
      connectedStreamIds.add(streamId);
      connectedSources.set(streamId, src);
      connectedSeq++;
      const tracks = s.getAudioTracks().filter((t: any) => t && t.readyState !== "ended");
      const endedTracks = new Set<any>();
      const detachIfEnded = () => {
        const cur = typeof s.getAudioTracks === "function" ? s.getAudioTracks() : [];
        const check = cur.length > 0 ? cur : tracks;
        if (check.every((t: any) => !t || endedTracks.has(t) || t.readyState === "ended")) {
          connectedStreamIds.delete(streamId);
          if (connectedSources.get(streamId) === src) {
            try { src.disconnect(); } catch { /* */ }
            connectedSources.delete(streamId);
          }
        }
      };
      for (const track of tracks) {
        if (typeof track.addEventListener === "function") {
          track.addEventListener("ended", () => { endedTracks.add(track); detachIfEnded(); }, { once: true });
        }
      }
      if (dynamic) {
        blog(`[record-chunker] dynamically attached late stream ${streamId.slice(0, 12)} (active=${connectedSources.size})`);
      } else {
        blog(`[record-chunker] connected element ${label}`);
      }
      return true;
    } catch (e: any) {
      blog(`[record-chunker] could not connect element ${label}: ${e?.message || e}`);
      return false;
    }
  };

  mediaElements.forEach((element, index) => {
    attachStream(streamFromElement(element), `${index + 1}/${mediaElements.length}`, false);
  });
  fallbackStreams.forEach((s, index) => {
    attachStream(s, `fallback ${index + 1}/${fallbackStreams.length}`, false);
  });
  if (connectedSources.size === 0) { await ctx.close(); throw new Error("[record-chunker] could not connect any audio streams"); }
  blog(`[record-chunker] combined ${connectedSources.size} streams`);

  let closed = false;
  let rescanning = false;
  let rescanTimer: ReturnType<typeof setInterval> | null = null;
  let rescanIntervalMs: number | null = null;
  const effectiveFallbackRescanMs = rescanMs > 0 ? Math.max(1, Math.min(rescanMs, fallbackRescanMs)) : 0;

  const syncRescanTimer = () => {
    if (closed || rescanMs <= 0) return;
    const desiredMs = anchoredOnDom ? rescanMs : effectiveFallbackRescanMs;
    if (rescanTimer !== null && rescanIntervalMs === desiredMs) return;
    if (rescanTimer !== null) {
      clearInterval(rescanTimer);
      rescanTimer = null;
    }
    rescanIntervalMs = desiredMs;
    rescanTimer = setInterval(runRescan, desiredMs);
  };

  const runRescan = () => {
    if (closed || rescanning) return;
    rescanning = true;
    try {
      if (ctx.state === "suspended" && typeof ctx.resume === "function") {
        void ctx.resume().catch(() => { /* best-effort */ });
      }
      // 1. Always prefer live DOM <audio>/<video> elements: if recording started on hook fallback
      //    (e.g. WebAudio on Chromium 160 before DOM <audio> mounted), promote atomically to strict
      //    unpaused DOM elements and tear down old fallback sources so recording never goes silent or double-mixes.
      const domElements = scanMediaElements(!anchoredOnDom);
      if (domElements.length > 0) {
        const promotingFromFallback = !anchoredOnDom;
        if (promotingFromFallback) {
          disconnectAllSources();
        }
        let attachedNow = 0;
        for (const el of domElements) {
          if (attachStream(streamFromElement(el), promotingFromFallback ? "dom-promoted" : "dynamic", true)) {
            attachedNow++;
          }
        }
        if (connectedSources.size > 0) {
          anchoredOnDom = true;
          syncRescanTimer();
          if (promotingFromFallback) {
            blog(`[record-chunker] promoted recording from fallback to dom (${attachedNow} stream(s))`);
          }
          return;
        }
        // Every DOM candidate failed to connect — fall through to fallback recovery in this same tick.
      }
      // 2. Fallback path: either still anchored on hook fallback, or all DOM streams ended/vanished.
      if (!anchoredOnDom || connectedSources.size === 0) {
        const wasDom = anchoredOnDom;
        let attachedFb = 0;
        for (const s of collectHookFallbackStreams()) {
          if (attachStream(s, "dynamic-fallback", true)) attachedFb++;
        }
        if (attachedFb > 0) {
          anchoredOnDom = false;
          syncRescanTimer();
          if (wasDom) {
            blog(`[record-chunker] fell back to hook audio (${attachedFb} stream(s))`);
          }
        }
      }
    } catch { /* rescan is best-effort */ } finally {
      rescanning = false;
    }
  };

  let unsubscribeMediaChange: (() => void) | null = null;
  try {
    const hook = (globalThis as any).__tinaGmeetAudioHook;
    if (hook && typeof hook.onMediaChange === "function") {
      unsubscribeMediaChange = hook.onMediaChange(runRescan);
    }
  } catch { /* best-effort */ }
  syncRescanTimer();

  return {
    stream: dest.stream,
    close: async () => {
      closed = true;
      if (unsubscribeMediaChange) {
        try { unsubscribeMediaChange(); } catch { /* ignore */ }
        unsubscribeMediaChange = null;
      }
      if (rescanTimer !== null) { clearInterval(rescanTimer); rescanTimer = null; }
      rescanIntervalMs = null;
      disconnectAllSources();
      dest.stream.getTracks().forEach(t => t.stop());
      await ctx.close();
    },
  };
}

/** Options for createRecordingTap — combine all audio elements then optionally override. */
export interface CreateRecordingTapOptions extends RecordingTapOptions {
  /** Provide a ready stream to record (e.g. the mixed-lane tab stream); else all audio elements are combined. */
  stream?: MediaStream;
  /** Interval (ms) to rescan for newly created/rotated media elements when combining page audio. Default 2000. */
  rescanMs?: number;
  /** Faster promotion poll (ms) while anchored on hook fallback (e.g. WebAudio before DOM mounts). Default 250. */
  fallbackRescanMs?: number;
  /** Retry delay (ms) while waiting for initial audio elements / fallback streams. Default 250. */
  findDelayMs?: number;
}

/**
 * The browser recording tap, used by BOTH lanes (gmeet, teams) and both hosts
 * (bot, extension): find every audio element → combine → `MediaRecorderChunker`
 * → recording.v1 chunks via `onChunk`. Recording is platform-agnostic — it
 * records the whole meeting mix — so this is ONE generic tap, not per-lane.
 * (Zoom records via node PulseAudio in @tina/recording, no browser tap.)
 *
 * Pass `opts.stream` to record a ready stream directly (skips the element
 * combine); otherwise it finds + combines the page's audio elements.
 */
export function createRecordingTap(opts: CreateRecordingTapOptions): RecordingTap {
  let chunker: MediaRecorderChunker | null = null;
  let cancelled = false;
  let starting: Promise<void> | null = null;
  let closeCombined: (() => Promise<void>) | undefined;
  return {
    async start(): Promise<void> {
      if (starting) return starting;
      starting = (async () => {
        let stream = opts.stream;
        if (!stream) {
          const delay = opts.findDelayMs ?? 250;
          const retries = opts.findDelayMs !== undefined ? 5 : 40;
          const { elements, fallbackStreams } = await findAudioSources(retries, delay);
          if (elements.length === 0 && fallbackStreams.length === 0) {
            blog("[record-chunker] no media elements — cannot record");
            return;
          }
          if (cancelled) return;
          const combined = await buildCombinedStream(
            elements,
            opts.rescanMs ?? 2000,
            fallbackStreams,
            opts.fallbackRescanMs ?? 250,
          );
          stream = combined.stream;
          closeCombined = combined.close;
        }
        if (cancelled) return;
        chunker = new MediaRecorderChunker({
          stream,
          timesliceMs: opts.timesliceMs ?? 15000,
          onChunk: opts.onChunk,
          onStarted: opts.onStarted,
        });
        await chunker.start();
      })();
      return starting;
    },
    async pause(): Promise<void> { await starting; await chunker?.pause(); },
    async resume(): Promise<void> { await starting; await chunker?.resume(); },
    async stop(): Promise<void> {
      cancelled = true;
      try { await starting; await chunker?.stop(); }
      finally { chunker = null; await closeCombined?.(); closeCombined = undefined; }
    },
  };
}
