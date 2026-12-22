/** Security pre-screening, shared target validators, and Markdown export for OpenUI Stage 1.
 *  Blocks `@openuidev/lang-core` DoS vectors (`@Each`, `+` DAG doubling, `Query` timer leaks,
 *  `$state` mutation directives) before parsing, and validates entity/meeting/view targets
 *  consistently at both render time and click dispatch time. */
import { isSafeNavEntityPath, sanitizeToolUiPayload, type UiNavigationView } from "../../surfaces/chatMeta";
import { isSafeTaskPath, resolveTaskWorkspaceTarget } from "../taskMutations";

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

export const OPENUI_WIDGET_FENCE_LANG = "openui-widget";
export const MAX_WIDGET_VARS = 16;
export const MAX_WIDGET_EACH = 4;

const WIDGET_DISALLOWED_DIRECTIVES = new Set(["OpenUrl", "ToAssistant", "Run"]);
const WIDGET_DISALLOWED_CALL_NAMES = new Set([
  "Query",
  "Mutation",
  "HtmlView",
  "YouTube",
  "Image",
  "Link",
  "Form",
  "Svg",
  "Circle",
  "Ellipse",
  "Rect",
  "Line",
  "Path",
  "Polyline",
  "Polygon",
  "SvgText",
  "G",
  "Celebration",
  "Script",
]);

/** Lexical security pre-screen strictly for fenced ```openui-widget blocks backed by the
 *  `@openuidev/intelligent-ui-library` safe subset. Permits bounded reactive `$var` state,
 *  `@Set`/`@Reset`, `@Each` (<= 4), and binary `+`, while blocking `Query`/`Mutation`,
 *  external embeds/egress, `@OpenUrl`/`@ToAssistant`/`@Run`, and `+` DAG doubling. */
export function screenWidgetOpenUiCode(code: string): OpenUiScreenResult {
  if (code.length > MAX_OPENUI_BLOCK_CHARS) {
    return { ok: false, reason: "Interactive widget exceeded the 24 KB safety limit." };
  }
  const nonEmptyLines = code.split(/\r?\n/).filter((ln) => ln.trim().length > 0);
  if (nonEmptyLines.length > MAX_OPENUI_STATEMENTS) {
    return { ok: false, reason: `Interactive widget exceeded the ${MAX_OPENUI_STATEMENTS}-statement limit.` };
  }

  let depth = 0;
  let inStr: '"' | "'" | null = null;
  let escaped = false;
  let eachCount = 0;
  const widgetVars = new Set<string>();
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

    if (c === "#" || (c === "/" && i + 1 < n && code[i + 1] === "/")) {
      while (i < n && code[i] !== "\n") i += 1;
      continue;
    }

    if (c === "(" || c === "[" || c === "{") {
      depth += 1;
      if (depth > MAX_OPENUI_NESTING_DEPTH) {
        return { ok: false, reason: "Interactive widget exceeded maximum nesting depth." };
      }
      continue;
    }
    if (c === ")" || c === "]" || c === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }

    if (c === "$" && i + 1 < n && /[A-Za-z_]/.test(code[i + 1])) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(code[j])) j += 1;
      widgetVars.add(code.slice(i + 1, j));
      if (widgetVars.size > MAX_WIDGET_VARS) {
        return { ok: false, reason: `Interactive widget exceeded the ${MAX_WIDGET_VARS}-variable limit.` };
      }
      i = j - 1;
      continue;
    }

    if (c === "@") {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(code[j])) j += 1;
      const name = code.slice(i + 1, j);
      if (WIDGET_DISALLOWED_DIRECTIVES.has(name)) {
        return { ok: false, reason: `Directive @${name} is not permitted in widgets.` };
      }
      if (name === "Each") {
        eachCount += 1;
        if (eachCount > MAX_WIDGET_EACH) {
          return { ok: false, reason: `Interactive widget exceeded the ${MAX_WIDGET_EACH}-loop (@Each) limit.` };
        }
      }
      i = j - 1;
      continue;
    }

    if (/[A-Za-z_]/.test(c)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_]/.test(code[j])) j += 1;
      const ident = code.slice(i, j);
      if (WIDGET_DISALLOWED_CALL_NAMES.has(ident)) {
        let k = j;
        while (k < n && (code[k] === " " || code[k] === "\t")) k += 1;
        if (k < n && code[k] === "(") {
          return { ok: false, reason: `Component or directive ${ident}(...) is not permitted in widgets.` };
        }
      }
      i = j - 1;
    }
  }

function stripCommentsAndStringsForLineCheck(line: string): string {
  const out: string[] = [];
  let inStr: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === inStr) {
        inStr = null;
        out.push(c);
      }
      continue;
    }
    if (c === "#" || (c === "/" && i + 1 < line.length && line[i + 1] === "/")) {
      break;
    }
    if (c === '"' || c === "'") {
      inStr = c;
      out.push(c, c);
      continue;
    }
    out.push(c);
  }
  return out.join("");
}

function unwrapOuterParens(raw: string): string {
  let s = raw.trim();
  while (s.startsWith("(") && s.endsWith(")")) {
    let depth = 0;
    let wrapsWhole = true;
    for (let i = 0; i < s.length; i += 1) {
      if (s[i] === "(") depth += 1;
      else if (s[i] === ")") depth -= 1;
      if (depth === 0 && i < s.length - 1) {
        wrapsWhole = false;
        break;
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

  // Block exponential string/DAG doubling (`b = a + a`, `b = (a) + (a)`) and direct/indirect cycles.
  const assignDeps = new Map<string, Set<string>>();
  for (const rawLine of nonEmptyLines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("#") || trimmed.startsWith("//") || trimmed.startsWith("$")) continue;
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(trimmed);
    if (!assign) continue;
    const lhs = assign[1];
    const rhsClean = stripCommentsAndStringsForLineCheck(assign[2]);
    if (lhs !== "root" && new RegExp(`(?<![A-Za-z0-9_$@.])${lhs}(?![A-Za-z0-9_])(?!\\s*:)`).test(rhsClean)) {
      return { ok: false, reason: "Self-referential variable assignment is not permitted in widgets." };
    }
    if (lhs !== "root") {
      const deps = new Set<string>();
      const identRe = /(?<![A-Za-z0-9_$@.])([A-Za-z_][A-Za-z0-9_]*)(?![A-Za-z0-9_])(?!\s*[:(])/g;
      let m: RegExpExecArray | null;
      while ((m = identRe.exec(rhsClean)) !== null) {
        if (m[1] !== "true" && m[1] !== "false" && m[1] !== "null") deps.add(m[1]);
      }
      assignDeps.set(lhs, deps);
    }
    if (rhsClean.includes("+")) {
      const counts = new Map<string, number>();
      const terms = rhsClean.split("+");
      for (const term of terms) {
        const bare = unwrapOuterParens(term);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(bare)) {
          const next = (counts.get(bare) ?? 0) + 1;
          if (next >= 2) {
            return { ok: false, reason: "Repeated variable doubling with '+' is not permitted in widgets." };
          }
          counts.set(bare, next);
        }
      }
    }
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const hasCycle = (node: string): boolean => {
    if (visiting.has(node)) return true;
    if (visited.has(node)) return false;
    visiting.add(node);
    const nexts = assignDeps.get(node);
    if (nexts) {
      for (const dep of nexts) {
        if (assignDeps.has(dep) && hasCycle(dep)) return true;
      }
    }
    visiting.delete(node);
    visited.add(node);
    return false;
  };
  for (const key of assignDeps.keys()) {
    if (hasCycle(key)) {
      return { ok: false, reason: "Circular variable assignment is not permitted in widgets." };
    }
  }

  return { ok: true };
}

/** True when `text` contains at least one top-level, non-empty, guard-passing ```openui-widget fence. */
export function textHasValidOpenUiWidget(text?: string | null): boolean {
  if (!text || !/openui-widget/i.test(text)) return false;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const open = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(lines[i]);
    if (!open) {
      i += 1;
      continue;
    }
    const ch = open[1][0];
    const len = open[1].length;
    const info = open[2] ?? "";
    if (ch === "`" && info.includes("`")) {
      i += 1;
      continue;
    }
    const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    const bodyLines: string[] = [];
    i += 1;
    while (i < lines.length) {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[i]);
      if (close && close[1][0] === ch && close[1].length >= len) {
        i += 1;
        break;
      }
      bodyLines.push(lines[i]);
      i += 1;
    }
    if (lang === OPENUI_WIDGET_FENCE_LANG) {
      const body = bodyLines.join("\n").trim();
      if (body && screenWidgetOpenUiCode(body).ok) return true;
    }
  }
  return false;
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
 *  stream completion when initial parsing fails). Re-screens with the mode-appropriate guard. */
export function repairOpenUiSyntax(
  rawCode: string,
  options?: { mode?: "standard" | "widget" },
): string | null {
  const mode = options?.mode ?? "standard";
  if (!rawCode || rawCode.length > MAX_OPENUI_BLOCK_CHARS) return null;
  const normalizedInput = rawCode.replace(/\r\n/g, "\n").trim();
  if (!normalizedInput) return null;
  let s = normalizedInput;

  // 1. Strip accidental outer markdown fence wrappers inside the block
  const lines = s.split("\n");
  if (lines.length >= 2 && /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*(?:openui(?:-lang|-widget)?)?[ \t]*$/i.test(lines[0])) {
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
  //      non-blank line starts a new `id = ` or `$var = ` assignment or at EOF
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
    const nextStartsAssign = /^[ \t]*\$?[A-Za-z_][A-Za-z0-9_]*[ \t]*=/.test(nextNonEmptyLine);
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
        const prevCh = i > 0 ? line[i - 1] : "";
        let k = j;
        while (k < n && (line[k] === " " || line[k] === "\t")) k += 1;
        const isProtectedIdent = prevCh === "$" || prevCh === "." || (k < n && line[k] === ":");
        if (!isProtectedIdent && ident === "True") out.push("true");
        else if (!isProtectedIdent && ident === "False") out.push("false");
        else if (!isProtectedIdent && ident === "None") out.push("null");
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
  const screenResult =
    mode === "widget" ? screenWidgetOpenUiCode(repaired) : screenOpenUiCode(repaired);
  if (!screenResult.ok) return null;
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

const CRON_MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const CRON_DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const DOW_LABELS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

function parseCronToken(token: string, min: number, max: number, names?: Record<string, number>): number | null {
  const upper = token.toUpperCase();
  if (names && Object.hasOwn(names, upper)) return names[upper];
  if (!/^\d{1,2}$/.test(token)) return null;
  const num = Number(token);
  return Number.isInteger(num) && num >= min && num <= max ? num : null;
}

function validateCronField(field: string, min: number, max: number, names?: Record<string, number>): boolean {
  if (!field) return false;
  const parts = field.split(",");
  if (parts.length > 24) return false;
  for (const part of parts) {
    if (!part) return false;
    const stepSplit = part.split("/");
    if (stepSplit.length > 2) return false;
    const [base, stepStr] = stepSplit;
    if (stepStr !== undefined) {
      if (!/^\d{1,2}$/.test(stepStr)) return false;
      const step = Number(stepStr);
      if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return false;
    }
    if (base === "*") continue;
    if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2) return false;
      const lo = parseCronToken(rangeParts[0], min, max, names);
      const hi = parseCronToken(rangeParts[1], min, max, names);
      if (lo === null || hi === null || lo > hi) return false;
      continue;
    }
    if (stepStr !== undefined) {
      // Standard cron `n/step` starts at `n` and increments by `step`
      const start = parseCronToken(base, min, max, names);
      if (start === null) return false;
      continue;
    }
    if (parseCronToken(base, min, max, names) === null) return false;
  }
  return true;
}

const MAX_DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function expandCronFieldValues(
  field: string,
  min: number,
  max: number,
  names?: Record<string, number>,
): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [base, stepStr] = part.split("/");
    const step = stepStr !== undefined ? Number(stepStr) : 1;
    if (!Number.isInteger(step) || step < 1) continue;
    if (base === "*") {
      for (let v = min; v <= max; v += step) values.add(v);
      continue;
    }
    if (base.includes("-")) {
      const [loS, hiS] = base.split("-");
      const lo = parseCronToken(loS, min, max, names);
      const hi = parseCronToken(hiS, min, max, names);
      if (lo !== null && hi !== null && lo <= hi) {
        for (let v = lo; v <= hi; v += step) values.add(v);
      }
      continue;
    }
    const single = parseCronToken(base, min, max, names);
    if (single !== null) {
      if (stepStr !== undefined) {
        for (let v = single; v <= max; v += step) values.add(v);
      } else {
        values.add(single);
      }
    }
  }
  return values;
}

/** Validate a standard 5-field cron schedule (`minute hour day-of-month month day-of-week`). */
export function validateCronExpression(raw: string): { ok: true; normalized: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "Cron schedule is required." };
  if (/[\x00-\x1f\x7f]/.test(raw)) return { ok: false, error: "Cron schedule cannot contain control characters." };
  const normalized = raw.trim().replace(/\s+/g, " ");
  if (!normalized || normalized.length > 100) {
    return { ok: false, error: "Enter a standard 5-field cron schedule (e.g. 0 9 * * 1-5)." };
  }
  const fields = normalized.split(" ");
  if (fields.length !== 5) {
    return { ok: false, error: "Cron schedule must have exactly 5 fields: minute hour day month weekday." };
  }
  const [minF, hrF, domF, monF, dowF] = fields;
  if (!validateCronField(minF, 0, 59)) return { ok: false, error: "Invalid minute field (0–59)." };
  if (!validateCronField(hrF, 0, 23)) return { ok: false, error: "Invalid hour field (0–23)." };
  if (!validateCronField(domF, 1, 31)) return { ok: false, error: "Invalid day-of-month field (1–31)." };
  if (!validateCronField(monF, 1, 12, CRON_MONTH_NAMES)) return { ok: false, error: "Invalid month field (1–12)." };
  if (!validateCronField(dowF, 0, 7, CRON_DOW_NAMES)) return { ok: false, error: "Invalid weekday field (0–7 or SUN–SAT)." };

  // Reject impossible day/month combinations (e.g. Feb 30/31, Apr 31) that fail silently in croniter
  if (domF !== "*" && monF !== "*") {
    const domVals = expandCronFieldValues(domF, 1, 31);
    const monVals = expandCronFieldValues(monF, 1, 12, CRON_MONTH_NAMES);
    let reachable = false;
    for (const mo of monVals) {
      const maxDay = MAX_DAYS_IN_MONTH[mo] ?? 31;
      for (const d of domVals) {
        if (d <= maxDay) {
          reachable = true;
          break;
        }
      }
      if (reachable) break;
    }
    if (!reachable) {
      return { ok: false, error: "Impossible calendar date in day/month fields (e.g. Feb 30/31)." };
    }
  }
  return { ok: true, normalized };
}

/** Human-readable preview for common 5-field cron expressions (used by RoutineDraftForm). */
export function describeCronSchedule(raw: string): string {
  const checked = validateCronExpression(raw);
  if (!checked.ok) return "";
  const [minF, hrF, domF, monF, dowF] = checked.normalized.split(" ");
  const pad2 = (n: number) => String(n).padStart(2, "0");

  if (minF === "*" && hrF === "*" && domF === "*" && monF === "*" && dowF === "*") {
    return "Every minute";
  }
  const stepMinM = /^\*\/(\d{1,2})$/.exec(minF);
  if (stepMinM && hrF === "*" && domF === "*" && monF === "*" && dowF === "*") {
    const n = Number(stepMinM[1]);
    return n === 1 ? "Every minute" : `Every ${n} minutes`;
  }
  const stepHrM = /^\*\/(\d{1,2})$/.exec(hrF);
  if (/^\d{1,2}$/.test(minF) && stepHrM && domF === "*" && monF === "*" && dowF === "*") {
    const n = Number(stepHrM[1]);
    return n === 1 ? `Every hour at :${pad2(Number(minF))}` : `Every ${n} hours at :${pad2(Number(minF))}`;
  }
  if (/^\d{1,2}$/.test(minF) && hrF === "*" && domF === "*" && monF === "*" && dowF === "*") {
    const m = Number(minF);
    return m === 0 ? "Every hour on the hour" : `Every hour at :${pad2(m)}`;
  }

  if (/^\d{1,2}$/.test(minF) && /^\d{1,2}$/.test(hrF) && monF === "*") {
    const hhmm = `${pad2(Number(hrF))}:${pad2(Number(minF))}`;
    if (domF === "*" && dowF === "*") return `Daily at ${hhmm}`;
    const dowUpper = dowF.toUpperCase();
    if (domF === "*" && (dowUpper === "1-5" || dowUpper === "MON-FRI")) {
      return `Every weekday (Mon–Fri) at ${hhmm}`;
    }
    if (domF === "*" && (dowUpper === "0,6" || dowUpper === "6,0" || dowUpper === "SAT,SUN" || dowUpper === "SUN,SAT")) {
      return `Every weekend (Sat–Sun) at ${hhmm}`;
    }
    if (domF === "*") {
      const singleDow = parseCronToken(dowF, 0, 7, CRON_DOW_NAMES);
      if (singleDow !== null) {
        return `Every ${DOW_LABELS[singleDow % 7]} at ${hhmm}`;
      }
    }
    if (dowF === "*" && /^\d{1,2}$/.test(domF)) {
      return `Monthly on day ${Number(domF)} at ${hhmm}`;
    }
  }
  return `Custom schedule (${checked.normalized})`;
}

const NUMERIC_TZ_OFFSET_RE = /^(?:[+-]\d{2}(?::?\d{2})?|(?:UTC|GMT)[+-]\d{1,2}(?::?\d{2})?)$/i;
const IANA_TZ_SHAPE_RE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)*$/;
const CANONICAL_IANA_CASE_RE = /^(?:UTC|GMT|[A-Z][A-Za-z0-9_+.-]*(?:\/[A-Z0-9][A-Za-z0-9_+.-]*)*)$/;

/** Canonicalize an IANA timezone string compatible with Python Linux `ZoneInfo`.
 *  Rejects numeric offsets (`+07:00`), whitespace/control chars, and unknown zones;
 *  normalizes legacy aliases (`Asia/Saigon` -> `Asia/Ho_Chi_Minh`) and canonical casing. */
export function canonicalizeIanaTimezone(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  if (NUMERIC_TZ_OFFSET_RE.test(trimmed)) return null;
  if (!IANA_TZ_SHAPE_RE.test(trimmed)) return null;
  const lower = trimmed.toLowerCase();
  const candidate =
    lower === "asia/saigon" ? "Asia/Ho_Chi_Minh" : lower === "utc" ? "UTC" : trimmed;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: candidate }).resolvedOptions().timeZone;
    if (!resolved || NUMERIC_TZ_OFFSET_RE.test(resolved) || !IANA_TZ_SHAPE_RE.test(resolved)) {
      return null;
    }
    return resolved === "Asia/Saigon" ? "Asia/Ho_Chi_Minh" : resolved;
  } catch {
    return null;
  }
}

/** Normalize initial routine timezone (e.g. `Asia/Saigon` -> `Asia/Ho_Chi_Minh`) with browser fallback. */
export function normalizeRoutineTimezone(raw?: string | null): string {
  const trimmed = (raw || "").trim();
  if (trimmed) {
    const canon = canonicalizeIanaTimezone(trimmed);
    if (canon) return canon;
    return trimmed;
  }
  const fallback =
    typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" : "UTC";
  return canonicalizeIanaTimezone(fallback) || "UTC";
}

/** Strict Linux `ZoneInfo`-compatible IANA timezone validator: rejects numeric offsets (`+07:00`),
 *  lowercase/non-canonical names (`asia/ho_chi_minh`, `utc`), and empty/control strings. */
export function isValidIanaTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed || !CANONICAL_IANA_CASE_RE.test(trimmed)) return false;
  const canon = canonicalizeIanaTimezone(trimmed);
  if (!canon) return false;
  if (trimmed.toLowerCase() === canon.toLowerCase() && trimmed !== canon) return false;
  return true;
}

const EXTERNAL_TAINT_TOOLS = new Set([
  "reach_web_search",
  "reach_web_read",
  "reach_github_search",
  "reach_github_read",
  "websearch",
  "webfetch",
  "web_search",
  "web_fetch",
  "search_transcript",
  "get_transcript_window",
  "get_meeting_summary",
  "list_meetings",
  "list_upcoming_schedule",
  "sync_meeting_tasks",
  "consult_web_researcher",
  "consult_meeting_analyst",
  "agent_public_gatherer",
  "agent_internal_gatherer",
  "agent_product_agent",
  "agent_critic_agent",
]);

const INTERNAL_WORKSPACE_MCP_PREFIX_RE = /^mcp__tina[_-]workspace__/i;

function isTaintedToolName(rawName: string): boolean {
  const name = rawName.trim().toLowerCase();
  if (!name) return false;
  if (INTERNAL_WORKSPACE_MCP_PREFIX_RE.test(name)) {
    const inner = name.replace(INTERNAL_WORKSPACE_MCP_PREFIX_RE, "");
    return EXTERNAL_TAINT_TOOLS.has(inner);
  }
  if (EXTERNAL_TAINT_TOOLS.has(name)) return true;
  if (name.startsWith("mcp_") || name.startsWith("mcp:")) return true;
  return false;
}

function isTaintedOpEntry(op: unknown): boolean {
  if (!op) return false;
  if (typeof op === "string") {
    if (isTaintedToolName(op)) return true;
    const tokens = op.match(/[A-Za-z0-9_:-]+/g) ?? [];
    for (const tok of tokens) {
      if (isTaintedToolName(tok)) return true;
    }
    return false;
  }
  if (typeof op === "object") {
    const rec = op as Record<string, unknown>;
    for (const key of ["tool", "name", "label", "text"]) {
      if (typeof rec[key] === "string" && isTaintedOpEntry(rec[key])) return true;
    }
  }
  return false;
}

/** Return true when a chat reply drew on web sources, GitHub/Reach tools, meeting transcripts,
 *  multi-agent gatherers, or external MCP tools (exempting safe internal `mcp__tina-workspace__*`). */
export function isExternalTaintedTurn(
  sources?: ReadonlyArray<unknown> | null,
  toolSteps?: ReadonlyArray<{ tool?: string }> | null,
  extra?: {
    ops?: ReadonlyArray<unknown> | null;
    approvals?: ReadonlyArray<unknown> | null;
  },
): boolean {
  if (Array.isArray(sources) && sources.length > 0) return true;
  if (Array.isArray(extra?.approvals) && extra.approvals.length > 0) return true;
  if (Array.isArray(toolSteps)) {
    for (const step of toolSteps) {
      if (typeof step?.tool === "string" && isTaintedToolName(step.tool)) return true;
    }
  }
  if (Array.isArray(extra?.ops)) {
    for (const op of extra.ops) {
      if (isTaintedOpEntry(op)) return true;
    }
  }
  return false;
}

/** Session-cumulative external taint: once any prior or current turn in a chat session drew on
 *  external web, transcript, multi-agent, or external MCP data, subsequent turns remain tainted. */
export function isSessionExternalTainted(
  messages: ReadonlyArray<{
    sources?: ReadonlyArray<unknown> | null;
    toolSteps?: ReadonlyArray<{ tool?: string }> | null;
    ops?: ReadonlyArray<unknown> | null;
    approvals?: ReadonlyArray<unknown> | null;
  }>,
  upToIndex?: number,
): boolean {
  const limit =
    typeof upToIndex === "number" ? Math.min(messages.length, upToIndex + 1) : messages.length;
  for (let i = 0; i < limit; i += 1) {
    const m = messages[i];
    if (
      m &&
      isExternalTaintedTurn(m.sources, m.toolSteps, { ops: m.ops, approvals: m.approvals })
    ) {
      return true;
    }
  }
  return false;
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
        const kind = astStr(resolve(args[0])).toLowerCase();
        const title = astStr(resolve(args[2]));
        const unit = astStr(resolve(args[3]));
        const unitPos = astStr(resolve(args[4]));
        const fmtVal = (n: number) =>
          !unit ? String(n) : unitPos === "prefix" ? `${unit}${n}` : unit === "%" ? `${n}%` : `${n} ${unit}`;
        const maxPts = kind === "progress_ring" ? 5 : 12;
        const items: string[] = [];
        for (const pt of resolveArray(args[1])) {
          if (items.length >= maxPts) break;
          if (!isAstCall(pt) || pt.name !== "ChartPoint") continue;
          const label = astStr(resolve(pt.args[0]));
          const num = astFiniteNum(resolve(pt.args[1]));
          if (label && num !== null) {
            items.push(`- ${label}: ${fmtVal(num)}`);
          }
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n"));
        }
        return;
      }
      case "MultiChartBlock": {
        const kind = astStr(resolve(args[0])).toLowerCase();
        const rawCats = resolveArray(args[1]).slice(0, 12);
        const keptCats: Array<{ origIdx: number; label: string }> = [];
        for (let cIdx = 0; cIdx < rawCats.length; cIdx += 1) {
          const label = astScalarStr(rawCats[cIdx]);
          if (label) keptCats.push({ origIdx: cIdx, label });
        }
        const title = astStr(resolve(args[3]));
        const unit = astStr(resolve(args[4]));
        const unitPos = astStr(resolve(args[5]));
        const fmtVal = (n: number) =>
          !unit ? String(n) : unitPos === "prefix" ? `${unit}${n}` : unit === "%" ? `${n}%` : `${n} ${unit}`;
        const seriesList: Array<{ name: string; vals: string[]; nums: Array<number | null> }> = [];
        for (const ser of resolveArray(args[2]).slice(0, 4)) {
          if (!isAstCall(ser) || ser.name !== "ChartSeries") continue;
          const sName = astStr(resolve(ser.args[0]));
          const rawVals = resolveArray(ser.args[1]);
          if (!sName || rawVals.length === 0) continue;
          const indices = keptCats.length > 0 ? keptCats.map((c) => c.origIdx) : rawVals.map((_, idx) => idx);
          const vals: string[] = [];
          const nums: Array<number | null> = [];
          for (const idx of indices) {
            const rawV = rawVals[idx];
            const num = astFiniteNum(rawV);
            nums.push(num);
            vals.push(num !== null ? fmtVal(num) : astScalarStr(rawV));
          }
          seriesList.push({ name: sName, vals, nums });
        }
        if (seriesList.length > 0) {
          if (title) out.push(`#### ${title}`);
          if (keptCats.length > 0) {
            const header = `| Series | ${keptCats.map((c) => escCell(c.label)).join(" | ")} |`;
            const sep = `| --- | ${keptCats.map(() => "---").join(" | ")} |`;
            const rows = seriesList.map(
              (s) => `| ${escCell(s.name)} | ${keptCats.map((_, idx) => escCell(s.vals[idx] ?? "")).join(" | ")} |`,
            );
            const includeStackedTotal =
              kind === "stacked_bar" &&
              seriesList.length > 1 &&
              seriesList.every((s) => s.nums.every((n) => n === null || n >= 0));
            if (includeStackedTotal) {
              const totals = keptCats.map((_, idx) => {
                const sum = seriesList.reduce((acc, s) => acc + Math.max(0, s.nums[idx] ?? 0), 0);
                const cleanSum = Number(sum.toFixed(6));
                return escCell(fmtVal(cleanSum === 0 ? 0 : cleanSum));
              });
              rows.push(`| **Total** | ${totals.join(" | ")} |`);
            }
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
      case "TaskChecklist": {
        const escInline = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim();
        const title = escInline(astStr(resolve(args[1])));
        const items: string[] = [];
        for (const item of resolveArray(args[0])) {
          if (!isAstCall(item) || item.name !== "TaskCheckItem") continue;
          const itemTitle = escInline(astStr(resolve(item.args[0])));
          const safePath = isSafeTaskPath(astStr(resolve(item.args[1])));
          if (!itemTitle || !safePath) continue;
          const wsRes = resolveTaskWorkspaceTarget(astStr(resolve(item.args[3])) || undefined);
          if (!wsRes.ok) continue;
          const done = resolve(item.args[2]) === true;
          const priority = escInline(astStr(resolve(item.args[4])));
          const due = escInline(astStr(resolve(item.args[5])));
          const meta = [priority, due ? `due ${due}` : ""].filter(Boolean).join(" · ");
          const wsTag = wsRes.slug ? ` [${escInline(wsRes.slug)}]` : "";
          items.push(
            `- [${done ? "x" : " "}] **${itemTitle}**${meta ? ` (${meta})` : ""} — \`${safePath}\`${wsTag}`,
          );
        }
        if (items.length > 0) {
          if (title) out.push(`#### ${title}`);
          out.push(items.join("\n"));
        }
        return;
      }
      case "TaskDraftForm": {
        const escInline = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim();
        const title = escInline(astStr(resolve(args[0])));
        const due = escInline(astStr(resolve(args[1])));
        const priority = escInline(astStr(resolve(args[2])));
        const workspace = escInline(astStr(resolve(args[3])));
        const rawNotes = astStr(resolve(args[4]));
        if (title) {
          out.push(`#### Draft Task: ${title}`);
          const metaLines: string[] = [];
          if (priority) metaLines.push(`- **Priority:** ${priority}`);
          if (due) metaLines.push(`- **Due:** ${due}`);
          if (workspace) metaLines.push(`- **Workspace:** ${workspace}`);
          if (metaLines.length > 0) out.push(metaLines.join("\n"));
          if (rawNotes) {
            const safeNotes = openuiToMarkdown(rawNotes).trim();
            if (safeNotes) out.push(safeNotes);
          }
        }
        return;
      }
      case "RoutineDraftForm": {
        const escInline = (s: string) => s.replace(/[\r\n]+/g, " ").replace(/`/g, "'").trim();
        const name = escInline(astStr(resolve(args[0])));
        const cron = escInline(astStr(resolve(args[1])));
        const rawPrompt = astStr(resolve(args[2]));
        const timezone = escInline(astStr(resolve(args[3])));
        if (name) {
          out.push(`#### Draft Routine: ${name}`);
          if (cron) {
            out.push(`- **Schedule:** \`${cron}\`${timezone ? ` (${timezone})` : ""}`);
          }
          if (rawPrompt) {
            const safePrompt = openuiToMarkdown(rawPrompt).trim();
            if (safePrompt) {
              out.push(
                safePrompt
                  .replace(/\r\n?/g, "\n")
                  .split("\n")
                  .map((ln) => `> ${ln}`)
                  .join("\n"),
              );
            }
          }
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

const SIMPLE_FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;
const SIMPLE_FENCE_CLOSE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/;

/** Linear-time O(n) CommonMark blockquote/list prefix stripper (zero catastrophic backtracking). */
function stripMdContainerPrefix(line: string): { rest: string; hasBlockquote: boolean } {
  const n = line.length;
  let pos = 0;
  let hasBlockquote = false;
  while (pos < n) {
    let ws = pos;
    while (ws < n && (line[ws] === " " || line[ws] === "\t")) ws += 1;
    if (ws >= n) break;
    const ch = line[ws];
    if (ch === ">") {
      hasBlockquote = true;
      pos = ws + 1;
      if (pos < n && (line[pos] === " " || line[pos] === "\t")) pos += 1;
      continue;
    }
    if ((ch === "-" || ch === "*" || ch === "+") && ws + 1 < n && (line[ws + 1] === " " || line[ws + 1] === "\t")) {
      pos = ws + 2;
      while (pos < n && (line[pos] === " " || line[pos] === "\t")) pos += 1;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let d = ws + 1;
      while (d < n && line[d] >= "0" && line[d] <= "9") d += 1;
      if (
        d < n &&
        (line[d] === "." || line[d] === ")") &&
        d + 1 < n &&
        (line[d + 1] === " " || line[d + 1] === "\t")
      ) {
        pos = d + 2;
        while (pos < n && (line[pos] === " " || line[pos] === "\t")) pos += 1;
        continue;
      }
    }
    break;
  }
  return { rest: line.slice(pos), hasBlockquote };
}

function stripLeadingBlockquotes(line: string): string {
  const n = line.length;
  let pos = 0;
  while (pos < n) {
    let ws = pos;
    while (ws < n && (line[ws] === " " || line[ws] === "\t")) ws += 1;
    if (ws < n && line[ws] === ">") {
      pos = ws + 1;
      if (pos < n && (line[pos] === " " || line[pos] === "\t")) pos += 1;
      continue;
    }
    break;
  }
  return line.slice(pos);
}

/** Shared clipboard helper with `document.execCommand("copy")` fallback for non-HTTPS LAN origins. */
export async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to execCommand fallback */
    }
  }
  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      return document.execCommand("copy");
    } catch {
      return false;
    } finally {
      document.body.removeChild(ta);
    }
  }
  return false;
}

/** Convert any fenced ```openui / ~~~openui blocks in a reply (including blockquote/list nested fences)
 *  into clean GFM Markdown for Copy, Share, Save to Knowledge, note title inference, and Checkpoint excerpts. */
export function openuiToMarkdown(raw: string): string {
  if (!raw || !/openui/i.test(raw)) return raw;
  const srcLines = raw.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  let changed = false;

  while (i < srcLines.length) {
    const { rest, hasBlockquote } = stripMdContainerPrefix(srcLines[i]);
    const m = SIMPLE_FENCE_OPEN_RE.exec(rest);
    if (m) {
      const ch = m[1][0];
      const len = m[1].length;
      const info = m[2] ?? "";
      const lang = info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
      if (!(ch === "`" && info.includes("`")) && OPENUI_FENCE_LANGS.has(lang)) {
        i += 1;
        const bodyLines: string[] = [];
        while (i < srcLines.length) {
          const closeStripped = stripMdContainerPrefix(srcLines[i]).rest;
          const cm = SIMPLE_FENCE_CLOSE_RE.exec(closeStripped);
          if (cm && cm[1][0] === ch && cm[1].length >= len) {
            i += 1;
            break;
          }
          bodyLines.push(hasBlockquote ? stripLeadingBlockquotes(srcLines[i]) : srcLines[i]);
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
