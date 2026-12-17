/** Lightweight, zero-dependency, XSS-safe, O(n) stateful code tokenizer for Markdown CodeBlock.
 *  Carries multi-line state (block comments, Python triple-quoted strings, JS/TS template literals,
 *  HTML comments) across lines with zero regex catastrophic backtracking, producing pure React
 *  token tuples (never innerHTML) and bounding input length for responsiveness. */

export type HighlightKind =
  | "plain"
  | "comment"
  | "string"
  | "keyword"
  | "number"
  | "literal"
  | "property"
  | "type"
  | "diffAdd"
  | "diffDel"
  | "diffHunk";

export interface HighlightToken {
  kind: HighlightKind;
  text: string;
}

const MAX_HIGHLIGHT_CHARS = 40_000;

const LANG_ALIASES: Record<string, string> = {
  ts: "js",
  tsx: "js",
  typescript: "js",
  js: "js",
  jsx: "js",
  javascript: "js",
  mjs: "js",
  cjs: "js",
  py: "py",
  python: "py",
  sh: "sh",
  bash: "sh",
  zsh: "sh",
  shell: "sh",
  json: "json",
  jsonc: "jsonc",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
  css: "css",
  scss: "css",
  html: "html",
  xml: "html",
  svg: "html",
  diff: "diff",
  patch: "diff",
  go: "go",
  golang: "go",
  rs: "rust",
  rust: "rust",
};

const KEYWORDS: Record<string, ReadonlySet<string>> = {
  js: new Set([
    "async", "await", "break", "case", "catch", "class", "const", "continue", "default",
    "delete", "do", "else", "enum", "export", "extends", "finally", "for", "from", "function",
    "if", "implements", "import", "in", "instanceof", "interface", "let", "new", "of",
    "private", "protected", "public", "readonly", "return", "static", "super", "switch",
    "this", "throw", "try", "type", "typeof", "var", "void", "while", "yield", "as",
  ]),
  py: new Set([
    "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
    "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
    "is", "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "try",
    "while", "with", "yield",
  ]),
  sh: new Set([
    "if", "then", "else", "elif", "fi", "for", "in", "do", "done", "while", "case", "esac",
    "function", "export", "local", "return", "exit", "set", "unset", "echo", "cd", "curl",
    "git", "docker", "npm", "pnpm", "npx", "uv", "pytest", "python", "python3",
  ]),
  sql: new Set([
    "select", "from", "where", "join", "left", "right", "inner", "outer", "on", "group",
    "by", "order", "limit", "offset", "insert", "into", "values", "update", "set", "delete",
    "create", "table", "alter", "drop", "index", "as", "and", "or", "not", "in", "is",
    "distinct", "having", "union", "with", "case", "when", "then", "else", "end",
  ]),
  go: new Set([
    "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
    "for", "func", "go", "goto", "if", "import", "interface", "map", "package", "range",
    "return", "select", "struct", "switch", "type", "var",
  ]),
  rust: new Set([
    "as", "async", "await", "break", "const", "continue", "crate", "else", "enum", "extern",
    "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut", "pub",
    "ref", "return", "self", "Self", "static", "struct", "super", "trait", "type", "unsafe",
    "use", "where", "while",
  ]),
};

const LITERALS = new Set(["true", "false", "null", "undefined", "None", "True", "False", "nil", "NaN", "Infinity"]);
const SQL_LITERALS = new Set(["true", "false", "null"]);
const PASCAL_TYPE_RE = /^[A-Z][A-Za-z0-9_]*[a-z][A-Za-z0-9_]*$/;
const IDENT_START_RE = /[A-Za-z_$]/;
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/;
const DIGIT_RE = /[0-9]/;
const HEX_DIGIT_RE = /[0-9a-fA-F]/;
const BASH_COMMENT_PREV_RE = /[\s;|&(]/;
const CSS_UNIT_RE = /^[0-9]+(?:\.[0-9]+)?(?:px|rem|em|%|vh|vw|ms|s|deg)?\b/;
const CSS_PROP_RE = /^([A-Za-z-]+)(\s*:)/;
const CSS_VAR_RE = /^--[A-Za-z0-9_-]+/;
const HTML_TAG_RE = /^<\/?[A-Za-z][A-Za-z0-9:-]*/;
const HTML_ATTR_RE = /^(\s+[A-Za-z_:@.-]+)(=)/;
const YAML_KEY_RE = /^(\s*(?:-\s+)?)([A-Za-z0-9_.-]+)(\s*:)([\s\S]*)$/;
const YAML_NUM_RE = /^-?\d+(?:\.\d+)?$/;

type MultiLineState =
  | null
  | { kind: "blockComment" }
  | { kind: "htmlComment" }
  | { kind: "tripleQuote"; quote: '"""' | "'''" }
  | { kind: "template" };

function pushToken(out: HighlightToken[], kind: HighlightKind, text: string): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
  } else {
    out.push({ kind, text });
  }
}

export function normalizeCodeLang(rawLang: string): string {
  const token = rawLang.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return LANG_ALIASES[token] ?? token;
}

function tokenizeDiffLine(line: string): HighlightToken[] {
  if (line.startsWith("@@")) return [{ kind: "diffHunk", text: line }];
  if (line.startsWith("+++") || line.startsWith("---")) return [{ kind: "comment", text: line }];
  if (line.startsWith("+")) return [{ kind: "diffAdd", text: line }];
  if (line.startsWith("-")) return [{ kind: "diffDel", text: line }];
  return [{ kind: "plain", text: line }];
}

function findYamlCommentStart(line: string): number {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return i;
    }
  }
  return -1;
}

function tokenizeYamlLine(line: string): HighlightToken[] {
  const tokens: HighlightToken[] = [];
  const commentIdx = findYamlCommentStart(line);
  const codePart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
  const commentPart = commentIdx >= 0 ? line.slice(commentIdx) : "";

  const keyMatch = YAML_KEY_RE.exec(codePart);
  if (keyMatch) {
    if (keyMatch[1]) pushToken(tokens, "plain", keyMatch[1]);
    pushToken(tokens, "property", keyMatch[2]);
    pushToken(tokens, "plain", keyMatch[3]);
    const rest = keyMatch[4];
    const valueMatch = /^(\s*)(.*?)(\s*)$/.exec(rest);
    const leadWs = valueMatch?.[1] ?? "";
    const trimmed = valueMatch?.[2] ?? rest.trim();
    const trailWs = valueMatch?.[3] ?? "";
    if (!trimmed) {
      if (rest) pushToken(tokens, "plain", rest);
    } else {
      if (leadWs) pushToken(tokens, "plain", leadWs);
      if (
        (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
        (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
      ) {
        pushToken(tokens, "string", trimmed);
      } else if (YAML_NUM_RE.test(trimmed)) {
        pushToken(tokens, "number", trimmed);
      } else if (LITERALS.has(trimmed)) {
        pushToken(tokens, "literal", trimmed);
      } else {
        pushToken(tokens, "plain", trimmed);
      }
      if (trailWs) pushToken(tokens, "plain", trailWs);
    }
  } else if (codePart) {
    pushToken(tokens, "plain", codePart);
  }
  if (commentPart) pushToken(tokens, "comment", commentPart);
  return tokens.length > 0 ? tokens : [{ kind: "plain", text: "" }];
}

function scanQuoted(line: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return line.length;
}

function scanNumber(line: string, start: number): number {
  let i = start;
  if (line[i] === "-") i += 1;
  if (line[i] === "0" && (line[i + 1] === "x" || line[i + 1] === "X")) {
    i += 2;
    while (i < line.length && HEX_DIGIT_RE.test(line[i])) i += 1;
    return i;
  }
  while (i < line.length && DIGIT_RE.test(line[i])) i += 1;
  if (line[i] === "." && i + 1 < line.length && DIGIT_RE.test(line[i + 1])) {
    i += 1;
    while (i < line.length && DIGIT_RE.test(line[i])) i += 1;
  }
  if ((line[i] === "e" || line[i] === "E") && i + 1 < line.length) {
    let j = i + 1;
    if (line[j] === "+" || line[j] === "-") j += 1;
    if (j < line.length && DIGIT_RE.test(line[j])) {
      i = j;
      while (i < line.length && DIGIT_RE.test(line[i])) i += 1;
    }
  }
  return i;
}

function tokenizeJsonLine(
  line: string,
  allowComments: boolean,
  state: MultiLineState,
): { tokens: HighlightToken[]; state: MultiLineState } {
  const out: HighlightToken[] = [];
  let i = 0;
  let curState = state;

  while (i < line.length) {
    if (curState?.kind === "blockComment") {
      const end = line.indexOf("*/", i);
      if (end < 0) {
        pushToken(out, "comment", line.slice(i));
        return { tokens: out, state: curState };
      }
      pushToken(out, "comment", line.slice(i, end + 2));
      i = end + 2;
      curState = null;
      continue;
    }
    const ch = line[i];
    if (allowComments && ch === "/" && line[i + 1] === "/") {
      pushToken(out, "comment", line.slice(i));
      break;
    }
    if (allowComments && ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        pushToken(out, "comment", line.slice(i));
        curState = { kind: "blockComment" };
        break;
      }
      pushToken(out, "comment", line.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (ch === '"') {
      const end = scanQuoted(line, i, '"');
      let wsEnd = end;
      while (wsEnd < line.length && (line[wsEnd] === " " || line[wsEnd] === "\t")) wsEnd += 1;
      const isKey = line[wsEnd] === ":";
      pushToken(out, isKey ? "property" : "string", line.slice(i, end));
      i = end;
      continue;
    }
    if (DIGIT_RE.test(ch) || (ch === "-" && i + 1 < line.length && DIGIT_RE.test(line[i + 1]))) {
      const end = scanNumber(line, i);
      pushToken(out, "number", line.slice(i, end));
      i = end;
      continue;
    }
    if (IDENT_START_RE.test(ch)) {
      let end = i + 1;
      while (end < line.length && IDENT_CHAR_RE.test(line[end])) end += 1;
      const word = line.slice(i, end);
      pushToken(out, word === "true" || word === "false" || word === "null" ? "literal" : "plain", word);
      i = end;
      continue;
    }
    pushToken(out, "plain", ch);
    i += 1;
  }

  return { tokens: out.length > 0 ? out : [{ kind: "plain", text: "" }], state: curState };
}

function tokenizeCssLine(
  line: string,
  state: MultiLineState,
): { tokens: HighlightToken[]; state: MultiLineState } {
  const out: HighlightToken[] = [];
  let i = 0;
  let curState = state;

  while (i < line.length) {
    if (curState?.kind === "blockComment") {
      const end = line.indexOf("*/", i);
      if (end < 0) {
        pushToken(out, "comment", line.slice(i));
        return { tokens: out, state: curState };
      }
      pushToken(out, "comment", line.slice(i, end + 2));
      i = end + 2;
      curState = null;
      continue;
    }
    const ch = line[i];
    if (ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        pushToken(out, "comment", line.slice(i));
        curState = { kind: "blockComment" };
        break;
      }
      pushToken(out, "comment", line.slice(i, end + 2));
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(line, i, ch);
      pushToken(out, "string", line.slice(i, end));
      i = end;
      continue;
    }
    const slice = line.slice(i);
    if (ch === "-" && line[i + 1] === "-") {
      const m = CSS_VAR_RE.exec(slice);
      if (m) {
        pushToken(out, "keyword", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (/[A-Za-z-]/.test(ch) && (i === 0 || !/[A-Za-z0-9_-]/.test(line[i - 1]))) {
      const pm = CSS_PROP_RE.exec(slice);
      if (pm) {
        pushToken(out, "property", pm[1]);
        pushToken(out, "plain", pm[2]);
        i += pm[0].length;
        continue;
      }
    }
    if (DIGIT_RE.test(ch) && (i === 0 || !/[A-Za-z0-9_-]/.test(line[i - 1]))) {
      const nm = CSS_UNIT_RE.exec(slice);
      if (nm) {
        pushToken(out, "number", nm[0]);
        i += nm[0].length;
        continue;
      }
    }
    pushToken(out, "plain", ch);
    i += 1;
  }

  return { tokens: out.length > 0 ? out : [{ kind: "plain", text: "" }], state: curState };
}

function tokenizeHtmlLine(
  line: string,
  state: MultiLineState,
): { tokens: HighlightToken[]; state: MultiLineState } {
  const out: HighlightToken[] = [];
  let i = 0;
  let curState = state;

  while (i < line.length) {
    if (curState?.kind === "htmlComment") {
      const end = line.indexOf("-->", i);
      if (end < 0) {
        pushToken(out, "comment", line.slice(i));
        return { tokens: out, state: curState };
      }
      pushToken(out, "comment", line.slice(i, end + 3));
      i = end + 3;
      curState = null;
      continue;
    }
    const ch = line[i];
    if (ch === "<" && line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      if (end < 0) {
        pushToken(out, "comment", line.slice(i));
        curState = { kind: "htmlComment" };
        break;
      }
      pushToken(out, "comment", line.slice(i, end + 3));
      i = end + 3;
      continue;
    }
    if (ch === "<") {
      const tm = HTML_TAG_RE.exec(line.slice(i));
      if (tm) {
        pushToken(out, "keyword", tm[0]);
        i += tm[0].length;
        continue;
      }
    }
    if (ch === " " || ch === "\t") {
      const am = HTML_ATTR_RE.exec(line.slice(i));
      if (am) {
        pushToken(out, "property", am[1]);
        pushToken(out, "plain", am[2]);
        i += am[0].length;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuoted(line, i, ch);
      pushToken(out, "string", line.slice(i, end));
      i = end;
      continue;
    }
    pushToken(out, "plain", ch);
    i += 1;
  }

  return { tokens: out.length > 0 ? out : [{ kind: "plain", text: "" }], state: curState };
}

function tokenizeCodeLine(
  line: string,
  lang: string,
  state: MultiLineState,
): { tokens: HighlightToken[]; state: MultiLineState } {
  const kws = KEYWORDS[lang];
  const out: HighlightToken[] = [];
  let i = 0;
  let curState = state;

  while (i < line.length) {
    if (curState?.kind === "blockComment") {
      const end = line.indexOf("*/", i);
      if (end < 0) {
        pushToken(out, "comment", line.slice(i));
        return { tokens: out, state: curState };
      }
      pushToken(out, "comment", line.slice(i, end + 2));
      i = end + 2;
      curState = null;
      continue;
    }
    if (curState?.kind === "tripleQuote") {
      const q = curState.quote;
      const end = line.indexOf(q, i);
      if (end < 0) {
        pushToken(out, "string", line.slice(i));
        return { tokens: out, state: curState };
      }
      pushToken(out, "string", line.slice(i, end + 3));
      i = end + 3;
      curState = null;
      continue;
    }
    if (curState?.kind === "template") {
      let j = i;
      let closed = false;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === "`") {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      pushToken(out, "string", line.slice(i, j));
      i = j;
      if (closed) curState = null;
      continue;
    }

    const ch = line[i];

    // Comments
    if (lang === "py" && ch === "#") {
      pushToken(out, "comment", line.slice(i));
      break;
    }
    if (lang === "sh" && ch === "#" && (i === 0 || BASH_COMMENT_PREV_RE.test(line[i - 1]))) {
      pushToken(out, "comment", line.slice(i));
      break;
    }
    if (lang === "sql" && ch === "-" && line[i + 1] === "-") {
      pushToken(out, "comment", line.slice(i));
      break;
    }
    if (lang !== "py" && lang !== "sh" && ch === "/" && line[i + 1] === "/") {
      pushToken(out, "comment", line.slice(i));
      break;
    }
    if (lang !== "py" && lang !== "sh" && ch === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) {
        pushToken(out, "comment", line.slice(i));
        curState = { kind: "blockComment" };
        break;
      }
      pushToken(out, "comment", line.slice(i, end + 2));
      i = end + 2;
      continue;
    }

    // Python triple-quoted strings / docstrings
    if (lang === "py" && (line.startsWith('"""', i) || line.startsWith("'''", i))) {
      const q = line.slice(i, i + 3) as '"""' | "'''";
      const end = line.indexOf(q, i + 3);
      if (end < 0) {
        pushToken(out, "string", line.slice(i));
        curState = { kind: "tripleQuote", quote: q };
        break;
      }
      pushToken(out, "string", line.slice(i, end + 3));
      i = end + 3;
      continue;
    }

    // JS/TS multi-line template literals
    if (lang === "js" && ch === "`") {
      let j = i + 1;
      let closed = false;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === "`") {
          j += 1;
          closed = true;
          break;
        }
        j += 1;
      }
      pushToken(out, "string", line.slice(i, j));
      i = j;
      if (!closed) curState = { kind: "template" };
      continue;
    }

    // Double-quoted strings (all code languages)
    if (ch === '"') {
      const end = scanQuoted(line, i, '"');
      pushToken(out, "string", line.slice(i, end));
      i = end;
      continue;
    }

    // Single-quoted strings / Rust char literals (preserve Rust lifetimes like `'a`, `'static`)
    if (ch === "'") {
      if (lang === "rust") {
        // Match char literal `'x'` or `'\n'`, otherwise leave lifetime `'a` as plain/type.
        const charMatch = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F_]+\}|.)|[^'\\])'/.exec(line.slice(i));
        if (charMatch) {
          pushToken(out, "string", charMatch[0]);
          i += charMatch[0].length;
          continue;
        }
        const lifetimeMatch = /^'[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(i));
        if (lifetimeMatch) {
          pushToken(out, "type", lifetimeMatch[0]);
          i += lifetimeMatch[0].length;
          continue;
        }
        pushToken(out, "plain", ch);
        i += 1;
        continue;
      }
      // Avoid mis-tokenizing English apostrophes inside JSX text (`Don't`) when preceded by a word char.
      if (lang === "js" && i > 0 && IDENT_CHAR_RE.test(line[i - 1])) {
        pushToken(out, "plain", ch);
        i += 1;
        continue;
      }
      const end = scanQuoted(line, i, "'");
      pushToken(out, "string", line.slice(i, end));
      i = end;
      continue;
    }

    // Numbers
    if (DIGIT_RE.test(ch) && (i === 0 || !IDENT_CHAR_RE.test(line[i - 1]))) {
      const end = scanNumber(line, i);
      pushToken(out, "number", line.slice(i, end));
      i = end;
      continue;
    }

    // Identifiers, keywords, literals, PascalCase types
    if (IDENT_START_RE.test(ch)) {
      let end = i + 1;
      while (end < line.length && IDENT_CHAR_RE.test(line[end])) end += 1;
      const ident = line.slice(i, end);
      const probe = lang === "sql" ? ident.toLowerCase() : ident;
      if (lang === "sql" ? SQL_LITERALS.has(probe) : LITERALS.has(ident)) {
        pushToken(out, "literal", ident);
      } else if (kws?.has(probe)) {
        pushToken(out, "keyword", ident);
      } else if (lang !== "sql" && lang !== "sh" && PASCAL_TYPE_RE.test(ident)) {
        pushToken(out, "type", ident);
      } else {
        pushToken(out, "plain", ident);
      }
      i = end;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return { tokens: out.length > 0 ? out : [{ kind: "plain", text: "" }], state: curState };
}

/** Tokenize source code line-by-line with cross-line lexer state for safe React rendering. */
export function highlightCodeLines(code: string, rawLang: string): HighlightToken[][] {
  const lines = code.replace(/\r\n/g, "\n").split("\n");
  if (code.length > MAX_HIGHLIGHT_CHARS) {
    return lines.map((text) => [{ kind: "plain", text }]);
  }
  const lang = normalizeCodeLang(rawLang);
  if (lang === "diff") return lines.map(tokenizeDiffLine);
  if (lang === "yaml") return lines.map(tokenizeYamlLine);

  let state: MultiLineState = null;
  if (lang === "json" || lang === "jsonc") {
    return lines.map((line) => {
      const res = tokenizeJsonLine(line, lang === "jsonc", state);
      state = res.state;
      return res.tokens;
    });
  }
  if (lang === "css") {
    return lines.map((line) => {
      const res = tokenizeCssLine(line, state);
      state = res.state;
      return res.tokens;
    });
  }
  if (lang === "html") {
    return lines.map((line) => {
      const res = tokenizeHtmlLine(line, state);
      state = res.state;
      return res.tokens;
    });
  }
  if (lang in KEYWORDS) {
    return lines.map((line) => {
      const res = tokenizeCodeLine(line, lang, state);
      state = res.state;
      return res.tokens;
    });
  }
  return lines.map((text) => [{ kind: "plain", text }]);
}
