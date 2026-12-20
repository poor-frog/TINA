/** Security pre-screening, shared target validators, and Markdown export for OpenUI Stage 1.
 *  Blocks `@openuidev/lang-core` DoS vectors (`@Each`, `+` DAG doubling, `Query` timer leaks,
 *  `$state` mutation directives) before parsing, and validates entity/meeting/view targets
 *  consistently at both render time and click dispatch time. */
import { isSafeNavEntityPath, sanitizeToolUiPayload, type UiNavigationView } from "../../surfaces/chatMeta";

export const MAX_OPENUI_BLOCKS_PER_MSG = 2;
export const MAX_OPENUI_BLOCK_CHARS = 24_000;
export const MAX_OPENUI_STATEMENTS = 120;
export const MAX_OPENUI_NESTING_DEPTH = 16;

const DISALLOWED_CALL_NAMES = new Set(["Query", "Mutation"]);
const DISALLOWED_DIRECTIVE_NAMES = new Set(["Each", "Run", "Set", "Reset", "OpenUrl", "ToAssistant"]);

export interface OpenUiScreenResult {
  ok: boolean;
  reason?: string;
}

/** Fast lexical pre-screen outside quoted string literals to defeat Billion Laughs DoS,
 *  `Query` `setInterval` leaks, and disallowed runtime directives before `<Renderer>` runs. */
export function screenOpenUiCode(code: string): OpenUiScreenResult {
  if (code.length > MAX_OPENUI_BLOCK_CHARS) {
    return { ok: false, reason: "Interactive view exceeded the 24 KB safety limit." };
  }
  const nonEmptyLines = code.split(/\r?\n/).filter((ln) => ln.trim().length > 0);
  if (nonEmptyLines.length > MAX_OPENUI_STATEMENTS) {
    return { ok: false, reason: `Interactive view exceeded the ${MAX_OPENUI_STATEMENTS}-statement limit.` };
  }

  let depth = 0;
  let inStr: '"' | "'" | null = null;
  let escaped = false;
  const n = code.length;

  for (let i = 0; i < n; i += 1) {
    const c = code[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === inStr) {
        inStr = null;
      }
      continue;
    }

    if (c === '"' || c === "'") {
      inStr = c;
      continue;
    }

    // Track single-line comments if emitted
    if (c === "/" && i + 1 < n && code[i + 1] === "/") {
      while (i < n && code[i] !== "\n") i += 1;
      continue;
    }

    if (c === "(" || c === "[" || c === "{") {
      depth += 1;
      if (depth > MAX_OPENUI_NESTING_DEPTH) {
        return { ok: false, reason: "Interactive layout exceeded maximum nesting depth." };
      }
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }

    // Reject binary `+` outside string literals (blocks exponential string-doubling DAG DoS).
    // Allow signed numeric literals right after `(`, `[`, `,`, `:`, `=` (e.g., `+5`).
    if (c === "+") {
      let prev = i - 1;
      while (prev >= 0 && (code[prev] === " " || code[prev] === "\t")) prev -= 1;
      let next = i + 1;
      while (next < n && (code[next] === " " || code[next] === "\t")) next += 1;
      const isUnarySignedNum =
        (prev < 0 || "([,:=+-".includes(code[prev])) && next < n && /[0-9.]/.test(code[next]);
      if (!isUnarySignedNum) {
        return { ok: false, reason: "Disallowed expression operator in interactive layout." };
      }
      continue;
    }

    // Reject `$state` variable references/declarations (not part of TINA's Stage 1 grammar)
    if (c === "$" && i + 1 < n && /[A-Za-z_]/.test(code[i + 1])) {
      return { ok: false, reason: "State variables ($var) are not permitted in interactive views." };
    }

    // Reject disallowed directives (`@Each`, `@Run`, `@Set`, `@Reset`, etc.)
    if (c === "@") {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(code[j])) j += 1;
      const name = code.slice(i + 1, j);
      if (DISALLOWED_DIRECTIVE_NAMES.has(name)) {
        return { ok: false, reason: `Action/directive @${name} is not permitted.` };
      }
      i = j - 1;
      continue;
    }

    // Reject `Query(` / `Mutation(` calls (which spawn intervals or external tool hooks)
    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(code[j])) j += 1;
      const ident = code.slice(i, j);
      if (DISALLOWED_CALL_NAMES.has(ident)) {
        let k = j;
        while (k < n && (code[k] === " " || code[k] === "\t")) k += 1;
        if (k < n && code[k] === "(") {
          return { ok: false, reason: `Directive ${ident}(...) is not permitted.` };
        }
      }
      i = j - 1;
    }
  }

  return { ok: true };
}

/** Fast deterministic FNV-1a hash so `OpenUiErrorBoundary` resets on any content change (not just length). */
export function hashStringFnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** Safe primitive-only text coercion so dynamic AST objects never crash React children. */
export function safeText(raw: unknown, maxLen = 4_000): string {
  if (typeof raw === "string") return raw.slice(0, maxLen);
  if (typeof raw === "number") return Number.isFinite(raw) ? String(raw) : "";
  if (typeof raw === "boolean") return raw ? "true" : "false";
  return "";
}

export interface ValidatedEntityTarget {
  path: string;
  slug?: string;
}

/** Validate `@OpenEntity` / `EntityItem` targets consistently across render-time and click dispatch.
 *  Normalizes personal workspace aliases (`"personal"` and `"seed"`) to omitted `slug` and supports
 *  read-only Global Space (`"_global"`) navigation when path passes strict traversal checks. */
export function validateOpenUiEntityTarget(rawPath: unknown, rawSlug?: unknown): ValidatedEntityTarget | null {
  if (typeof rawPath !== "string") return null;
  const path = rawPath.trim();
  if (!path) return null;

  const trimmedSlug = typeof rawSlug === "string" ? rawSlug.trim() : "";
  const lowerSlug = trimmedSlug.toLowerCase();

  // Global Space (`_global`) is a read-only platform knowledge mount; verify path with strict allowlist.
  if (lowerSlug === "_global") {
    return isSafeNavEntityPath(path) ? { path, slug: "_global" } : null;
  }

  // Personal workspace default slot is `"seed"` on backend tools (`list_tasks`, `list_entities`, etc.)
  const normalizedSlug =
    !trimmedSlug || lowerSlug === "personal" || lowerSlug === "seed" ? undefined : trimmedSlug;

  const clean = sanitizeToolUiPayload({
    kind: "ui_navigation",
    version: 1,
    target: "entity",
    path,
    ...(normalizedSlug ? { slug: normalizedSlug } : {}),
  });
  if (!clean || clean.kind !== "ui_navigation" || clean.target !== "entity" || !clean.path) return null;
  return { path: clean.path, ...(clean.slug ? { slug: clean.slug } : {}) };
}

export interface ValidatedMeetingTarget {
  meetingId: number;
  seekMs?: number;
}

export function validateOpenUiMeetingTarget(
  rawMeetingId: unknown,
  rawSeekMs?: unknown,
): ValidatedMeetingTarget | null {
  const clean = sanitizeToolUiPayload({
    kind: "ui_navigation",
    version: 1,
    target: "meeting",
    meeting_id: rawMeetingId,
    ...(rawSeekMs !== undefined && rawSeekMs !== null ? { seek_ms: rawSeekMs } : {}),
  });
  if (!clean || clean.kind !== "ui_navigation" || clean.target !== "meeting" || typeof clean.meeting_id !== "number") {
    return null;
  }
  return {
    meetingId: clean.meeting_id,
    ...(clean.seek_ms !== undefined ? { seekMs: clean.seek_ms } : {}),
  };
}

export function validateOpenUiViewTarget(rawView: unknown): UiNavigationView | null {
  if (typeof rawView !== "string") return null;
  const clean = sanitizeToolUiPayload({
    kind: "ui_navigation",
    version: 1,
    target: "view",
    view: rawView.trim().toLowerCase(),
  });
  if (!clean || clean.kind !== "ui_navigation" || clean.target !== "view" || !clean.view) return null;
  return clean.view;
}

const DESTRUCTIVE_FOLLOWUP_RE =
  /\b(?:delete|remove|drop|wipe|destroy|purge|overwrite|erase|xóa|xoá|gỡ\s+bỏ|ghi\s+đè|hủy\s+bỏ|huỷ\s+bỏ)\b/i;

/** Defense-in-depth check ensuring `@AskFollowUp` buttons cannot silently smuggle destructive writes/deletes. */
export function isDestructiveFollowUpPrompt(prompt: string): boolean {
  return DESTRUCTIVE_FOLLOWUP_RE.test(prompt);
}

const OPENUI_FENCE_LANGS = new Set(["openui", "openui-lang"]);

function extractQuotedStrings(snippet: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(snippet)) !== null) {
    try {
      out.push(JSON.parse(`"${m[1]}"`) as string);
    } catch {
      out.push(m[1]);
    }
  }
  return out;
}

function serializeOpenUiBodyToMarkdown(body: string): string {
  const lines: string[] = [];
  const canvasM = /Canvas\(\s*"((?:\\.|[^"\\])*)"/.exec(body);
  if (canvasM) {
    const title = extractQuotedStrings(`"${canvasM[1]}"`)[0] ?? canvasM[1];
    lines.push(`### ${title}`);
  }

  // Extract KPI items
  const kpis: string[] = [];
  const kpiRe = /KpiItem\(([^)\r\n]+)\)/g;
  let km: RegExpExecArray | null;
  while ((km = kpiRe.exec(body)) !== null) {
    const strs = extractQuotedStrings(km[1]);
    if (strs.length >= 2) {
      kpis.push(`- **${strs[0]}:** ${strs[1]}${strs[2] ? ` (${strs[2]})` : ""}`);
    } else if (strs.length === 1) {
      const numM = /,\s*(-?\d+(?:\.\d+)?)/.exec(km[1]);
      if (numM) kpis.push(`- **${strs[0]}:** ${numM[1]}`);
    }
  }
  if (kpis.length > 0) lines.push(kpis.join("\n"));

  // Extract Callouts
  const calloutRe = /Callout\(([^)\r\n]+)\)/g;
  let cm: RegExpExecArray | null;
  while ((cm = calloutRe.exec(body)) !== null) {
    const strs = extractQuotedStrings(cm[1]);
    if (strs.length >= 2) lines.push(`> **${strs[0]}:** ${strs[1]}`);
  }

  // Extract TextBlocks
  const textRe = /TextBlock\(([^)\r\n]+)\)/g;
  let tm: RegExpExecArray | null;
  while ((tm = textRe.exec(body)) !== null) {
    const strs = extractQuotedStrings(tm[1]);
    if (strs[0]) lines.push(strs[0]);
  }

  // Extract Timeline items
  const tlItems: string[] = [];
  const tlRe = /TimelineItem\(([^)\r\n]+)\)/g;
  let tlm: RegExpExecArray | null;
  while ((tlm = tlRe.exec(body)) !== null) {
    const strs = extractQuotedStrings(tlm[1]);
    if (strs.length >= 2) {
      tlItems.push(`- **${strs[0]} — ${strs[1]}**${strs[2] ? `: ${strs[2]}` : ""}`);
    }
  }
  if (tlItems.length > 0) lines.push(tlItems.join("\n"));

  // Extract ChartPoints
  const chartItems: string[] = [];
  const cpRe = /ChartPoint\(([^)\r\n]+)\)/g;
  let cpm: RegExpExecArray | null;
  while ((cpm = cpRe.exec(body)) !== null) {
    const strs = extractQuotedStrings(cpm[1]);
    const numM = /,\s*(-?\d+(?:\.\d+)?)/.exec(cpm[1]);
    if (strs[0] && numM) chartItems.push(`- ${strs[0]}: ${numM[1]}`);
  }
  if (chartItems.length > 0) lines.push(chartItems.join("\n"));

  // Extract DataTable columns + flat JSON rows into GFM pipe table
  const dtRe = /DataTable\(\s*\[([^\]]*)\]\s*,\s*\[([\s\S]*?)\](?:\s*,|\s*\))/g;
  let dm: RegExpExecArray | null;
  while ((dm = dtRe.exec(body)) !== null) {
    const cols: Array<{ key: string; label: string }> = [];
    const colRe = /TableColumn\(([^)]+)\)/g;
    let colm: RegExpExecArray | null;
    while ((colm = colRe.exec(dm[1])) !== null) {
      const strs = extractQuotedStrings(colm[1]);
      if (strs[0]) cols.push({ key: strs[0], label: strs[1] || strs[0] });
    }
    if (cols.length > 0) {
      try {
        const parsedRows = JSON.parse(`[${dm[2]}]`) as Array<Record<string, unknown>>;
        if (Array.isArray(parsedRows) && parsedRows.length > 0) {
          const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
          const header = `| ${cols.map((c) => esc(c.label)).join(" | ")} |`;
          const sep = `| ${cols.map(() => "---").join(" | ")} |`;
          const rowLines = parsedRows.slice(0, 50).map((r) => {
            const cells = cols.map((c) => {
              const v = r && typeof r === "object" && Object.hasOwn(r, c.key) ? r[c.key] : "";
              return esc(safeText(v, 240));
            });
            return `| ${cells.join(" | ")} |`;
          });
          lines.push([header, sep, ...rowLines].join("\n"));
        }
      } catch {
        /* ignore malformed JSON rows during export */
      }
    }
  }

  return lines.join("\n\n").trim();
}

/** Convert any fenced ```openui / ~~~openui blocks in a reply into clean GFM Markdown
 *  for Copy, Share, Save to Knowledge, note title inference, and Checkpoint excerpts. */
export function openuiToMarkdown(raw: string): string {
  if (!raw || !/openui/i.test(raw)) return raw;
  const srcLines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  let changed = false;

  while (i < srcLines.length) {
    const m = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(srcLines[i]);
    if (m) {
      const ch = m[1][0];
      const len = m[1].length;
      const info = m[2] ?? "";
      const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (!(ch === "`" && info.includes("`")) && OPENUI_FENCE_LANGS.has(lang)) {
        i += 1;
        const bodyLines: string[] = [];
        while (i < srcLines.length) {
          const cm = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(srcLines[i]);
          if (cm && cm[1][0] === ch && cm[1].length >= len) {
            i += 1;
            break;
          }
          bodyLines.push(srcLines[i]);
          i += 1;
        }
        const rendered = serializeOpenUiBodyToMarkdown(bodyLines.join("\n"));
        if (rendered) out.push(rendered);
        changed = true;
        continue;
      }
    }
    out.push(srcLines[i]);
    i += 1;
  }

  return changed ? out.join("\n").replace(/\n{3,}/g, "\n\n").trim() : raw;
}
