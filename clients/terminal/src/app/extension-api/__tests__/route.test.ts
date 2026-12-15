// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

import { DELETE, GET, OPTIONS, POST } from "../[...path]/route";

function makeReq(
  method: string,
  headers: Record<string, string> = {},
  { search = "", body = "", signal }: { search?: string; body?: string; signal?: AbortSignal } = {},
): NextRequest {
  return {
    method,
    headers: new Headers(headers),
    nextUrl: { search },
    signal,
    text: async () => body,
  } as unknown as NextRequest;
}

const ctx = (...path: string[]) => ({ params: Promise.resolve({ path }) });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("/extension-api proxy", () => {
  it("strips /extension-api, forwards extension auth & CORS headers, and never injects cookies or server keys", async () => {
    vi.stubEnv("GATEWAY_URL", "http://core.tina-staging.local:8000");
    vi.stubEnv("TINA_API_KEY", "server-secret-must-not-leak");
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ meetings: [] }), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        Vary: "Origin",
      },
    }));
    vi.stubGlobal("fetch", fetchSpy);

    const req = makeReq("GET", {
      Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      Authorization: "Bearer " + "x".repeat(43),
      Cookie: "tina-token=browser-cookie-must-not-forward",
    }, { search: "?limit=20" });

    const res = await GET(req, ctx("meetings"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ meetings: [] });
    expect(res.headers.get("access-control-allow-origin")).toBe("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(res.headers.get("cache-control")).toBe("no-store");

    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("http://core.tina-staging.local:8000/meetings?limit=20");
    const sent = init.headers as Record<string, string>;
    expect(sent.authorization).toBe("Bearer " + "x".repeat(43));
    expect(sent.origin).toBe("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(sent["x-api-key"]).toBeUndefined();
    expect(sent.cookie).toBeUndefined();
  });

  it("forwards OPTIONS preflight and POST /agent/workspace/meeting-knowledge/:id/ask bodies cleanly", async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(null, {
        status: 200,
        headers: { "Access-Control-Allow-Origin": "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "Access-Control-Allow-Methods": "GET, POST, DELETE" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ answer: "ok" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));
    vi.stubGlobal("fetch", fetchSpy);

    const optRes = await OPTIONS(makeReq("OPTIONS", {
      Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "authorization,content-type",
    }), ctx("agent", "workspace", "meeting-knowledge", "42", "ask"));
    expect(optRes.status).toBe(200);
    expect(optRes.headers.get("access-control-allow-methods")).toBe("GET, POST, DELETE");

    const postRes = await POST(makeReq("POST", {
      Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      Authorization: "Bearer " + "y".repeat(43),
      "Content-Type": "application/json",
    }, { body: JSON.stringify({ question: "summary?" }) }), ctx("agent", "workspace", "meeting-knowledge", "42", "ask"));
    expect(postRes.status).toBe(200);
    expect(await postRes.json()).toEqual({ answer: "ok" });
  });

  it("forwards DELETE 204 without crashing and blocks unallowlisted Gateway routes", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchSpy);

    const okDel = await DELETE(makeReq("DELETE"), ctx("bots", "google_meet", "abc-defg-hij"));
    expect(okDel.status).toBe(204);

    const blocked = await GET(makeReq("GET"), ctx("agent", "chat"));
    expect(blocked.status).toBe(404);
    const blockedKnowledge = await POST(makeReq("POST"), ctx("agent", "workspace", "meeting-knowledge", "42", "delete"));
    expect(blockedKnowledge.status).toBe(404);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("streams text/event-stream immediately without buffering and preserves CORS headers", async () => {
    const encoder = new TextEncoder();
    let upstreamCancelled = false;
    let upstreamSignal: AbortSignal | undefined;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"type":"translation","snapshot":{"meeting_id":88}}\n\n'));
        // Intentionally leave stream open (infinite SSE) — buffering with .text() would hang forever.
      },
      cancel() {
        upstreamCancelled = true;
      },
    });
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      upstreamSignal = init?.signal ?? undefined;
      return new Response(upstreamBody, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Access-Control-Allow-Origin": "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          Vary: "Origin",
        },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const clientAbort = new AbortController();
    const res = await GET(
      makeReq(
        "GET",
        {
          Accept: "text/event-stream",
          Origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          Authorization: "Bearer " + "z".repeat(43),
        },
        { signal: clientAbort.signal },
      ),
      ctx("agent", "meeting-translations", "88", "stream"),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("access-control-allow-origin")).toBe("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(res.headers.get("vary")).toBe("Origin");
    expect(res.headers.get("cache-control")).toBe("no-cache, no-store");
    expect(res.headers.get("x-accel-buffering")).toBe("no");

    const [, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).accept).toBe("text/event-stream");
    expect(upstreamSignal).toBeDefined();
    expect(upstreamSignal?.aborted).toBe(false);

    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe('data: {"type":"translation","snapshot":{"meeting_id":88}}\n\n');

    // Cancelling the downstream response tears down the upstream fetch & reader cleanly.
    await reader.cancel("client_closed");
    expect(upstreamSignal?.aborted).toBe(true);
    expect(upstreamCancelled).toBe(true);
  });

  it("propagates req.signal abort to upstream fetch so disconnected SSE clients never leak zombies", async () => {
    const encoder = new TextEncoder();
    let upstreamSignal: AbortSignal | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
        controller.enqueue(encoder.encode(": keepalive\n\n"));
      },
    });
    const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
      upstreamSignal = init?.signal ?? undefined;
      upstreamSignal?.addEventListener("abort", () => {
        streamController?.error(new DOMException("Aborted", "AbortError"));
      });
      return new Response(upstreamBody, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const clientAbort = new AbortController();
    const res = await GET(
      makeReq("GET", { Accept: "text/event-stream" }, { signal: clientAbort.signal }),
      ctx("agent", "meeting-translations", "88", "stream"),
    );

    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe(": keepalive\n\n");

    // Client socket drops mid-stream -> upstream signal aborts immediately and stream closes cleanly.
    clientAbort.abort();
    expect(upstreamSignal?.aborted).toBe(true);
    const next = await reader.read();
    expect(next.done).toBe(true);
  });

  it("returns 499 without upstream error logging when req.signal aborts before headers arrive", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => {
      markFetchStarted = resolve;
    });
    const fetchSpy = vi.fn((_url: string, init?: RequestInit) => {
      markFetchStarted();
      return new Promise<Response>((_resolve, reject) => {
        if (init?.signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    vi.stubGlobal("fetch", fetchSpy);

    const clientAbort = new AbortController();
    const pending = GET(
      makeReq("GET", { Accept: "text/event-stream" }, { signal: clientAbort.signal }),
      ctx("agent", "meeting-translations", "88", "stream"),
    );
    await fetchStarted;
    clientAbort.abort();
    const res = await pending;
    expect(res.status).toBe(499);
    expect(errSpy).not.toHaveBeenCalled();

    // Already-aborted GET short-circuits without dispatching an upstream fetch.
    const preAborted = await GET(
      makeReq("GET", { Accept: "text/event-stream" }, { signal: clientAbort.signal }),
      ctx("agent", "meeting-translations", "88", "stream"),
    );
    expect(preAborted.status).toBe(499);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
