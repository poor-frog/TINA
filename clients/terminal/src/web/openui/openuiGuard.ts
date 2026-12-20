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

    // Track single-line comments (`//` and `#`, matching @openuidev/lang-core lexer)
    if (c === "#" || (c === "/" && i + 1 < n && code[i + 1] === "/")) {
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

/** Pure, deterministic gentle syntax repair for minor LLM OpenUI Lang typos (invoked ONLY after
 *  stream completion when initial parsing fails). Always re-screens via `screenOpenUiCode`. */
export function repairOpenUiSyntax(rawCode: string): string | null {
  if (!rawCode || rawCode.length > MAX_OPENUI_BLOCK_CHARS) return null;
  const normalizedInput = rawCode.replace(/\r\n/g, "\n").trim();
  if (!normalizedInput) return null;
  let s = normalizedInput;

  // 1. Strip accidental outer markdown fence wrappers inside the block
  const lines = s.split("\n");
  if (lines.length >= 2 && /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*(?:openui(?:-lang)?)?[ \t]*$/i.test(lines[0])) {
    lines.shift();
    if (lines.length > 0 && /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(lines[lines.length - 1])) {
      lines.pop();
    }
    s = lines.join("\n").trim();
  }

  // 2. Per-line gentle lexical repair outside string literals & `//`/`#` comments:
  //    - Carry `inStr` across lines so multiline strings are never corrupted
  //    - Normalize Python `True`/`False`/`None` -> `true`/`false`/`null`
  //    - Remove trailing commas before `]`, `)`, `}` (or before trailing comment / next assignment / EOF)
  //    - Close up to 2 unclosed `(` / `[` at statement end (before any trailing comment) when next
  //      non-blank line starts a new `id = ` assignment or at EOF
  const rawLines = s.split("\n");
  const repairedLines: string[] = [];
  let inStr: '"' | "'" | null = null;
  let escaped = false;

  for (let lineIdx = 0; lineIdx < rawLines.length; lineIdx += 1) {
    const line = rawLines[lineIdx];
    let nextNonEmptyIdx = lineIdx + 1;
    while (nextNonEmptyIdx < rawLines.length && rawLines[nextNonEmptyIdx].trim() === "") {
      nextNonEmptyIdx += 1;
    }
    const nextNonEmptyLine = nextNonEmptyIdx < rawLines.length ? rawLines[nextNonEmptyIdx] : "";
    const nextStartsAssign = /^[ \t]*[A-Za-z_][A-Za-z0-9_]*[ \t]*=/.test(nextNonEmptyLine);
    const isLastNonEmptyLine = nextNonEmptyIdx >= rawLines.length;

    const out: string[] = [];
    const stack: string[] = [];
    let trailingComment = "";
    const n = line.length;

    for (let i = 0; i < n; i += 1) {
      const c = line[i];
      if (inStr) {
        out.push(c);
        if (escaped) escaped = false;
        else if (c === "\\") escaped = true;
        else if (c === inStr) inStr = null;
        continue;
      }
      if (c === "#" || (c === "/" && i + 1 < n && line[i + 1] === "/")) {
        trailingComment = line.slice(i);
        break;
      }
      if (c === '"' || c === "'") {
        inStr = c;
        out.push(c);
        continue;
      }
      if (c === "(" || c === "[" || c === "{") {
        stack.push(c);
        out.push(c);
        continue;
      }
      if (c === ")" || c === "]" || c === "}") {
        const expected = c === ")" ? "(" : c === "]" ? "[" : "{";
        if (stack.length > 0 && stack[stack.length - 1] === expected) {
          stack.pop();
        }
        out.push(c);
        continue;
      }
      if (c === ",") {
        let k = i + 1;
        while (k < n && (line[k] === " " || line[k] === "\t")) k += 1;
        const hitsComment = k < n && (line[k] === "#" || (line[k] === "/" && k + 1 < n && line[k + 1] === "/"));
        if (k < n && (line[k] === "]" || line[k] === ")" || line[k] === "}")) {
          continue;
        }
        if ((k >= n || hitsComment) && (isLastNonEmptyLine || nextStartsAssign)) {
          continue;
        }
        out.push(c);
        continue;
      }
      if (/[A-Za-z_]/.test(c)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_]/.test(line[j])) j += 1;
        const ident = line.slice(i, j);
        if (ident === "True") out.push("true");
        else if (ident === "False") out.push("false");
        else if (ident === "None") out.push("null");
        else out.push(ident);
        i = j - 1;
        continue;
      }
      out.push(c);
    }

    if (
      !inStr &&
      (isLastNonEmptyLine || nextStartsAssign) &&
      stack.length > 0 &&
      stack.length <= 2 &&
      stack.every((ch) => ch === "(" || ch === "[")
    ) {
      // Trim trailing spaces before appending closing brackets so `foo(1   // note` -> `foo(1)   // note`
      let wsSuffix = "";
      if (trailingComment) {
        while (out.length > 0 && (out[out.length - 1] === " " || out[out.length - 1] === "\t")) {
          wsSuffix = (out.pop() ?? "") + wsSuffix;
        }
      }
      while (stack.length > 0) {
        const open = stack.pop();
        out.push(open === "(" ? ")" : "]");
      }
      if (wsSuffix) out.push(wsSuffix);
    }
    if (trailingComment) out.push(trailingComment);
    repairedLines.push(out.join(""));
  }

  const repaired = repairedLines.join("\n").trim();
  if (!repaired || repaired === normalizedInput) return null;
  if (!screenOpenUiCode(repaired).ok) return null;
  return repaired;
}

const CSV_FORMULA_PREFIX_RE = /^[\s\x00-\x1f\x7f\u200b-\u200d\u2060\ufeff]*[=+\-@\t\r]/;
const WINDOWS_RESERVED_FILENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function escapeCsvCell(raw: string): string {
  const cleaned = raw.replace(/\x00/g, "");
  const safe = CSV_FORMULA_PREFIX_RE.test(cleaned) ? `'${cleaned}` : cleaned;
  if (/[",\r\n]/.test(safe) || safe !== safe.trim()) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/** RFC-4180 CSV serializer with UTF-8 BOM (Vietnamese Excel compatibility) and formula-injection protection. */
export function dataTableToCsv(
  columns: ReadonlyArray<{ key: string; label: string }>,
  rows: ReadonlyArray<Record<string, string>>,
): string {
  const header = columns.map((c) => escapeCsvCell(c.label)).join(",");
  const body = rows.map((row) =>
    columns.map((c) => escapeCsvCell(Object.hasOwn(row, c.key) ? row[c.key] : "")).join(","),
  );
  return `\uFEFF${[header, ...body].join("\r\n")}\r\n`;
}

export function safeCsvFilename(title?: string): string {
  let slug = (title || "table")
    .replace(/\.csv$/i, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/^-+|-+$/g, "");
  if (!slug) slug = "table";
  if (WINDOWS_RESERVED_FILENAME_RE.test(slug)) slug = `table-${slug}`;
  return `${slug}.csv`;
}

const OPENUI_FENCE_LANGS = new Set(["openui", "openui-lang"]);

type OpenUiAstVal =
  | string
  | number
  | boolean
  | null
  | OpenUiAstVal[]
  | { [key: string]: OpenUiAstVal }
  | { __kind: "call"; name: string; args: OpenUiAstVal[] }
  | { __kind: "ref"; name: string };

function isAstCall(v: OpenUiAstVal): v is { __kind: "call"; name: string; args: OpenUiAstVal[] } {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && (v as { __kind?: unknown }).__kind === "call");
}

function isAstRef(v: OpenUiAstVal): v is { __kind: "ref"; name: string } {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && (v as { __kind?: unknown }).__kind === "ref");
}

function isPlainAstObj(v: OpenUiAstVal): v is { [key: string]: OpenUiAstVal } {
  return Boolean(
    v && typeof v === "object" && !Array.isArray(v) && (v as { __kind?: unknown }).__kind === undefined,
  );
}

/** Lightweight, bounded, balanced recursive-descent parser for OpenUI Lang Markdown serialization.
 *  Respects quoted strings (with escapes, `)`, `]`, `,`), `//`/`#` comments, positional `null` slots,
 *  arrays, and flat JSON row objects so Copy/Save/Export never truncates or shifts slots. */
function parseOpenUiStatements(src: string): {
  bindings: Map<string, OpenUiAstVal>;
  order: string[];
  loose: OpenUiAstVal[];
} {
  const bindings = new Map<string, OpenUiAstVal>();
  const order: string[] = [];
  const loose: OpenUiAstVal[] = [];
  const n = Math.min(src.length, MAX_OPENUI_BLOCK_CHARS);
  let i = 0;
  let steps = 0;
  const MAX_STEPS = 20_000;

  const skipWsAndComments = () => {
    while (i < n && steps < MAX_STEPS) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === ";") {
        i += 1;
        continue;
      }
      if (c === "#" || (c === "/" && i + 1 < n && src[i + 1] === "/")) {
        while (i < n && src[i] !== "\n") i += 1;
        continue;
      }
      break;
    }
  };

  const parseString = (): string => {
    const quote = src[i];
    i += 1;
    let raw = "";
    while (i < n && steps < MAX_STEPS) {
      steps += 1;
      const c = src[i];
      if (c === "\\" && i + 1 < n) {
        raw += c + src[i + 1];
        i += 2;
        continue;
      }
      if (c === quote) {
        i += 1;
        break;
      }
      raw += c;
      i += 1;
    }
    if (quote === '"') {
      try {
        return JSON.parse(`"${raw.replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`) as string;
      } catch {
        return raw.replace(/\\"/g, '"').replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
      }
    }
    return raw.replace(/\\'/g, "'").replace(/\\n/g, "\n").replace(/\\\\/g, "\\");
  };

  const parseExpr = (depth: number): OpenUiAstVal => {
    if (depth > MAX_OPENUI_NESTING_DEPTH + 4 || steps >= MAX_STEPS) return null;
    steps += 1;
    skipWsAndComments();
    if (i >= n) return null;
    const c = src[i];

    if (c === '"' || c === "'") return parseString();

    if (c === "[") {
      i += 1;
      const arr: OpenUiAstVal[] = [];
      while (i < n && steps < MAX_STEPS) {
        skipWsAndComments();
        if (i >= n) break;
        if (src[i] === "]") {
          i += 1;
          break;
        }
        if (src[i] === ",") {
          i += 1;
          continue;
        }
        arr.push(parseExpr(depth + 1));
        skipWsAndComments();
        if (i < n && src[i] === ",") i += 1;
      }
      return arr;
    }

    if (c === "{") {
      i += 1;
      const obj: { [key: string]: OpenUiAstVal } = Object.create(null);
      while (i < n && steps < MAX_STEPS) {
        skipWsAndComments();
        if (i >= n) break;
        if (src[i] === "}") {
          i += 1;
          break;
        }
        if (src[i] === ",") {
          i += 1;
          continue;
        }
        let key = "";
        if (src[i] === '"' || src[i] === "'") {
          key = parseString();
        } else {
          const ks = i;
          while (i < n && /[A-Za-z0-9_$-]/.test(src[i])) i += 1;
          key = src.slice(ks, i);
        }
        skipWsAndComments();
        if (i < n && src[i] === ":") {
          i += 1;
          const val = parseExpr(depth + 1);
          if (key && key !== "__proto__" && key !== "constructor" && key !== "prototype") {
            obj[key] = val;
          }
        } else {
          // Unexpected token inside object; advance to avoid infinite loop
          if (i < n && src[i] !== "}") i += 1;
        }
        skipWsAndComments();
        if (i < n && src[i] === ",") i += 1;
      }
      return obj;
    }

    if (c === "-" || (c >= "0" && c <= "9")) {
      const ns = i;
      if (src[i] === "-") i += 1;
      while (i < n && /[0-9.eE+-]/.test(src[i])) i += 1;
      const num = Number(src.slice(ns, i));
      return Number.isFinite(num) ? num : null;
    }

    if (c === "@" || /[A-Za-z_$]/.test(c)) {
      const is = i;
      i += 1;
      while (i < n && /[A-Za-z0-9_.]/.test(src[i])) i += 1;
      const ident = src.slice(is, i);
      skipWsAndComments();
      if (i < n && src[i] === "(") {
        i += 1;
        const args: OpenUiAstVal[] = [];
        while (i < n && steps < MAX_STEPS) {
          skipWsAndComments();
          if (i >= n) break;
          if (src[i] === ")") {
            i += 1;
            break;
          }
          if (src[i] === ",") {
            i += 1;
            continue;
          }
          args.push(parseExpr(depth + 1));
          skipWsAndComments();
          if (i < n && src[i] === ",") i += 1;
        }
        return { __kind: "call", name: ident, args };
      }
      if (ident === "true" || ident === "True") return true;
      if (ident === "false" || ident === "False") return false;
      if (ident === "null" || ident === "None") return null;
      return { __kind: "ref", name: ident };
    }

    // Skip unrecognized punctuation to guarantee forward progress
    i += 1;
    return null;
  };

  while (i < n && steps < MAX_STEPS) {
    skipWsAndComments();
    if (i >= n) break;
    const saved = i;
    if (/[A-Za-z_]/.test(src[i])) {
      while (i < n && /[A-Za-z0-9_]/.test(src[i])) i += 1;
      const lhs = src.slice(saved, i);
      skipWsAndComments();
      if (i < n && src[i] === "=" && src[i + 1] !== "=") {
        i += 1;
        const rhs = parseExpr(0);
        if (!bindings.has(lhs)) order.push(lhs);
        bindings.set(lhs, rhs);
        continue;
      }
      // Not an assignment; backtrack and parse as standalone expression
      i = saved;
    }
    const expr = parseExpr(0);
    if (expr !== null) loose.push(expr);
    if (i === saved) i += 1;
  }

  return { bindings, order, loose };
}

function astStr(v: OpenUiAstVal | undefined): string {
  if (typeof v === "string") return v.trim();
  return "";
}

function astScalarStr(v: OpenUiAstVal | undefined): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return String(v);
  return "";
}

function astFiniteNum(v: OpenUiAstVal | undefined): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function serializeOpenUiBodyToMarkdown(body: string): string {
  const { bindings, order, loose } = parseOpenUiStatements(body);
  const out: string[] = [];
  const activeRefs = new Set<string>();
  const escCell = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

  const resolve = (val: OpenUiAstVal | undefined, depth = 0): OpenUiAstVal => {
    if (val === undefined || val === null || depth > 12) return null;
    if (isAstRef(val)) {
      if (activeRefs.has(val.name)) return null;
      const target = bindings.get(val.name);
      if (target === undefined) return null;
      activeRefs.add(val.name);
      const resolved = resolve(target, depth + 1);
      activeRefs.delete(val.name);
      return resolved;
    }
    return val;
  };

  const resolveArray = (val: OpenUiAstVal | undefined): OpenUiAstVal[] => {
    const r = resolve(val);
    return Array.isArray(r) ? r.map((item) => resolve(item)) : [];
  };

  const emitNode = (rawNode: OpenUiAstVal | undefined, depth: number) => {
    if (depth > MAX_OPENUI_NESTING_DEPTH) return;
    const node = resolve(rawNode);
    if (!isAstCall(node)) return;
    const { name, args } = node;

    switch (name) {
      case "Canvas": {
        const title = astStr(resolve(args[0]));
        const subtitle = astStr(resolve(args[2]));
        if (title) out.push(`### ${title}`);
        if (subtitle) out.push(`*${subtitle}*`);
        for (const child of resolveArray(args[1])) emitNode(child, depth + 1);
        return;
      }
      case "Stack":
      case "Grid": {
        for (const child of resolveArray(args[0])) emitNode(child, depth + 1);
        return;
      }
      case "Tabs": {
        for (const item of resolveArray(args[0])) {
          if (!isAstCall(item) || item.name !== "TabItem") continue;
          const label = astStr(resolve(item.args[0]));
          if (label) out.push(`#### ${label}`);
          for (const child of resolveArray(item.args[1])) emitNode(child, depth + 1);
        }
        return;
      }
      case "Accordion": {
        for (const item of resolveArray(args[0])) {
          if (!isAstCall(item) || item.name !== "AccordionItem") continue;
          const title = astStr(resolve(item.args[0]));
          const subtitle = astStr(resolve(item.args[2]));
          if (title) out.push(`#### ${title}`);
          if (subtitle) out.push(`*${subtitle}*`);
          for (const child of resolveArray(item.args[1])) emitNode(child, depth + 1);
        }
        return;
      }
      case "TextBlock": {
        const text = astStr(resolve(args[0]));
        if (text) out.push(text);
        return;
      }
      case "Callout": {
        const title = astStr(resolve(args[0]));
        const msg = astStr(resolve(args[1]));
        if (title && msg) out.push(`> **${title}:** ${msg}`);
        else if (msg) out.push(`> ${msg}`);
        return;
      }
      case "KpiRow": {
        const title = astStr(resolve(args[1]));
        const items: string[] = [];
        for (const item of resolveArray(args[0])) {
          if (!isAstCall(item) || item.name !== "KpiItem") continue;
          const label = astStr(resolve(item.args[0]));
          const val = astScalarStr(resolve(item.args[1]));
          const delta = astStr(resolve(item.args[2]));
          if (label && val) items.push(`- **${label}:** ${val}${delta ? ` (${delta})` : ""}`);
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n"));
        }
        return;
      }
      case "Timeline": {
        const title = astStr(resolve(args[1]));
        const items: string[] = [];
        for (const item of resolveArray(args[0])) {
          if (!isAstCall(item) || item.name !== "TimelineItem") continue;
          const label = astStr(resolve(item.args[0]));
          const itemTitle = astStr(resolve(item.args[1]));
          const detail = astStr(resolve(item.args[2]));
          if (label && itemTitle) {
            items.push(`- **${label} — ${itemTitle}**${detail ? `: ${detail}` : ""}`);
          }
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n"));
        }
        return;
      }
      case "ChartBlock": {
        const title = astStr(resolve(args[2]));
        const unit = astStr(resolve(args[3]));
        const unitPos = astStr(resolve(args[4]));
        const items: string[] = [];
        for (const pt of resolveArray(args[1])) {
          if (!isAstCall(pt) || pt.name !== "ChartPoint") continue;
          const label = astStr(resolve(pt.args[0]));
          const num = astFiniteNum(resolve(pt.args[1]));
          if (label && num !== null) {
            const formatted = unit
              ? unitPos === "prefix"
                ? `${unit}${num}`
                : `${num}${unit}`
              : String(num);
            items.push(`- ${label}: ${formatted}`);
          }
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n"));
        }
        return;
      }
      case "MultiChartBlock": {
        const cats = resolveArray(args[1])
          .map((c) => astStr(c))
          .filter(Boolean);
        const title = astStr(resolve(args[3]));
        const unit = astStr(resolve(args[4]));
        const unitPos = astStr(resolve(args[5]));
        const fmtVal = (n: number) =>
          unit ? (unitPos === "prefix" ? `${unit}${n}` : `${n}${unit}`) : String(n);
        const seriesList: Array<{ name: string; vals: string[] }> = [];
        for (const ser of resolveArray(args[2])) {
          if (!isAstCall(ser) || ser.name !== "ChartSeries") continue;
          const sName = astStr(resolve(ser.args[0]));
          const rawVals = resolveArray(ser.args[1]);
          if (!sName || rawVals.length === 0) continue;
          const vals = rawVals.map((v) => {
            const num = astFiniteNum(v);
            return num !== null ? fmtVal(num) : astScalarStr(v);
          });
          seriesList.push({ name: sName, vals });
        }
        if (seriesList.length > 0) {
          if (title) out.push(`#### ${title}`);
          if (cats.length > 0) {
            const header = `| Series | ${cats.map(escCell).join(" | ")} |`;
            const sep = `| --- | ${cats.map(() => "---").join(" | ")} |`;
            const rows = seriesList.map(
              (s) => `| ${escCell(s.name)} | ${cats.map((_, idx) => escCell(s.vals[idx] ?? "")).join(" | ")} |`,
            );
            out.push([header, sep, ...rows].join("\n"));
          } else {
            out.push(seriesList.map((s) => `- **${s.name}:** ${s.vals.join(", ")}`).join("\n"));
          }
        }
        return;
      }
      case "CompareCards": {
        const title = astStr(resolve(args[1]));
        const items: string[] = [];
        for (const opt of resolveArray(args[0])) {
          if (!isAstCall(opt) || opt.name !== "CompareOption") continue;
          const optTitle = astStr(resolve(opt.args[0]));
          if (!optTitle) continue;
          const verdict = astStr(resolve(opt.args[1]));
          const pros = resolveArray(opt.args[2]).map(astStr).filter(Boolean);
          const cons = resolveArray(opt.args[3]).map(astStr).filter(Boolean);
          const recommended = resolve(opt.args[4]) === true;
          const head = `- **${optTitle}**${recommended ? " *(Recommended)*" : ""}${verdict ? ` — ${verdict}` : ""}`;
          const subLines: string[] = [head];
          if (pros.length > 0) subLines.push(`  - Pros: ${pros.join("; ")}`);
          if (cons.length > 0) subLines.push(`  - Cons: ${cons.join("; ")}`);
          items.push(subLines.join("\n"));
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n"));
        }
        return;
      }
      case "QuoteEvidence": {
        const title = astStr(resolve(args[1]));
        const items: string[] = [];
        for (const q of resolveArray(args[0])) {
          if (!isAstCall(q) || q.name !== "QuoteItem") continue;
          const speaker = astStr(resolve(q.args[0]));
          const text = astStr(resolve(q.args[1]));
          const label = astStr(resolve(q.args[4]));
          if (speaker && text) {
            items.push(`> **${speaker}**${label ? ` *(${label})*` : ""}: "${text}"`);
          }
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n\n"));
        }
        return;
      }
      case "ProgressList": {
        const title = astStr(resolve(args[1]));
        const items: string[] = [];
        for (const item of resolveArray(args[0])) {
          if (!isAstCall(item) || item.name !== "ProgressItem") continue;
          const label = astStr(resolve(item.args[0]));
          const val = astFiniteNum(resolve(item.args[1]));
          const max = astFiniteNum(resolve(item.args[2]));
          const detail = astStr(resolve(item.args[3]));
          if (label && val !== null) {
            const metric = max !== null && max > 0 ? `${val} / ${max}` : `${val}%`;
            items.push(`- **${label}:** ${metric}${detail ? ` (${detail})` : ""}`);
          }
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n"));
        }
        return;
      }
      case "DataTable": {
        const cols: Array<{ key: string; label: string }> = [];
        for (const c of resolveArray(args[0])) {
          if (!isAstCall(c) || c.name !== "TableColumn") continue;
          const key = astStr(resolve(c.args[0]));
          const label = astStr(resolve(c.args[1])) || key;
          if (key) cols.push({ key, label });
        }
        const rows = resolveArray(args[1]).filter(isPlainAstObj);
        const title = astStr(resolve(args[2]));
        if (cols.length > 0 && rows.length > 0) {
          if (title) out.push(`#### ${title}`);
          const header = `| ${cols.map((c) => escCell(c.label)).join(" | ")} |`;
          const sep = `| ${cols.map(() => "---").join(" | ")} |`;
          const rowLines = rows.slice(0, 50).map((r) => {
            const cells = cols.map((c) => {
              const v = Object.hasOwn(r, c.key) ? r[c.key] : "";
              return escCell(astScalarStr(v));
            });
            return `| ${cells.join(" | ")} |`;
          });
          out.push([header, sep, ...rowLines].join("\n"));
        }
        return;
      }
      case "EntityList": {
        const title = astStr(resolve(args[1]));
        const items: string[] = [];
        for (const item of resolveArray(args[0])) {
          if (!isAstCall(item) || item.name !== "EntityItem") continue;
          const label = astStr(resolve(item.args[0]));
          const path = astStr(resolve(item.args[2]));
          const meetingId = astFiniteNum(resolve(item.args[4]));
          if (!label) continue;
          if (path) items.push(`- **${label}** (\`${path}\`)`);
          else if (meetingId !== null && meetingId > 0) items.push(`- **${label}** (meeting #${Math.floor(meetingId)})`);
          else items.push(`- **${label}**`);
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n"));
        }
        return;
      }
      default:
        return;
    }
  };

  if (bindings.has("root")) {
    emitNode(bindings.get("root"), 0);
  } else {
    for (const key of order) emitNode(bindings.get(key), 0);
    for (const expr of loose) emitNode(expr, 0);
  }

  return out.join("\n\n").trim();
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
