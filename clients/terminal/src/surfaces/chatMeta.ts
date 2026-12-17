/** chatMeta — Pure, mock-safe types & sanitizers for Chain of Thought tool steps,
 *  cited web sources (strict HTTP(S) allowlist), tool-arg compaction, and LLM context/token usage. */

export type ToolStepStatus = "running" | "done" | "error";

export type ToolStepRecord = {
  callId?: string;
  tool: string;
  args?: Record<string, unknown>;
  status: ToolStepStatus;
  summary?: string;
};

export type ToolCallEvent = {
  callId?: string;
  tool: string;
  args?: Record<string, unknown>;
};

export type ToolResultEvent = {
  callId?: string;
  ok: boolean;
  summary?: string;
};

export type ChatSource = {
  url: string;
  title?: string;
  host?: string;
  snippet?: string;
};

export type ChatUsage = {
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  thinking_tokens?: number;
  context_tokens?: number;
};

export type ChatTurnMeta = {
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  sources?: ChatSource[];
};

const SENSITIVE_ARG_KEY_RE =
  /(?:^|[_\-\s])(password|passwd|pwd|secret|token|api[_\-]?key|access[_\-]?key|private[_\-]?key|authorization|auth[_\-]?header|bearer|cookie|credential|session[_\-]?key)(?:$|[_\-\s])/i;

export function compactToolArgs(
  raw: unknown,
  opts: { maxKeys?: number; maxStr?: number; maxList?: number; maxDepth?: number; maxTotalChars?: number } = {},
): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const maxKeys = opts.maxKeys ?? 16;
  const maxStr = opts.maxStr ?? 360;
  const maxList = opts.maxList ?? 8;
  const maxDepth = opts.maxDepth ?? 3;
  const maxTotalChars = opts.maxTotalChars ?? 2400;

  const clip = (s: string, limit: number): string => (s.length <= limit ? s : `${s.slice(0, limit)}…`);

  const walk = (node: unknown, depth: number): unknown => {
    if (typeof node === "string") return clip(node, maxStr);
    if (typeof node === "number" || typeof node === "boolean" || node === null) return node;
    if (depth <= 0) {
      try {
        return clip(JSON.stringify(node), maxStr);
      } catch {
        return clip(String(node), maxStr);
      }
    }
    if (Array.isArray(node)) {
      const items = node.slice(0, maxList).map((it) => walk(it, depth - 1));
      if (node.length > maxList) items.push(`…(+${node.length - maxList} more)`);
      return items;
    }
    if (typeof node === "object") {
      const obj = node as Record<string, unknown>;
      const entries = Object.entries(obj);
      const nested: Record<string, unknown> = {};
      for (let i = 0; i < entries.length; i += 1) {
        if (i >= maxKeys) {
          nested["…"] = `+${entries.length - maxKeys} more keys`;
          break;
        }
        const [k, v] = entries[i];
        const ks = clip(k, 80);
        nested[ks] = SENSITIVE_ARG_KEY_RE.test(ks) ? "[redacted]" : walk(v, depth - 1);
      }
      return nested;
    }
    return clip(String(node), maxStr);
  };

  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  const out: Record<string, unknown> = {};
  let used = 2;
  for (let i = 0; i < entries.length; i += 1) {
    if (i >= maxKeys) {
      out["…"] = `+${entries.length - maxKeys} more`;
      break;
    }
    const [k, v] = entries[i];
    const ks = clip(k, 80);
    const val = SENSITIVE_ARG_KEY_RE.test(ks) ? "[redacted]" : walk(v, maxDepth - 1);
    let entryLen = ks.length + 8;
    try {
      entryLen = JSON.stringify({ [ks]: val }).length;
    } catch {
      entryLen = ks.length + 64;
    }
    if (used + entryLen > maxTotalChars) {
      if (typeof val === "string") {
        const room = Math.max(32, maxTotalChars - used - ks.length - 16);
        out[ks] = `${val.slice(0, room)}…`;
      } else {
        out["…"] = "truncated";
      }
      break;
    }
    out[ks] = val;
    used += entryLen;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function sanitizeChatSources(raw: unknown): ChatSource[] {
  if (!Array.isArray(raw)) return [];
  const out: ChatSource[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawUrl = typeof rec.url === "string" ? rec.url.trim() : "";
    if (!rawUrl || seen.has(rawUrl)) continue;
    let host = "";
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue;
      if (parsed.username || parsed.password) continue;
      host = parsed.hostname.replace(/^www\./i, "");
    } catch {
      continue;
    }
    if (!host) continue;
    seen.add(rawUrl);
    const title = typeof rec.title === "string" && rec.title.trim() ? rec.title.trim().slice(0, 240) : undefined;
    const snippet = typeof rec.snippet === "string" && rec.snippet.trim() ? rec.snippet.trim().slice(0, 360) : undefined;
    out.push({ url: rawUrl, host, ...(title ? { title } : {}), ...(snippet ? { snippet } : {}) });
    if (out.length >= 32) break;
  }
  return out;
}

export function sanitizeChatUsage(raw: unknown): ChatUsage | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const out: ChatUsage = {};
  for (const key of [
    "input_tokens",
    "output_tokens",
    "cached_tokens",
    "cache_write_tokens",
    "thinking_tokens",
    "context_tokens",
  ] as const) {
    const val = rec[key];
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      out[key] = Math.round(val);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function usesSeparateCacheAccounting(model?: string, provider?: string): boolean {
  const p = (provider || "").toLowerCase();
  const m = (model || "").toLowerCase();
  return p.includes("anthropic") || p.includes("bedrock") || p.includes("claude") || m.includes("claude");
}

/** Total billed tokens for a single turn without double-counting cached_tokens on OpenAI/Gemini. */
export function computeTurnTotalTokens(usage: ChatUsage | undefined, model?: string, provider?: string): number {
  if (!usage) return 0;
  const inTok = usage.input_tokens ?? 0;
  const outTok = usage.output_tokens ?? 0;
  const cachedTok = usage.cached_tokens ?? 0;
  const cacheWriteTok = usage.cache_write_tokens ?? 0;
  const thinkingTok = usage.thinking_tokens ?? 0;
  const separateCache = usesSeparateCacheAccounting(model, provider);
  const isGemini = (provider || "").toLowerCase().includes("gemini") || (model || "").toLowerCase().includes("gemini");
  return (
    inTok +
    outTok +
    (separateCache ? cachedTok + cacheWriteTok : 0) +
    (isGemini ? thinkingTok : 0)
  );
}
