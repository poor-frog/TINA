import type { NextRequest } from "next/server";

export const dynamic = "force-dynamic";

const ALLOWED_PATHS = [
  /^auth\/me$/,
  /^meetings(?:\/.+)?$/,
  /^bots(?:\/.+)?$/,
  /^transcripts\/.+$/,
  /^agent\/meeting-translations\/.+$/,
  /^agent\/workspace\/meeting-knowledge\/[1-9]\d*(?:\/ask|\/facts\/review|\/answers\/[a-f0-9]{32}\/apply)?$/,
];

const FORWARDED_REQUEST_HEADERS = [
  "accept",
  "origin",
  "access-control-request-method",
  "access-control-request-headers",
  "authorization",
  "x-api-key",
] as const;

const PASSTHROUGH_RESPONSE_HEADERS = [
  "content-type",
  "vary",
  "retry-after",
] as const;

function gatewayUrl(): string {
  return (process.env.GATEWAY_URL || "http://127.0.0.1:18056").replace(/\/$/, "");
}

function isAllowedExtensionPath(segments: string[]): string | null {
  if (!segments.length || segments.some((seg) => !seg || seg === "." || seg === ".." || /[/%\\?#\x00-\x1f\x7f]/.test(seg))) {
    return null;
  }
  const joined = segments.join("/");
  return ALLOWED_PATHS.some((pattern) => pattern.test(joined)) ? joined : null;
}

function pumpSseStream(
  upstreamBody: ReadableStream<Uint8Array>,
  abort: AbortController,
  cleanup: () => void,
): ReadableStream<Uint8Array> {
  const reader = upstreamBody.getReader();
  const onAbort = () => {
    reader.cancel().catch(() => {});
  };
  let cleaned = false;
  const finish = () => {
    if (cleaned) return;
    cleaned = true;
    abort.signal.removeEventListener("abort", onAbort);
    cleanup();
  };
  if (abort.signal.aborted) {
    onAbort();
  } else {
    abort.signal.addEventListener("abort", onAbort, { once: true });
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (err) {
        finish();
        if (abort.signal.aborted) {
          try {
            controller.close();
          } catch {
            // Stream already closed.
          }
          return;
        }
        controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      abort.abort(reason);
      reader.cancel(reason).catch(() => {});
    },
  });
}

/** Proxy allowlisted `/extension-api/*` calls to the Gateway without leaking browser session cookies or server keys. */
async function forward(req: NextRequest, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const joined = isAllowedExtensionPath((await params).path);
  if (!joined) {
    return new Response(JSON.stringify({ detail: "Not Found" }), {
      status: 404,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }

  const headers: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = req.headers.get(name);
    if (value) headers[name] = value;
  }

  // Tie client disconnect abort to idempotent GET requests (especially SSE streams) so upstream
  // Gateway/agent-api streams tear down immediately instead of leaking zombie Redis subscribers.
  let getAbort: AbortController | undefined;
  let cleanupAbort = () => {};
  if (req.method === "GET") {
    getAbort = new AbortController();
    const clientSignal = req.signal;
    if (clientSignal) {
      if (clientSignal.aborted) {
        return new Response(null, { status: 499, headers: { "Cache-Control": "no-store" } });
      }
      const onClientGone = () => getAbort?.abort();
      clientSignal.addEventListener("abort", onClientGone, { once: true });
      cleanupAbort = () => clientSignal.removeEventListener("abort", onClientGone);
    }
  }

  const init: RequestInit = {
    method: req.method,
    headers,
    cache: "no-store",
    ...(getAbort ? { signal: getAbort.signal } : {}),
  };
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS" && req.method !== "DELETE") {
    const body = await req.text();
    if (body) {
      init.body = body;
      headers["Content-Type"] = req.headers.get("content-type") || "application/json";
    }
  }

  try {
    const upstream = await fetch(`${gatewayUrl()}/${joined}${req.nextUrl.search}`, init);
    const responseHeaders = new Headers({ "Cache-Control": "no-store" });
    for (const name of PASSTHROUGH_RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value) responseHeaders.set(name, value);
    }
    upstream.headers.forEach((value, name) => {
      if (name.toLowerCase().startsWith("access-control-")) {
        responseHeaders.set(name, value);
      }
    });

    if (upstream.status === 204 || upstream.status === 205 || upstream.status === 304) {
      cleanupAbort();
      return new Response(null, { status: upstream.status, headers: responseHeaders });
    }

    const contentType = upstream.headers.get("content-type") || "";
    if (contentType.toLowerCase().includes("text/event-stream")) {
      responseHeaders.set("Content-Type", contentType);
      responseHeaders.set("Cache-Control", "no-cache, no-store");
      responseHeaders.set("Connection", "keep-alive");
      responseHeaders.set("X-Accel-Buffering", "no");
      const body = upstream.body && getAbort
        ? pumpSseStream(upstream.body, getAbort, cleanupAbort)
        : upstream.body;
      if (!body) cleanupAbort();
      return new Response(body, { status: upstream.status, headers: responseHeaders });
    }

    const text = await upstream.text();
    cleanupAbort();
    return new Response(text, { status: upstream.status, headers: responseHeaders });
  } catch (err) {
    cleanupAbort();
    if (req.signal?.aborted) {
      return new Response(null, { status: 499, headers: { "Cache-Control": "no-store" } });
    }
    console.error(`[extension-api] upstream error for ${req.method} /${joined}`, err);
    return new Response(JSON.stringify({ error: "upstream_error" }), {
      status: 502,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
}

export { forward as GET, forward as POST, forward as DELETE, forward as OPTIONS };
