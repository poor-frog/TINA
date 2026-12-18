/** Self-hosted CopilotKit v2 Runtime endpoint (single-route AG-UI transport).
 *
 *  Enforces the same edge gate and per-user X-API-Key resolution as `/api/chat`:
 *  `meetingsOnly()` and non-pilot accounts receive 404, raw API keys stay server-side,
 *  single-route methods are strictly allowlisted (`info`, `agent/run`, `agent/stop`),
 *  thread-history persistence stays in TINA's `sessionHistory` (bounded superseding runner),
 *  and telemetry is disabled before `@copilotkit/runtime/v2` loads. */
import "./disableTelemetry";

import { AsyncLocalStorage } from "node:async_hooks";
import { createHmac, randomBytes } from "node:crypto";
import type { NextRequest } from "next/server";
import { CopilotRuntime, InMemoryAgentRunner, createCopilotRuntimeHandler } from "@copilotkit/runtime/v2";
import { resolveApiKey } from "../proxyAuth";
import { meetingsOnly } from "../../mode";
import { canUseWorkspacePilot } from "../auth/workspacePilot";
import { TinaAgUiAgent } from "../../../surfaces/tinaAgUiAgent";

export const dynamic = "force-dynamic";

const GATEWAY_URL = (process.env.GATEWAY_URL || "http://127.0.0.1:18056").replace(/\/$/, "");
const MAX_BODY_BYTES = 1024 * 1024;
const ALLOWED_METHODS = new Set(["info", "agent/run", "agent/stop"]);

// Process-local HMAC key so stored thread owner IDs are never unsalted hashes of raw API keys.
const OWNER_HMAC_KEY = randomBytes(32);

interface RequestAuthContext {
  apiKey: string;
  ownerId: string;
  signal: AbortSignal;
}

const requestAuthStore = new AsyncLocalStorage<RequestAuthContext>();

const runner = new InMemoryAgentRunner({
  maxThreads: 64,
  maxRunsPerThread: 2,
  maxBytes: 8 * 1024 * 1024,
  onConcurrentRun: "supersede",
});

const runtime = new CopilotRuntime({
  runner,
  agents: () => {
    const auth = requestAuthStore.getStore();
    if (!auth) throw new Error("Missing CopilotKit request auth context.");
    return {
      tina: new TinaAgUiAgent({
        gatewayUrl: GATEWAY_URL,
        apiKey: auth.apiKey,
        signal: auth.signal,
        agentId: "tina",
      }),
    };
  },
  identifyUser: () => {
    const auth = requestAuthStore.getStore();
    if (!auth) throw new Error("Missing CopilotKit request auth context.");
    return { id: auth.ownerId, name: auth.ownerId };
  },
  a2ui: { enabled: false },
  generativeUI: false,
  exposeDebugEvents: false,
  exposeMemoryRoutes: false,
  sseKeepAliveIntervalSeconds: 15,
  forwardHeaders: { useDefaultDenylist: true, deny: ["authorization", "cookie"], denyPrefixes: ["x-"] },
});

const handleCopilot = createCopilotRuntimeHandler({
  runtime,
  basePath: "/api/copilotkit",
  mode: "single-route",
  cors: false,
});

function ownerIdForKey(apiKey: string): string {
  if (!apiKey) {
    // Ephemeral per-request owner so keyless callers can never inspect or cancel another caller's run.
    return `e:${randomBytes(16).toString("hex")}`;
  }
  return `k:${createHmac("sha256", OWNER_HMAC_KEY).update(apiKey).digest("hex").slice(0, 32)}`;
}

function jsonError(status: number, error: string, detail: string): Response {
  return new Response(JSON.stringify({ error, detail }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function readBoundedText(req: NextRequest): Promise<{ ok: true; text: string } | { ok: false }> {
  const declared = req.headers.get("content-length");
  if (declared && /^\d+$/.test(declared.trim()) && Number(declared) > MAX_BODY_BYTES) {
    return { ok: false };
  }
  if (!req.body) {
    const text = await req.text();
    return Buffer.byteLength(text, "utf8") <= MAX_BODY_BYTES ? { ok: true, text } : { ok: false };
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return { ok: false };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return { ok: true, text: Buffer.concat(chunks, total).toString("utf8") };
}

export async function POST(req: NextRequest): Promise<Response> {
  if (meetingsOnly() || !(await canUseWorkspacePilot())) {
    return jsonError(404, "not_found", "agent endpoints are disabled in meetings mode");
  }

  const bodyRes = await readBoundedText(req);
  if (!bodyRes.ok) {
    return jsonError(413, "payload_too_large", "request body exceeds limit");
  }

  let method = "";
  try {
    const parsed = JSON.parse(bodyRes.text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const rawMethod = (parsed as { method?: unknown }).method;
      if (typeof rawMethod === "string") method = rawMethod.trim();
    }
  } catch {
    return jsonError(400, "invalid_json", "request body must be valid JSON");
  }

  if (!ALLOWED_METHODS.has(method)) {
    return jsonError(403, "forbidden", "CopilotKit method is not enabled");
  }

  const apiKey = await resolveApiKey();
  const allowKeyless = process.env.TINA_ALLOW_KEYLESS_COPILOT === "1";
  if (method !== "info" && !apiKey && !allowKeyless) {
    return jsonError(401, "unauthorized", "authentication required");
  }

  const reqCtrl = new AbortController();
  const onReqAbort = () => reqCtrl.abort(req.signal.reason);
  if (req.signal.aborted) {
    reqCtrl.abort(req.signal.reason);
  } else {
    req.signal.addEventListener("abort", onReqAbort, { once: true });
  }
  const cleanupAbort = () => {
    req.signal.removeEventListener("abort", onReqAbort);
  };

  const forwardHeaders = new Headers(req.headers);
  forwardHeaders.delete("content-length");
  const innerReq = new Request(req.url, {
    method: "POST",
    headers: forwardHeaders,
    body: bodyRes.text,
    signal: reqCtrl.signal,
  });

  const ctx: RequestAuthContext = {
    apiKey,
    ownerId: ownerIdForKey(apiKey),
    signal: reqCtrl.signal,
  };

  let res: Response;
  try {
    res = await requestAuthStore.run(ctx, () => handleCopilot(innerReq));
  } catch (err) {
    cleanupAbort();
    throw err;
  }

  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) {
    const headers = new Headers(res.headers);
    headers.set("X-Accel-Buffering", "no");
    headers.set("Cache-Control", "no-cache, no-transform");
    const upstreamBody = res.body;
    if (!upstreamBody) {
      cleanupAbort();
      return new Response(null, { status: res.status, statusText: res.statusText, headers });
    }
    const reader = upstreamBody.getReader();
    const wrapped = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            cleanupAbort();
            controller.close();
            return;
          }
          controller.enqueue(value);
        } catch (err) {
          reqCtrl.abort(err);
          cleanupAbort();
          controller.error(err);
        }
      },
      async cancel(reason) {
        reqCtrl.abort(reason);
        cleanupAbort();
        try { await reader.cancel(reason); } catch { /* ignore */ }
      },
    });
    return new Response(wrapped, { status: res.status, statusText: res.statusText, headers });
  }

  cleanupAbort();
  return res;
}
