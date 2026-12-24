import { createHmac } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { currentUser } from "../../tokens/currentUser";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

async function proxy(req: NextRequest, write: boolean) {
  if (write) {
    let refused = req.headers.get("sec-fetch-site") === "cross-site";
    try {
      const origin = req.headers.get("origin");
      if (origin) {
        const source = new URL(origin), target = new URL(req.url);
        const host = req.headers.get("host") || target.host;
        target.host = host;
        // Behind a TLS-terminating proxy, the internal request URL may still be HTTP.
        const configured = process.env.NEXTAUTH_URL || "";
        const publicUrl = URL.canParse(configured) ? new URL(configured) : null;
        const expected = publicUrl?.host === host.toLowerCase() ? publicUrl : target;
        const local = (host: string) => ["localhost", "127.0.0.1", "[::1]"].includes(host);
        refused ||= source.origin !== expected.origin && !(local(source.hostname) && local(expected.hostname)
          && source.port === expected.port && source.protocol === expected.protocol);
      }
    } catch { refused = true; }
    if (refused) return NextResponse.json({ detail: "Origin refused" }, { status: 403, headers });
  }
  const user = await currentUser();
  if (!user.ok) return NextResponse.json({ detail: "Sign in to control transcription" }, { status: 401, headers });
  const base = (process.env.TINA_ASR_CONTROL_URL || "").replace(/\/+$/, "");
  const secret = process.env.TINA_INTERNAL_API_SECRET || "";
  if (!base || !secret) return NextResponse.json({ detail: "ASR controller is not configured; run make all" }, { status: 503, headers });
  try {
    let body: string | undefined;
    if (write) {
      const length = Number(req.headers.get("content-length") || 0);
      if (Number.isFinite(length) && length > 1024) return NextResponse.json({ detail: "Request too large" }, { status: 413, headers });
      if (!req.body) return NextResponse.json({ detail: "Invalid request" }, { status: 422, headers });
      const reader = req.body.getReader(), chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > 1024) {
          await reader.cancel();
          return NextResponse.json({ detail: "Request too large" }, { status: 413, headers });
        }
        chunks.push(chunk.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      let value;
      try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { return NextResponse.json({ detail: "Invalid request" }, { status: 422, headers }); }
      if (!value || typeof value !== "object" || Object.keys(value).sort().join(",") !== "backend,enabled,revision"
          || !["viegem", "nvidia", "apple"].includes(value.backend) || typeof value.enabled !== "boolean"
          || !Number.isSafeInteger(value.revision) || value.revision < 0) {
        return NextResponse.json({ detail: "Invalid ASR selection" }, { status: 422, headers });
      }
      body = JSON.stringify({ ...value, user_id: user.userId });
    }
    const targetUrl = `${base}/runtime${write ? "" : `?user_id=${encodeURIComponent(user.userId)}`}`;
    const controlHeaders = {
      "Content-Type": "application/json",
      "Connection": "close",
      "X-ASR-Control-Key": createHmac("sha256", secret).update("tina-asr-control:v1").digest("hex"),
    };
    const send = () =>
      fetch(targetUrl, {
        method: write ? "POST" : "GET",
        body,
        cache: "no-store",
        redirect: "error",
        headers: controlHeaders,
        signal: AbortSignal.timeout(write ? 150000 : 10000),
      });
    let response: Response;
    try {
      response = await send();
    } catch (firstErr) {
      if (write) throw firstErr;
      const e = firstErr as Error & { cause?: unknown };
      const cause = e?.cause as (Error & { code?: string; errors?: Array<{ code?: string }> }) | undefined;
      const codes = cause instanceof AggregateError
        ? cause.errors
            .map((inner) => (inner as { code?: string } | undefined)?.code)
            .filter((c): c is string => typeof c === "string")
        : typeof cause?.code === "string"
          ? [cause.code]
          : [];
      const isTimeoutOrAbort = e?.name === "TimeoutError" || e?.name === "AbortError";
      const isRedirect = typeof cause?.message === "string" && /redirect/i.test(cause.message);
      const isPermanent = codes.some((c) => c === "ENOTFOUND" || c === "ERR_INVALID_URL" || c === "ECONNREFUSED");
      const isTransientSocket =
        codes.some((c) => c === "ECONNRESET" || c === "UND_ERR_SOCKET" || c === "EPIPE" || c === "UND_ERR_CLOSED") ||
        (e?.name === "TypeError" && !cause);
      if (isTimeoutOrAbort || isRedirect || isPermanent || !isTransientSocket) throw firstErr;
      await new Promise((resolve) => setTimeout(resolve, 150));
      response = await send();
    }
    return new NextResponse(await response.text(), { status: response.status, headers: { ...headers, "Content-Type": "application/json" } });
  } catch (err) {
    const e = err as Error & { cause?: { code?: string; message?: string } };
    console.warn("[asr-runtime] proxy failed:", e?.cause?.code || e?.name || "error", e?.cause?.message || e?.message || "");
    return NextResponse.json({ detail: "ASR controller is unavailable; refresh status before retrying" }, { status: 503, headers });
  }
}
export async function GET(req: NextRequest) { return proxy(req, false); }
export async function POST(req: NextRequest) { return proxy(req, true); }
