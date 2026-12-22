import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startStreamingDictation, type StreamingDictation } from "../micDictation";
import { browserAsrTimings } from "../../lib/asrTelemetry";

const response = (text: string, words: { word: string; start: number; end: number }[] = []) =>
  new Response(JSON.stringify({ text, words }), { headers: { "Content-Type": "application/json" } });

describe("streaming dictation audio ownership", () => {
  let processor: { onaudioprocess: ((event: { inputBuffer: { getChannelData(): Float32Array } }) => void) | null };
  let windows: number[];
  let dictation: StreamingDictation | undefined;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    windows = [];
    dictation = undefined;
    processor = { onaudioprocess: null };
    vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: vi.fn() }],
    }) } });
    vi.stubGlobal("AudioContext", class {
      destination = {};
      createMediaStreamSource() { return { connect() {} }; }
      createScriptProcessor() { return Object.assign(processor, { connect() {}, disconnect() {} }); }
      async resume() {}
      async close() {}
    });
    fetchMock = vi.fn(async (_url: string, init: { body: ArrayBuffer }) => {
      windows.push((init.body.byteLength - 44) / 32000);
      return response(`window ${windows.length}`);
    });
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    dictation?.cancel();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const feed = (seconds: number) => processor.onaudioprocess!({
    inputBuffer: { getChannelData: () => new Float32Array(seconds * 16000) },
  });

  it("caps text-only requests at 25 seconds and retains the tail", async () => {
    const onUpdate = vi.fn();
    dictation = await startStreamingDictation({ onUpdate });
    feed(2);
    await vi.advanceTimersByTimeAsync(2500);
    feed(30);
    await vi.advanceTimersByTimeAsync(2500);
    expect(onUpdate).toHaveBeenLastCalledWith("window 2", "");
    expect(await dictation.stop()).toBe("window 2 window 3");
    expect(windows).toEqual([2, 25, 7]);
    expect(fetchMock.mock.calls[2][0]).toContain("prompt=window%202");
  });

  it("preserves audio captured while a text-only window is in flight", async () => {
    let finish!: (value: Response) => void;
    fetchMock.mockImplementationOnce((_url: string, init: { body: ArrayBuffer }) => {
      windows.push((init.body.byteLength - 44) / 32000);
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    dictation = await startStreamingDictation();
    feed(25);
    await vi.advanceTimersByTimeAsync(2500);
    feed(3);
    finish(response("first window"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await dictation.stop()).toBe("first window window 2");
    expect(windows).toEqual([25, 3]);
  });

  it("flushes a long backlog in bounded windows on stop", async () => {
    dictation = await startStreamingDictation();
    feed(60);
    expect(await dictation.stop()).toBe("window 1 window 2 window 3");
    expect(windows).toEqual([25, 25, 10]);
  });

  it("consumes a silent capped window without stranding following speech", async () => {
    fetchMock.mockImplementationOnce(async (_url: string, init: { body: ArrayBuffer }) => {
      windows.push((init.body.byteLength - 44) / 32000);
      return response("");
    });
    dictation = await startStreamingDictation();
    feed(25);
    await vi.advanceTimersByTimeAsync(2500);
    feed(1);
    expect(await dictation.stop()).toBe("window 2");
    expect(windows).toEqual([25, 1]);
  });

  it("continues confirming timestamped words and retains unconfirmed audio", async () => {
    const results = [
      response("hello", [{ word: "hello", start: 0, end: 1 }]),
      response("hello world", [{ word: "hello", start: 0, end: 1 }, { word: " world", start: 1, end: 2 }]),
      response("world"),
    ];
    fetchMock.mockImplementation(async (_url: string, init: { body: ArrayBuffer }) => {
      windows.push((init.body.byteLength - 44) / 32000);
      return results.shift()!;
    });
    const onUpdate = vi.fn();
    dictation = await startStreamingDictation({ onUpdate });
    feed(2);
    await vi.advanceTimersByTimeAsync(2500);
    feed(1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(onUpdate).toHaveBeenLastCalledWith("hello", "world");
    expect(await dictation.stop()).toBe("hello world");
    expect(windows).toEqual([2, 3, 2]);
  });

  it("preserves the latest visible tail if final transcription fails", async () => {
    const onUpdate = vi.fn();
    const onError = vi.fn();
    const hello = { word: "hello", start: 0, end: 1 };
    fetchMock
      .mockResolvedValueOnce(response("hello", [hello]))
      .mockResolvedValueOnce(response("hello world", [hello, { word: " world", start: 1, end: 2 }]))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Transcription timed out" }), { status: 502 }));
    dictation = await startStreamingDictation({ onUpdate, onError });
    feed(2);
    await vi.advanceTimersByTimeAsync(2500);
    feed(1);
    await vi.advanceTimersByTimeAsync(2500);
    expect(await dictation.stop()).toBe("hello world");
    expect(onUpdate).toHaveBeenLastCalledWith("hello", "world");
    expect(onError).toHaveBeenCalledWith("Transcription timed out");
  });

  it("aborts the final request on cancel without publishing an error or a late update", async () => {
    const onUpdate = vi.fn();
    const onError = vi.fn();
    const request = vi.fn((_url: string, { signal }: RequestInit) => new Promise<Response>((_, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    }));
    fetchMock.mockImplementationOnce(request);
    dictation = await startStreamingDictation({ onUpdate, onError });
    feed(2);
    const final = dictation.stop();
    await Promise.resolve();
    const signal = request.mock.calls[0][1].signal;
    expect(signal?.aborted).toBe(false);
    dictation.cancel();
    expect(signal?.aborted).toBe(true);
    expect(await final).toBe("");
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it("retains HTTP timing without reporting a background frame as UI latency", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const requestId = "22222222-2222-4222-8222-222222222222";
    fetchMock.mockImplementationOnce(async () => {
      const result = response("speech"); result.headers.set("X-ASR-Request-ID", requestId); return result;
    });
    dictation = await startStreamingDictation(); feed(2);
    await vi.advanceTimersByTimeAsync(2500);
    const sample = browserAsrTimings().find((row) => row.request_id === requestId)!;
    expect(sample.http_ms).toBeGreaterThanOrEqual(0);
    expect(sample.frame_ms).toBeNull();
  });

  it("updates the same HTTP request with its foreground frame measurement", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const requestId = "33333333-3333-4333-8333-333333333333";
    fetchMock.mockImplementationOnce(async () => {
      const result = response("speech"); result.headers.set("X-ASR-Request-ID", requestId); return result;
    });
    dictation = await startStreamingDictation(); feed(2);
    await vi.advanceTimersByTimeAsync(2532);
    const samples = browserAsrTimings().filter((row) => row.request_id === requestId);
    expect(samples).toHaveLength(1);
    expect(samples[0].frame_ms).not.toBeNull();
  });

  it("reports real PCM RMS levels when AnalyserNode is absent and returns null after cancel", async () => {
    dictation = await startStreamingDictation();
    // Silence stays at zero
    feed(1);
    const silentLevels = dictation.getLevels!(16)!;
    expect(silentLevels).toHaveLength(16);
    expect(Array.from(silentLevels).every((v) => v === 0)).toBe(true);

    // Speech amplitude drives symmetric non-zero bar levels
    const loud = new Float32Array(16000);
    for (let i = 0; i < loud.length; i++) loud[i] = Math.sin(i * 0.2) * 0.25;
    processor.onaudioprocess!({ inputBuffer: { getChannelData: () => loud } });
    const activeLevels = dictation.getLevels!(16)!;
    expect(activeLevels[7]).toBeGreaterThan(0.5);
    expect(activeLevels[0]).toBeLessThan(activeLevels[7]);
    expect(activeLevels[0]).toBeCloseTo(activeLevels[15], 4);

    dictation.cancel();
    expect(dictation.getLevels!(16)).toBeNull();
  });

  it("reads real AnalyserNode frequency bands symmetrically and disconnects cleanly on cancel", async () => {
    let analyserDisconnected = false;
    let bins = new Uint8Array(128);
    vi.stubGlobal("AudioContext", class {
      sampleRate = 16000;
      destination = {};
      createMediaStreamSource() { return { connect() {} }; }
      createScriptProcessor() { return Object.assign(processor, { connect() {}, disconnect() {} }); }
      createAnalyser() {
        return {
          fftSize: 256,
          smoothingTimeConstant: 0.7,
          frequencyBinCount: 128,
          getByteFrequencyData(out: Uint8Array) { out.set(bins); },
          disconnect() { analyserDisconnected = true; },
        };
      }
      async resume() {}
      async close() {}
    });

    dictation = await startStreamingDictation();
    // Background noise below floor stays flat at 0
    bins.fill(5);
    expect(Array.from(dictation.getLevels!(16)!).every((v) => v === 0)).toBe(true);

    // Energy concentrated in mid speech bins (~500–1200 Hz)
    bins.fill(0);
    for (let k = 8; k <= 18; k++) bins[k] = 220;
    const speechLevels = dictation.getLevels!(16)!;
    expect(Math.max(...Array.from(speechLevels))).toBeGreaterThan(0.7);
    expect(speechLevels[7]).toBeCloseTo(speechLevels[8], 4);
    expect(speechLevels[0]).toBeCloseTo(speechLevels[15], 4);

    dictation.cancel();
    expect(analyserDisconnected).toBe(true);
    expect(dictation.getLevels!(16)).toBeNull();
  });
});
