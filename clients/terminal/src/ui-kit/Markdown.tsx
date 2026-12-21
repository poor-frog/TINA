/** Markdown — a compact, self-contained markdown renderer (no npm dependency).
 *  Parses a markdown string into React nodes, styled with the terminal's dark tokens
 *  (--t1/--t2/--t3, --accent, --blue, --mono, --line, --panel, --panel2). Supports:
 *  headings (#..####), bold, italic, inline code, fenced ```code```, bullet + numbered
 *  lists, links (new tab, rel noreferrer), [[wikilinks]], blockquotes, horizontal rules,
 *  GFM pipe tables, paragraphs and line breaks. Intentionally a small subset — robust,
 *  not spec-complete. */
"use client";
import { Fragment, memo, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Card, CardGroup, EntityPathChip, InternalLink, Wikilink, isInternalHref } from "./docLinks";
import { InlineCitationBadge, type InlineCitationSource } from "./InlineCitationBadge";
import { WebSourcesLedger, matchWebSourcesBlock } from "./WebSourcesLedger";
import { highlightCodeLines, normalizeCodeLang, type HighlightKind } from "./codeHighlight";
import codeStyles from "./codeBlock.module.css";
import streamStyles from "./streamingText.module.css";

function StreamingCaret() {
  return <span className={streamStyles.caret} aria-hidden="true" data-testid="streaming-caret" />;
}

/** Smoothly reveals each incoming SSE text delta out of soft blur without re-animating
 *  already-settled prefix text or splitting a single delta across multiple DOM nodes. */
function StreamingRevealText({ text }: { text: string }) {
  const stateRef = useRef<{
    prev: string;
    settled: string;
    deltas: Array<{ id: number; text: string }>;
    nextId: number;
  }>({ prev: "", settled: "", deltas: [], nextId: 1 });

  const s = stateRef.current;
  if (text !== s.prev) {
    if (s.prev.length > 0 && text.startsWith(s.prev)) {
      const added = text.slice(s.prev.length);
      if (added) {
        s.deltas = [...s.deltas, { id: s.nextId++, text: added }];
        while (s.deltas.length > 24) {
          const oldest = s.deltas.shift();
          if (oldest) s.settled += oldest.text;
        }
      }
    } else {
      s.settled = "";
      s.deltas = text ? [{ id: s.nextId++, text }] : [];
    }
    s.prev = text;
  }

  if (!s.settled && s.deltas.length === 1) {
    return (
      <span key={s.deltas[0].id} className={streamStyles.word}>
        {s.deltas[0].text}
      </span>
    );
  }
  return (
    <>
      {s.settled}
      {s.deltas.map((d) => (
        <span key={d.id} className={streamStyles.word}>
          {d.text}
        </span>
      ))}
    </>
  );
}

// A workspace-doc path in inline code → clickable to open the doc. Matches Knowledge docs by any
// spelling the agent uses (relative `kg/entities/x.md`, `notes/...md`, `wiki/...md`, or verbatim
// absolute mount path `<root>/<subject>/kg/...`) plus any doc inside an attached-workspace mount
// (`<root>/.attached/<subject>/<slug>/...md`) — resolveDocRef translates all of them.
const ENTITY_PATH = /^(?:(?:[\w./-]*\/)?(?:kg|wiki|notes|sources|concepts|docs|mail)\/(?!.*\.\.)[^\n`]+\.md|\/[\w./-]*\.attached\/(?!.*\.\.)[^\n`]+\.md)$/;
// A [[wikilink]] wrapped in inline backticks (e.g. `[[brief row 48]]`) → render the same clickable Wikilink pill.
const WIKILINK_CODE = /^\[\[([^\[\]\n]+)\]\]$/;
// Clickable `kg/entities/...` inline code — shared inline citation chip from docLinks.
function EntityCode({ code }: { code: string }) {
  return <EntityPathChip code={code} />;
}

const CODE_COLLAPSE_THRESHOLD = 28;
const CODE_COLLAPSED_PREVIEW = 18;

const TOKEN_CLASS: Record<HighlightKind, string | undefined> = {
  plain: undefined,
  comment: codeStyles.tokComment,
  string: codeStyles.tokString,
  keyword: codeStyles.tokKeyword,
  number: codeStyles.tokNumber,
  literal: codeStyles.tokLiteral,
  property: codeStyles.tokProperty,
  type: codeStyles.tokType,
  diffAdd: codeStyles.tokDiffAdd,
  diffDel: codeStyles.tokDiffDel,
  diffHunk: codeStyles.tokDiffHunk,
};

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const codeId = useId();
  const label = lang.trim().split(/\s+/)[0] || "code";
  const normalizedLang = normalizeCodeLang(lang);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const tokenizedLines = useMemo(() => highlightCodeLines(code, lang), [code, lang]);
  const totalLines = tokenizedLines.length;
  const collapsible = totalLines > CODE_COLLAPSE_THRESHOLD;
  const visibleLines = collapsible && !expanded
    ? tokenizedLines.slice(0, CODE_COLLAPSED_PREVIEW)
    : tokenizedLines;
  const showLineNumbers = totalLines >= 2;
  const showWrapToggle = totalLines > 1 || code.length > 60;
  const gutterDigits = Math.max(2, String(totalLines).length);

  const copy = () => {
    const cb = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (!cb?.writeText) return;
    void cb.writeText(code).then(() => {
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    }).catch(() => undefined);
  };

  return (
    <div
      className={codeStyles.block}
      data-testid="markdown-code-block"
      data-lang={normalizedLang || "plain"}
      style={{ "--code-digits": gutterDigits } as CSSProperties}
    >
      <div className={codeStyles.header}>
        <span className={codeStyles.meta}>
          <span className={codeStyles.lang}>{label}</span>
          {totalLines > 1 && (
            <span className={codeStyles.lineCount}>{totalLines} lines</span>
          )}
        </span>
        <span className={codeStyles.actions}>
          {showWrapToggle && (
            <button
              type="button"
              className={`${codeStyles.actionBtn} ${wrapped ? codeStyles.actionBtnActive : ""}`}
              aria-pressed={wrapped}
              aria-label={wrapped ? "Disable line wrap" : "Wrap long lines"}
              onClick={() => setWrapped((v) => !v)}
            >
              <span>Wrap</span>
            </button>
          )}
          <button
            type="button"
            className={`${codeStyles.actionBtn} ${copied ? codeStyles.actionBtnActive : ""}`}
            aria-label={copied ? "Copied code" : "Copy code"}
            onClick={copy}
          >
            {copied ? (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M3.5 8.5 6.5 11.5 12.5 4.5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="5" y="5" width="8" height="8" rx="1.5" stroke="currentColor" strokeWidth="1.4" />
                <path d="M3 10.5V4a1 1 0 0 1 1-1h6.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
              </svg>
            )}
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
        </span>
      </div>
      <pre id={codeId} className={`${codeStyles.pre} ${wrapped ? codeStyles.preWrapped : ""}`}>
        <code className={codeStyles.code}>
          {visibleLines.map((tokens, lineIdx) => {
            const firstKind = tokens[0]?.kind;
            const lineTone =
              normalizedLang === "diff"
                ? firstKind === "diffAdd"
                  ? codeStyles.lineDiffAdd
                  : firstKind === "diffDel"
                    ? codeStyles.lineDiffDel
                    : ""
                : "";
            return (
              <span key={lineIdx} className={`${codeStyles.line} ${lineTone}`}>
                {showLineNumbers && (
                  <span className={codeStyles.gutter} aria-hidden="true">
                    {lineIdx + 1}
                  </span>
                )}
                <span className={codeStyles.lineBody}>
                  {tokens.map((tok, ti) => {
                    const cls = TOKEN_CLASS[tok.kind];
                    return cls ? (
                      <span key={ti} className={cls}>
                        {tok.text}
                      </span>
                    ) : (
                      <Fragment key={ti}>{tok.text}</Fragment>
                    );
                  })}
                </span>
              </span>
            );
          })}
        </code>
      </pre>
      {collapsible && (
        <button
          type="button"
          className={codeStyles.expandBar}
          aria-expanded={expanded}
          aria-controls={codeId}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "Collapse code" : `Show all ${totalLines} lines (+${totalLines - CODE_COLLAPSED_PREVIEW} more)`}
        </button>
      )}
    </div>
  );
}

// ── inline span parsing: code, bold, italic, links, wikilinks ──────────────────────
// Extract inline `code` spans into collision-free placeholders FIRST so emphasis/links wrapping
// inline code (e.g. `**Con người (`Person`):**`) pair cleanly while markers INSIDE code stay literal.
function renderCodeSpan(code: string, key: string): ReactNode {
  const wikiMatch = WIKILINK_CODE.exec(code.trim());
  if (wikiMatch && wikiMatch[1].trim()) {
    return <Wikilink key={key} title={wikiMatch[1].trim()} />;
  }
  if (ENTITY_PATH.test(code)) {
    return <EntityCode key={key} code={code} />;
  }
  return (
    <code
      key={key}
      style={{
        fontFamily: "var(--mono)",
        fontSize: "0.88em",
        background: "var(--panel2)",
        border: "1px solid var(--line)",
        borderRadius: 4,
        padding: "0.5px 5px",
        color: "var(--t1)",
        overflowWrap: "anywhere",
        wordBreak: "break-word",
      }}
    >
      {code}
    </code>
  );
}

interface InlineCtx {
  codeSpans: ReactNode[];
  placeholderRe: RegExp | null;
  streamWords?: boolean;
}

function pushStreamableText(slice: string, key: string, ctx: InlineCtx, out: ReactNode[]): void {
  if (!slice) return;
  if (!ctx.streamWords) {
    out.push(<Fragment key={key}>{slice}</Fragment>);
    return;
  }
  out.push(<StreamingRevealText key={key} text={slice} />);
}

function hydrateChunk(chunk: string, key: string, ctx: InlineCtx, out: ReactNode[]): void {
  if (!chunk) return;
  if (!ctx.placeholderRe) {
    pushStreamableText(chunk, key, ctx, out);
    return;
  }
  const re = new RegExp(ctx.placeholderRe.source, "g");
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(chunk)) !== null) {
    if (m.index > last) pushStreamableText(chunk.slice(last, m.index), `${key}-s${idx}`, ctx, out);
    const spanIdx = Number(m[1]);
    out.push(<Fragment key={`${key}-p${idx}`}>{ctx.codeSpans[spanIdx]}</Fragment>);
    last = re.lastIndex;
    idx++;
  }
  if (last < chunk.length) pushStreamableText(chunk.slice(last), `${key}-s${idx}`, ctx, out);
}

function inline(text: string, sources?: InlineCitationSource[], streamWords = false): ReactNode[] {
  const codeSpans: ReactNode[] = [];
  let marker = "\uE000";
  while (text.includes(marker)) marker += "\uE000";
  const open = `${marker}C`;
  const close = `\uE001`;
  const protectedText = text.replace(/(?<!\\)`((?:\\.|[^`])+?)(?<!\\)`/g, (_match, raw: string) => {
    const idx = codeSpans.length;
    codeSpans.push(renderCodeSpan(raw, `c${idx}`));
    return `${open}${idx}${close}`;
  });
  const ctx: InlineCtx = {
    codeSpans,
    placeholderRe: codeSpans.length > 0 ? new RegExp(`${open}(\\d+)${close}`, "g") : null,
    streamWords,
  };
  const out: ReactNode[] = [];
  emphasis(protectedText, "r", ctx, out, sources);
  return out;
}

// bold / italic / links / wikilinks / inline citations within a code-protected segment
function emphasis(
  text: string,
  key: string,
  ctx: InlineCtx,
  out: ReactNode[],
  sources?: InlineCitationSource[],
): void {
  const re =
    /(\[\[[^\]]+\]\])|(\[(?:\\.|[^\]\\])*\]\((?:(?:\([^()\s]*\)|\\.|[^)\\])+)\))|(\*\*(?:[^*]|\*(?!\*))+\*\*|__(?:[^_]|_(?!_))+__)|(\*[^*]+\*|(?<!\w)_[^_]+_(?!\w))|((?<![\w$])\[([1-9]\d?)\](?!\(|\[(?![1-9]\d?\])))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) hydrateChunk(text.slice(last, m.index), `${key}-t${i}`, ctx, out);
    const tok = m[0];
    if (m[1]) {
      // [[wikilink]] — the same typed entity chip MdxDoc renders (shared resolver; a
      // title with no entity doc renders muted + tooltip instead of a dead click)
      out.push(<Wikilink key={`${key}-w${i}`} title={tok.slice(2, -2)} />);
    } else if (m[2]) {
      // [text](url) — workspace-internal (schemeless) hrefs navigate in place, resolving
      // relative paths against the linking doc; external links open a browser tab
      const lm = tok.match(/^\[((?:\\.|[^\]\\])*)\]\(((?:(?:\([^()\s]*\)|\\.|[^)\\])+))\)$/);
      if (!lm) {
        hydrateChunk(tok, `${key}-l${i}`, ctx, out);
      } else {
        const rawHref = lm[2].replace(/\\([()\\])/g, "$1");
        const rawTitle = lm[1].replace(/\\([\\`*{}\[\]()<>_!])/g, "$1") || rawHref;
        const numericCite = /^[1-9]\d?$/.test(rawTitle.trim()) && /^https?:/i.test(rawHref);
        if (numericCite) {
          const idxNum = Number(rawTitle.trim());
          // Match metadata ONLY by exact URL (never fall back to sources[idx-1] when URLs differ,
          // preventing host/title spoofing on arbitrary numeric links like [1](https://evil.example)).
          const matched = sources?.find((s) => s.url === rawHref);
          out.push(
            <InlineCitationBadge
              key={`${key}-cl${i}`}
              index={idxNum}
              source={{
                url: rawHref,
                ...(matched?.title ? { title: matched.title } : {}),
                ...(matched?.snippet ? { snippet: matched.snippet } : {}),
              }}
            />,
          );
        } else {
          const hasCodeInTitle = Boolean(ctx.placeholderRe && new RegExp(ctx.placeholderRe.source).test(rawTitle));
          let titleNode: ReactNode = rawTitle;
          if (hasCodeInTitle) {
            const parts: ReactNode[] = [];
            hydrateChunk(rawTitle, `${key}-lt${i}`, ctx, parts);
            titleNode = parts;
          }
          out.push(isInternalHref(rawHref)
            ? <InternalLink key={`${key}-l${i}`} href={rawHref}>{titleNode}</InternalLink>
            : <a key={`${key}-l${i}`} href={/^https?:/i.test(rawHref) || rawHref.startsWith("#") ? rawHref : undefined} target="_blank" rel="noreferrer noopener" style={{ color: "var(--blue)", textDecoration: "underline" }}>
                {titleNode}
              </a>,
          );
        }
      }
    } else if (m[3]) {
      // **bold** / __bold__ — recurse so **[[wikilink]]** and **text (`code`):** render cleanly
      const inner: ReactNode[] = [];
      emphasis(tok.slice(2, -2), `${key}-b${i}`, ctx, inner, sources);
      out.push(<strong key={`${key}-b${i}`} style={{ fontWeight: 600, color: "var(--t1)" }}>{inner}</strong>);
    } else if (m[4]) {
      // *italic* / _italic_ — recurse for the same reason
      const innerI: ReactNode[] = [];
      emphasis(tok.slice(1, -1), `${key}-i${i}`, ctx, innerI, sources);
      out.push(<em key={`${key}-i${i}`} style={{ fontStyle: "italic" }}>{innerI}</em>);
    } else if (m[5] && m[6]) {
      const idxNum = Number(m[6]);
      const matched = sources && idxNum >= 1 && idxNum <= sources.length ? sources[idxNum - 1] : undefined;
      if (matched) {
        out.push(<InlineCitationBadge key={`${key}-c${i}`} index={idxNum} source={matched} />);
      } else {
        hydrateChunk(tok, `${key}-cr${i}`, ctx, out);
      }
    }
    last = re.lastIndex;
    i++;
  }
  if (last < text.length) hydrateChunk(text.slice(last), `${key}-t${i}`, ctx, out);
}

// ── <Card>/<CardGroup> fallback parity ─────────────────────────────────────────────
// This renderer is where docs land when their MDX compile FAILS, and agent-written docs
// use the Mintlify card vocabulary heavily — without this, every failed doc prints
// `<CardGroup cols={2}>` as literal text. Parse just those two tags (string/number
// attributes only, matching MdxDoc's no-expressions rule) and render the SAME Card /
// CardGroup components from ./docLinks.
export interface ParsedCard { title?: string; icon?: string; href?: string; body: string }
export interface ParsedCardBlock { cols: number; grouped: boolean; cards: ParsedCard[] }
const CARD_BLOCK_START = /^\s*<Card(Group)?\b/;
function parseCardAttrs(attrs: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of attrs.matchAll(/(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{\s*(\d+)\s*\})/g))
    out[m[1]] = m[2] ?? m[3] ?? m[4];
  return out;
}
/** Parse one card block's source (a <CardGroup>…</CardGroup> or bare <Card>s). Exported for tests. */
export function parseCardBlock(src: string): ParsedCardBlock {
  const group = src.match(/<CardGroup\b([^>]*)>/);
  const cols = group ? Number(parseCardAttrs(group[1]).cols) || 2 : 2;
  const cards: ParsedCard[] = [];
  for (const m of src.matchAll(/<Card\b([^>]*?)(\/>|>([\s\S]*?)<\/Card>)/g)) {
    const a = parseCardAttrs(m[1]);
    cards.push({ title: a.title, icon: a.icon, href: a.href, body: (m[3] ?? "").trim() });
  }
  return { cols, grouped: Boolean(group), cards };
}

const HEADING_SIZE: Record<number, number> = { 1: 18, 2: 16, 3: 14.5, 4: 13.5 };
type TableAlign = "left" | "center" | "right";

function splitTableRow(line: string): string[] | null {
  let body = line.trim();
  if (!body.includes("|")) return null;
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|")) body = body.slice(0, -1);

  const cells: string[] = [];
  let cell = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\" && body[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cell.trim());
      cell = "";
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());

  return cells.length >= 2 ? cells : null;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  const cells = splitTableRow(line);
  if (!cells) return null;

  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    const marker = cell.replace(/\s+/g, "");
    if (!/^:?-{3,}:?$/.test(marker)) return null;
    const left = marker.startsWith(":");
    const right = marker.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : "left");
  }
  return aligns;
}

function tableStart(lines: string[], index: number): { header: string[]; align: TableAlign[] } | null {
  if (index + 1 >= lines.length) return null;
  const header = splitTableRow(lines[index]);
  const align = parseTableSeparator(lines[index + 1]);
  if (!header || !align) return null;

  const columns = Math.max(header.length, align.length);
  return {
    header: Array.from({ length: columns }, (_, col) => header[col] ?? ""),
    align: Array.from({ length: columns }, (_, col) => align[col] ?? "left"),
  };
}

interface ListNodeItem {
  text: string;
  children: ListNodeGroup[];
}
interface ListNodeGroup {
  ordered: boolean;
  indent: number;
  items: ListNodeItem[];
}

const LIST_LINE_RE = /^([ \t]*)(?:([-*])|(\d+)[.)])\s+(.*)$/;

function parseListBlock(lines: string[], startIndex: number): { group: ListNodeGroup; nextIndex: number } | null {
  const first = LIST_LINE_RE.exec(lines[startIndex]);
  if (!first) return null;
  const root: ListNodeGroup = {
    ordered: Boolean(first[3]),
    indent: first[1].replace(/\t/g, "  ").length,
    items: [],
  };
  const stack: ListNodeGroup[] = [root];
  let idx = startIndex;

  while (idx < lines.length) {
    const match = LIST_LINE_RE.exec(lines[idx]);
    if (!match) break;
    const indent = match[1].replace(/\t/g, "  ").length;
    const ordered = Boolean(match[3]);
    const text = match[4];

    while (stack.length > 1 && indent < stack[stack.length - 1].indent) {
      stack.pop();
    }
    const top = stack[stack.length - 1];
    if (indent > top.indent && top.items.length > 0) {
      const nested: ListNodeGroup = { ordered, indent, items: [{ text, children: [] }] };
      top.items[top.items.length - 1].children.push(nested);
      stack.push(nested);
    } else if (stack.length === 1 && ordered !== top.ordered) {
      break;
    } else {
      top.items.push({ text, children: [] });
    }
    idx++;
  }
  return { group: root, nextIndex: idx };
}

function renderListGroup(
  group: ListNodeGroup,
  key: string | number,
  depth = 0,
  sources?: InlineCitationSource[],
  trailingStream = false,
): ReactNode {
  const Tag = group.ordered ? "ol" : "ul";
  const bulletStyle = depth === 0 ? "disc" : depth === 1 ? "circle" : "square";
  return (
    <Tag
      key={key}
      style={{
        margin: depth === 0 ? "6px 0 11px" : "4px 0 2px",
        paddingLeft: 21,
        listStyleType: group.ordered ? "decimal" : bulletStyle,
        listStylePosition: "outside",
      }}
    >
      {group.items.map((item, j) => {
        const isLastItem = trailingStream && j === group.items.length - 1;
        const streamSelf = isLastItem && item.children.length === 0;
        return (
          <li key={j} style={{ lineHeight: 1.66, margin: "4px 0", minWidth: 0 }}>
            {inline(item.text, sources, streamSelf)}
            {streamSelf && <StreamingCaret />}
            {item.children.map((child, ci) =>
              renderListGroup(
                child,
                `${key}-${j}-${ci}`,
                depth + 1,
                sources,
                isLastItem && ci === item.children.length - 1,
              ),
            )}
          </li>
        );
      })}
    </Tag>
  );
}

const INLINE_CODE_SPAN_RE = /(`+)(?:(?!\1).)*?\1/g;
const HALLUCINATED_HTML_UI_RE =
  /<button\b[^>]*>[\s\S]*?<\/button>|<a\b[^>]*\bon[a-z]+\s*=[^>]*>[\s\S]*?<\/a>|<script\b[^>]*>[\s\S]*?<\/script>|<button\b[^>\n]*(?:\bon[a-z]+\s*=|TINA\.open_ui)[^\n]*/gi;
const STANDALONE_BR_LINE_RE = /^[ \t]*(?:<br\s*\/?>[ \t]*)+$/gim;

function stripInlineHallucinatedHtml(segment: string): string {
  if (!segment.includes("<")) return segment;
  let out = "";
  let pos = 0;
  INLINE_CODE_SPAN_RE.lastIndex = 0;
  for (let m = INLINE_CODE_SPAN_RE.exec(segment); m !== null; m = INLINE_CODE_SPAN_RE.exec(segment)) {
    out += segment.slice(pos, m.index).replace(HALLUCINATED_HTML_UI_RE, "");
    out += m[0];
    pos = m.index + m[0].length;
  }
  out += segment.slice(pos).replace(HALLUCINATED_HTML_UI_RE, "");
  return out.replace(STANDALONE_BR_LINE_RE, "");
}

interface FenceOpen {
  char: "`" | "~";
  length: number;
  info: string;
}

/** CommonMark-compliant opening code fence matcher (3+ backticks or 3+ tildes; rejects inline backticks in info string). */
function matchOpeningFence(line: string): FenceOpen | null {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(line);
  if (!m) return null;
  const marker = m[1];
  const info = m[2] ?? "";
  const char = marker[0] as "`" | "~";
  if (char === "`" && info.includes("`")) return null;
  return { char, length: marker.length, info };
}

/** CommonMark-compliant closing code fence matcher (same char, >= opening length, optional trailing whitespace only). */
function isClosingFence(line: string, open: FenceOpen): boolean {
  const m = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!m) return false;
  return m[1][0] === open.char && m[1].length >= open.length;
}

/** Strip raw HTML tags and hallucinated pseudo-code UI calls emitted by weaker LLMs
 *  outside fenced code blocks and inline backtick code spans. */
export function stripHallucinatedHtmlUi(raw: string): string {
  if (!raw || !raw.includes("<")) return raw;
  const rawLines = raw.replace(/\r\n/g, "\n").split("\n");
  let activeFence: FenceOpen | null = null;
  let proseBuf: string[] = [];
  const out: string[] = [];
  const flushProse = () => {
    if (proseBuf.length > 0) {
      out.push(stripInlineHallucinatedHtml(proseBuf.join("\n")));
      proseBuf = [];
    }
  };
  for (const ln of rawLines) {
    if (!activeFence) {
      const opened = matchOpeningFence(ln);
      if (opened) {
        flushProse();
        activeFence = opened;
        out.push(ln);
        continue;
      }
      proseBuf.push(ln);
    } else {
      out.push(ln);
      if (isClosingFence(ln, activeFence)) {
        activeFence = null;
      }
    }
  }
  flushProse();
  const cleaned = out.join("\n");
  if (cleaned === raw.replace(/\r\n/g, "\n")) return raw;
  return cleaned
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface MarkdownCodeBlockInfo {
  lang: string;
  code: string;
  closed: boolean;
  index: number;
}

// ── block parser: split lines into headings, lists, code fences, quotes, rules, paras ──
export const Markdown = memo(function Markdown({
  children,
  style,
  sources,
  hideWebSourcesBlock = false,
  streaming = false,
  renderCodeBlock,
}: {
  children: string;
  style?: React.CSSProperties;
  sources?: InlineCitationSource[];
  hideWebSourcesBlock?: boolean;
  streaming?: boolean;
  renderCodeBlock?: (block: MarkdownCodeBlockInfo) => ReactNode | null;
}): ReactNode {
  const src = stripHallucinatedHtmlUi(children ?? "");
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  let effectiveSources: InlineCitationSource[] | undefined = sources && sources.length > 0 ? sources : undefined;
  if (!effectiveSources) {
    const extracted: InlineCitationSource[] = [];
    let activeFence: FenceOpen | null = null;
    for (let scan = 0; scan < lines.length; scan += 1) {
      if (!activeFence) {
        const opened = matchOpeningFence(lines[scan]);
        if (opened) {
          activeFence = opened;
          continue;
        }
      } else {
        if (isClosingFence(lines[scan], activeFence)) {
          activeFence = null;
        }
        continue;
      }
      const wb = matchWebSourcesBlock(lines, scan);
      if (wb) {
        for (const item of wb.items) {
          extracted.push({ url: item.href, title: item.title, host: item.host });
        }
        scan = wb.nextIndex - 1;
      }
    }
    if (extracted.length > 0) effectiveSources = extracted;
  }
  const structuredUrlSet = sources && sources.length > 0 ? new Set(sources.map((s) => s.url)) : null;
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  let codeBlockIdx = 0;
  let caretPlaced = false;
  const isTrailingAt = (nextIdx: number) => streaming && lines.slice(nextIdx).every((ln) => /^\s*$/.test(ln));

  while (i < lines.length) {
    const line = lines[i];

    // fenced code block (``` or ~~~, CommonMark-compliant)
    const fence = matchOpeningFence(line);
    if (fence) {
      const lang = fence.info;
      const buf: string[] = [];
      i++;
      while (i < lines.length && !isClosingFence(lines[i], fence)) { buf.push(lines[i]); i++; }
      const closed = i < lines.length;
      if (closed) i++; // closing fence
      const code = buf.join("\n");
      const blockIdx = codeBlockIdx++;
      const custom = renderCodeBlock ? renderCodeBlock({ lang, code, closed, index: blockIdx }) : null;
      blocks.push(
        custom !== null && custom !== undefined ? (
          <Fragment key={key++}>{custom}</Fragment>
        ) : (
          <CodeBlock key={key++} lang={lang} code={code} />
        ),
      );
      continue;
    }

    // blank line
    if (/^\s*$/.test(line)) { i++; continue; }

    // horizontal rule
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      blocks.push(<hr key={key++} style={{ border: "none", borderTop: "1px solid var(--line)", margin: "16px 0" }} />);
      i++; continue;
    }

    // web sources bibliography block (Editorial Source Ledger)
    const webSources = matchWebSourcesBlock(lines, i);
    if (webSources) {
      const isTrailing = lines.slice(webSources.nextIndex).every((ln) => /^\s*$/.test(ln));
      const isBackendBib = /^nguồn\s+web\s+đã\s+(?:mở|tra\s+cứu)/iu.test(webSources.heading);
      const isCoveredByStructured =
        structuredUrlSet !== null && webSources.items.every((item) => structuredUrlSet.has(item.href));
      const shouldSuppress = hideWebSourcesBlock && isTrailing && (isBackendBib || isCoveredByStructured);
      if (!shouldSuppress) {
        blocks.push(
          <WebSourcesLedger
            key={key++}
            heading={webSources.heading}
            items={webSources.items}
          />,
        );
      }
      i = webSources.nextIndex;
      continue;
    }

    // heading
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      const lvl = h[1].length;
      const trail = isTrailingAt(i + 1);
      if (trail) caretPlaced = true;
      blocks.push(
        <div
          key={key++}
          data-md-heading={lvl}
          style={{
            fontSize: HEADING_SIZE[lvl],
            fontWeight: 600,
            color: "var(--t1)",
            lineHeight: 1.35,
            letterSpacing: lvl <= 2 ? "-0.015em" : undefined,
            margin: lvl <= 2 ? "16px 0 8px" : "12px 0 6px",
            scrollMarginTop: 20,
          }}
        >
          {inline(h[2], effectiveSources, trail)}
          {trail && <StreamingCaret />}
        </div>,
      );
      i++; continue;
    }

    // blockquote (consume consecutive > lines)
    if (/^\s*>/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, "")); i++; }
      const trail = isTrailingAt(i);
      if (trail) caretPlaced = true;
      blocks.push(
        <blockquote key={key++} style={{ borderLeft: "2.5px solid var(--accent)", background: "var(--panel)", borderRadius: "0 8px 8px 0", padding: "8px 13px", margin: "8px 0 12px", color: "var(--t2)", lineHeight: 1.62 }}>
          {inline(buf.join("\n"), effectiveSources, trail)}
          {trail && <StreamingCaret />}
        </blockquote>,
      );
      continue;
    }

    // bullet or numbered list (supports nested sub-lists with native markers)
    const parsedList = parseListBlock(lines, i);
    if (parsedList) {
      const trail = isTrailingAt(parsedList.nextIndex);
      if (trail) caretPlaced = true;
      blocks.push(renderListGroup(parsedList.group, key++, 0, effectiveSources, trail));
      i = parsedList.nextIndex;
      continue;
    }

    // <Card> / <CardGroup> block — same card UI MdxDoc renders (fallback parity)
    if (CARD_BLOCK_START.test(line)) {
      const isGroup = /^\s*<CardGroup\b/.test(line);
      const closeRe = isGroup ? /<\/CardGroup>/ : /(\/>\s*$|<\/Card>)/;
      const buf: string[] = [lines[i]];
      i++;
      while (i < lines.length && !closeRe.test(buf[buf.length - 1])) { buf.push(lines[i]); i++; }
      const parsed = parseCardBlock(buf.join("\n"));
      if (parsed.cards.length === 0) {
        // not actually card markup (e.g. a lone unclosed tag) — show it as literal text
        blocks.push(<p key={key++} style={{ margin: "0 0 10px", lineHeight: 1.68 }}>{inline(buf.join(" "), effectiveSources)}</p>);
        continue;
      }
      const rendered = parsed.cards.map((c, j) => (
        <Card key={j} title={c.title} icon={c.icon} href={c.href}>{c.body ? inline(c.body.replace(/\s*\n\s*/g, " "), effectiveSources) : undefined}</Card>
      ));
      blocks.push(parsed.grouped
        ? <CardGroup key={key++} cols={parsed.cols}>{rendered}</CardGroup>
        : <div key={key++} style={{ display: "flex", flexDirection: "column", gap: 10, margin: "8px 0 12px" }}>{rendered}</div>);
      continue;
    }

    // GFM pipe table
    const table = tableStart(lines, i);
    if (table) {
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const row = splitTableRow(lines[i]);
        if (!row) break;
        rows.push(Array.from({ length: table.header.length }, (_, col) => row[col] ?? ""));
        i++;
      }
      blocks.push(
        <div key={key++} style={{ overflowX: "auto", margin: "10px 0 14px", borderRadius: 10, border: "1px solid var(--line)" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", color: "var(--t1)", fontSize: "0.94em", lineHeight: 1.5 }}>
            <thead>
              <tr>
                {table.header.map((cell, col) => (
                  <th key={col} style={{ background: "var(--panel2)", borderBottom: "1px solid var(--line)", borderRight: col < table.header.length - 1 ? "1px solid var(--line)" : undefined, padding: "8px 11px", textAlign: table.align[col], color: "var(--t1)", fontWeight: 600 }}>
                    {inline(cell, effectiveSources)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {row.map((cell, col) => (
                    <td key={col} style={{ borderBottom: rowIndex < rows.length - 1 ? "1px solid var(--line)" : undefined, borderRight: col < table.header.length - 1 ? "1px solid var(--line)" : undefined, padding: "8px 11px", textAlign: table.align[col], color: "var(--t2)", verticalAlign: "top" }}>
                      {inline(cell, effectiveSources)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // paragraph — gather consecutive plain lines until a blank or a block starter
    const para: string[] = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !matchOpeningFence(lines[i]) && !/^(#{1,4})\s+/.test(lines[i]) && !/^\s*>/.test(lines[i]) && !/^\s*[-*]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i]) && !/^\s*([-*_])(\s*\1){2,}\s*$/.test(lines[i]) && !CARD_BLOCK_START.test(lines[i]) && !tableStart(lines, i) && !matchWebSourcesBlock(lines, i)) {
      para.push(lines[i]); i++;
    }
    const trail = isTrailingAt(i);
    if (trail) caretPlaced = true;
    blocks.push(
      <p key={key++} style={{ margin: "0 0 10px", lineHeight: 1.68 }}>
        {para.map((pl, j) => {
          const isTrailLine = trail && j === para.length - 1;
          return (
            <Fragment key={j}>
              {j > 0 && <br />}
              {inline(pl, effectiveSources, isTrailLine)}
              {isTrailLine && <StreamingCaret />}
            </Fragment>
          );
        })}
      </p>,
    );
  }

  if (streaming && !caretPlaced && blocks.length > 0) {
    blocks.push(
      <div key={key++} className={streamStyles.caretRow}>
        <StreamingCaret />
      </div>,
    );
  }

  return (
    <div style={{ color: "var(--t1)", ...style }} data-streaming={streaming ? "true" : undefined}>
      {blocks}
    </div>
  );
});
