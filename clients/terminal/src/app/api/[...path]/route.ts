/** The ONE proxy — a single catch-all that forwards every /api/* call to the right backend,
 *  keeping hosts + keys server-side. It replaces the ~9 near-identical thin route files.
 *
 *  Path-based routing (the architecture seam — two domains behind ONE authenticated edge, the gateway):
 *    • meetings · transcripts · recordings · bots  → the gateway ROOT paths (/meetings, /transcripts/{…}, /recordings, /bots),
 *      where meeting-api is fronted.
 *    • everything else (chat · sessions · routines · workspace · models · …) → the gateway's /agent/*
 *      prefix, where agent-api is fronted.
 *  BOTH carry the per-user X-API-Key (cookie token → TINA_API_KEY → TINA_BOT_API_KEY). The gateway
 *  resolves it → user and injects X-User-Id downstream, so agent-api derives `subject` from identity
 *  (the client never sends one — P20 scope). The terminal never reaches agent-api directly.
 *
 *  Carries through: the path after /api/, the query string, the request body, and the upstream
 *  status + JSON. SSE (/api/chat, /api/meeting/stream) and the workspace KG reader (/api/workspace/[...seg])
 *  stay as their own files — they need streaming / segment-specific shaping (all → the gateway).
 */
import type { NextRequest } from "next/server";
import { resolveApiKey } from "../proxyAuth";
import { MEETINGS_DOMAIN, refusedInMeetingsMode } from "../proxyMode";
import { canUseWorkspacePilot } from "../auth/workspacePilot";

export const dynamic = "force-dynamic";

const GATEWAY_URL = (process.env.GATEWAY_URL || "http://127.0.0.1:18056").replace(/\/$/, "");

// Two domains behind ONE authenticated edge (the gateway):
//   • meetings · transcripts · recordings · bots  → the gateway ROOT (/meetings, …) — meeting-api behind it.
//   • everything else (chat · sessions · routines · workspace · models · …) → the gateway's /agent/*
//     prefix — agent-api behind it.
// BOTH carry the per-user X-API-Key; the gateway resolves it → user and injects X-User-Id downstream,
// so the client never sends a `subject` (scope is server-derived — P20). agent-api is never reached directly.
// MEETINGS_DOMAIN (the meetings-vs-agent split) lives in ../proxyMode — shared with the meetings-only gate.

/** Resolve the upstream URL + headers for a captured /api/<path...> request. Every call carries the
 *  per-user X-API-Key (cookie token → TINA_API_KEY → TINA_BOT_API_KEY) to the single gateway edge. */
async function upstreamFor(path: string, search: string): Promise<{ url: string; headers: HeadersInit }> {
  const base = MEETINGS_DOMAIN.test(path) ? `${GATEWAY_URL}/${path}` : `${GATEWAY_URL}/agent/${path}`;
  return { url: `${base}${search}`, headers: { "X-API-Key": await resolveApiKey() } };
}

function pumpSseStream(upstreamBody: ReadableStream<Uint8Array>, abort: AbortController, cleanup: () => void): ReadableStream<Uint8Array> {
  const reader = upstreamBody.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          cleanup();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        cleanup();
        controller.error(err);
      }
    },
    cancel(reason) {
      cleanup();
      abort.abort(reason);
      reader.cancel(reason).catch(() => {});
    },
  });
}

const UNSAFE_SEG_CHAR_RE = /[\/\\?#\x00-\x1f\x7f]/;
const UNSAFE_DOUBLE_ENCODED_RE = /%(?:2e|2f|5c|3f|23)/i;

function isSafeProxyPath(path: string[]): boolean {
  if (path.length === 0) return false;
  const isTranscriptSegmentRoute =
    (path.length === 5 || (path.length === 6 && path[5] === "audio"))
    && path[0] === "transcripts"
    && path[1] === "by-id"
    && /^[1-9]\d*$/.test(path[2])
    && (path[3] === "segments" || path[3] === "alignment");

  for (let i = 0; i < path.length; i++) {
    const seg = path[i];
    if (!seg || seg === "." || seg === ".." || UNSAFE_DOUBLE_ENCODED_RE.test(seg)) return false;
    if (isTranscriptSegmentRoute && i === 4) {
      // Allow slash-containing segment_ids on the narrow transcript segment/alignment routes only,
      // while still rejecting empty/dot sub-segments, backslashes, query/hash, and control chars.
      if (/[\\?#\x00-\x1f\x7f]/.test(seg)) return false;
      const parts = seg.split("/");
      if (parts.some((p) => !p || p === "." || p === "..")) return false;
      continue;
    }
    if (UNSAFE_SEG_CHAR_RE.test(seg)) return false;
  }
  return true;
}

async function forward(req: NextRequest, params: Promise<{ path: string[] }>): Promise<Response> {
  const { path } = await params;
  if (!isSafeProxyPath(path)) {
    return new Response(null, { status: 404 });
  }
  const joined = path.join("/");
  const encodedPath = path.map(encodeURIComponent).join("/");
  // Meetings-only mode (NEXT_PUBLIC_TERMINAL_MODE=meetings): the agent branch is refused at the edge —
  // hiding the surfaces client-side is not enough, a hand-crafted request must not reach agent-api.
  if (refusedInMeetingsMode(joined) || (!MEETINGS_DOMAIN.test(joined) && !(await canUseWorkspacePilot(joined)))) {
    return new Response(JSON.stringify({ error: "not_found", detail: "agent endpoints are disabled in meetings mode" }), { status: 404, headers: { "Content-Type": "application/json" } });
  }
  const { url, headers } = await upstreamFor(encodedPath, req.nextUrl.search);

  const requestHeaders = { ...headers } as Record<string, string>;
  const rangeHeader = req.headers.get("range");
  if (rangeHeader) requestHeaders.Range = rangeHeader;
  // Tie client disconnect abort to idempotent GET requests (including SSE streams) and stateless
  // voice preview synthesis so cancelling a preview stops upstream TTS immediately.
  let getAbort: AbortController | undefined;
  let cleanupAbort = () => {};
  const cancellableRequest = req.method === "GET" || (req.method === "POST" && joined === "bots/voice/preview");
  if (cancellableRequest && req.signal) {
    getAbort = new AbortController();
    const onClientGone = () => getAbort?.abort();
    if (req.signal.aborted) {
      getAbort.abort();
    } else {
      req.signal.addEventListener("abort", onClientGone, { once: true });
      cleanupAbort = () => req.signal.removeEventListener("abort", onClientGone);
    }
  }
  const init: RequestInit = { method: req.method, headers: requestHeaders, cache: "no-store", ...(getAbort ? { signal: getAbort.signal } : {}) };
  if (req.method !== "GET" && req.method !== "DELETE") {
    const body = await req.text();
    if (body) {
      init.body = body;
      (init.headers as Record<string, string>)["Content-Type"] = "application/json";
    }
  }

  try {
    const upstream = await fetch(url, init);
    const contentType = upstream.headers.get("Content-Type") || "";
    if (contentType.includes("text/event-stream")) {
      const body = upstream.body && getAbort ? pumpSseStream(upstream.body, getAbort, cleanupAbort) : upstream.body;
      if (!body) cleanupAbort();
      return new Response(body, {
        status: upstream.status,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "Connection": "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }
    cleanupAbort();

    // 204/205/304 are null-body statuses: new Response(body, …) throws for them (undici),
    // which would land in the catch below and turn a successful DELETE into a 502.
    if (upstream.status === 204 || upstream.status === 205 || upstream.status === 304) {
      return new Response(null, { status: upstream.status, headers: { "Cache-Control": "no-cache" } });
    }

    if (contentType.startsWith("audio/") || contentType.startsWith("video/") || contentType === "application/octet-stream") {
      const mediaHeaders = new Headers({ "Content-Type": contentType, "Cache-Control": "no-store" });
      for (const name of ["content-length", "content-range", "accept-ranges", "content-disposition", "etag", "last-modified", "x-voice-audio-cache"]) {
        const value = upstream.headers.get(name);
        if (value) mediaHeaders.set(name, value);
      }
      return new Response(upstream.body, { status: upstream.status, headers: mediaHeaders });
    }

    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: { "Content-Type": contentType || "application/json", "Cache-Control": "no-cache" },
    });
  } catch (err) {
    cleanupAbort();
    // upstream unreachable (gateway down / DNS). FAIL-LOUD (P18): return a real error body + 502 so the
    // client surfaces "backend unreachable" — never a silent empty {} that masquerades as "no data".
    const detail = err instanceof Error && err.message ? err.message : "upstream unreachable";
    return new Response(JSON.stringify({ error: "upstream_unreachable", detail }), { status: 502, headers: { "Content-Type": "application/json" } });
  }
}

type Ctx = { params: Promise<{ path: string[] }> };

export const GET = (req: NextRequest, ctx: Ctx) => forward(req, ctx.params);
export const POST = (req: NextRequest, ctx: Ctx) => forward(req, ctx.params);
export const PUT = (req: NextRequest, ctx: Ctx) => forward(req, ctx.params);
export const PATCH = (req: NextRequest, ctx: Ctx) => forward(req, ctx.params);
export const DELETE = (req: NextRequest, ctx: Ctx) => forward(req, ctx.params);
