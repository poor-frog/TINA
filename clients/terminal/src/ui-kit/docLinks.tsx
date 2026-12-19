/** docLinks — ONE resolution path for every link format a workspace doc can carry.
 *
 *  The workspace renders three link spellings — [[Wikilink]] titles, workspace paths
 *  (`kg/entities/person/x.md`), and relative markdown links (`../entities/project/dna.md`)
 *  — through two renderers (MdxDoc and the plain-Markdown fallback). Before this module
 *  each site resolved links its own way, always against the user's OWN workspace tree, so
 *  links inside a SHARED workspace's docs silently did nothing. Everything now funnels
 *  through resolveDocRef(), which is:
 *    - slug-aware: searches the doc's OWN workspace first, then every ACTIVE mount in
 *      order, then the legacy no-slug (seed-slot) read strictly last (ADR-0028);
 *    - base-aware: relative paths normalize against the linking doc's directory;
 *    - loud: an unresolvable [[wikilink]] renders as a muted chip with a "not found"
 *      tooltip instead of a click that does nothing.
 */
"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { OPEN_ENTITY_EVENT } from "../canvas/actions";
import { Icon } from "./index";
import styles from "./docLinks.module.css";

// ── contexts ─────────────────────────────────────────────────────────────────────
/** `slug` (when the key is PRESENT) pins the target workspace — including `undefined`
 *  meaning the home workspace; when the key is absent the doc's own workspace applies. */
export type DocNavigate = (detail: { path?: string; wikilink?: string; slug?: string }) => void;
/** Obsidian-style in-place navigation: the hosting doc pane provides a navigate fn so
 *  links replace the pane's content (with its own back/forward history). Outside a doc
 *  pane (chat, demo page) links fall back to opening a workbench tab. */
export const DocNavContext = createContext<DocNavigate | null>(null);
/** WHERE the rendering doc lives: its own workspace-relative path (base for relative
 *  links) and its workspace slug (undefined = the user's own workspace). Provided by
 *  the doc pane; empty in chat. */
export const DocMetaContext = createContext<{ path?: string; slug?: string }>({});

export function useOpenEntity(): DocNavigate {
  const nav = useContext(DocNavContext);
  const meta = useContext(DocMetaContext);
  return nav ?? ((detail) => {
    if (typeof window !== "undefined") {
      const slug = "slug" in detail ? detail.slug : meta.slug;
      window.dispatchEvent(new CustomEvent(OPEN_ENTITY_EVENT, { detail: { ...detail, slug, docPath: meta.path } }));
    }
  });
}

// ── path + slug helpers ──────────────────────────────────────────────────────────
/** Normalize Vietnamese & Latin diacritics (including đ/Đ) into an ASCII entity filename slug. */
export const entitySlug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

/** Normalize a schemeless href into a workspace-relative path. `./x` and `../x` resolve
 *  against the linking doc's directory; anything else is taken from the workspace root. */
export function normalizeDocPath(href: string, docPath?: string): string {
  let clean = href.replace(/[?#].*$/, "");
  try { clean = decodeURIComponent(clean); } catch { /* A literal percent sign may be part of a filename. */ }
  const relative = /^\.\.?(\/|$)/.test(clean);
  const parts = [...(relative && docPath ? docPath.split("/").slice(0, -1) : []), ...clean.split("/")];
  const out: string[] = [];
  for (const p of parts) {
    if (!p || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

// ── per-workspace caches (short TTL — agents create entities while docs are open) ──
const CACHE_TTL_MS = 60_000;
const HOME = "";  // map key for "no slug" (the user's own workspace)
const treeCache = new Map<string, { at: number; p: Promise<string[]> }>();
function workspaceTree(slug?: string): Promise<string[]> {
  const key = slug ?? HOME;
  const hit = treeCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.p;
  const p = import("../surfaces/workspaceApi")
    .then((api) => api.listWorkspaceTree(slug ? { slug } : undefined))
    .catch(() => [] as string[]);
  treeCache.set(key, { at: Date.now(), p });
  return p;
}
let activeSlugsCache: { at: number; p: Promise<string[]> } | null = null;
function activeSlugs(): Promise<string[]> {
  if (activeSlugsCache && Date.now() - activeSlugsCache.at < CACHE_TTL_MS) return activeSlugsCache.p;
  const p = import("../surfaces/workspaceApi")
    .then((api) => api.readActiveSet())
    .then((s) => s.active.map((m) => m.slug))
    .catch(() => [] as string[]);
  activeSlugsCache = { at: Date.now(), p };
  return p;
}
const ENTITY_FILE_RE = /(?:^|\/)kg\/entities\/([^/]+)\/([^/]+)\.md$/;
const MAX_TITLE_INDEX_FILES = 150;
const TITLE_INDEX_CONCURRENCY = 8;

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\").trim();
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim();
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

/** Extract frontmatter `title:` and optional `aliases:` strings from an entity markdown document. */
export function extractFrontmatterTitles(markdown: string): string[] {
  const fmMatch = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!fmMatch) return [];
  const fm = fmMatch[1];
  const out: string[] = [];
  const lines = fm.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const titleMatch = /^title\s*:\s*(.+)$/.exec(line);
    if (titleMatch) {
      const val = unquoteYamlScalar(titleMatch[1]);
      if (val) out.push(val);
      continue;
    }
    const aliasHeader = /^aliases\s*:\s*(.*)$/.exec(line);
    if (aliasHeader) {
      const rest = aliasHeader[1].trim();
      if (rest.startsWith("[") && rest.endsWith("]")) {
        for (const part of rest.slice(1, -1).split(",")) {
          const val = unquoteYamlScalar(part);
          if (val) out.push(val);
        }
      } else if (!rest) {
        while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) {
          i++;
          const val = unquoteYamlScalar(lines[i].replace(/^\s+-\s+/, ""));
          if (val) out.push(val);
        }
      }
    }
  }
  return out;
}

type TitleIndexEntry = { path: string; type: string };
const titleIndexCache = new Map<string, { at: number; p: Promise<Map<string, TitleIndexEntry>> }>();
function workspaceTitleIndex(slug?: string): Promise<Map<string, TitleIndexEntry>> {
  const key = slug ?? HOME;
  const hit = titleIndexCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.p;
  const p = (async () => {
    const index = new Map<string, TitleIndexEntry>();
    const tree = await workspaceTree(slug);
    const entities: Array<{ path: string; type: string; priority: number }> = [];
    for (const filePath of tree) {
      const m = ENTITY_FILE_RE.exec(filePath);
      if (!m || m[2] === "index" || m[2] === "log") continue;
      // Prioritize entity kinds whose filenames commonly differ from their human title (e.g. brief-row-48.md).
      const priority = m[1] === "meeting" || m[1] === "task" ? 0 : 1;
      entities.push({ path: filePath, type: m[1], priority });
    }
    if (entities.length === 0) return index;
    entities.sort((a, b) => a.priority - b.priority);
    const bounded = entities.slice(0, MAX_TITLE_INDEX_FILES);
    const api = await import("../surfaces/workspaceApi").catch(() => null);
    if (!api || typeof api.readWorkspaceFile !== "function") return index;
    const opts = slug ? { slug } : undefined;
    for (let i = 0; i < bounded.length; i += TITLE_INDEX_CONCURRENCY) {
      const batch = bounded.slice(i, i + TITLE_INDEX_CONCURRENCY);
      const contents = await Promise.all(
        batch.map((item) => api.readWorkspaceFile(item.path, opts).catch(() => null)),
      );
      for (let j = 0; j < batch.length; j++) {
        const content = contents[j];
        if (!content) continue;
        for (const rawTitle of extractFrontmatterTitles(content)) {
          const titleSlug = entitySlug(rawTitle);
          if (titleSlug && !index.has(titleSlug)) {
            index.set(titleSlug, { path: batch[j].path, type: batch[j].type });
          }
        }
      }
    }
    return index;
  })();
  titleIndexCache.set(key, { at: Date.now(), p });
  return p;
}

/** Drop the caches (e.g. right after activating/attaching a workspace) so resolution sees it. */
export function invalidateDocLinkCaches(): void {
  treeCache.clear();
  titleIndexCache.clear();
  activeSlugsCache = null;
}

// ── the resolver ──────────────────────────────────────────────────────────────────
export interface DocRef { path?: string; wikilink?: string }
export interface DocMeta { path?: string; slug?: string }
export interface ResolvedDoc { path: string; slug?: string; type?: string }

/** Map a WORKER-VISIBLE absolute path to a workspace ref. The agent is instructed to quote
 *  its mount paths VERBATIM in chat (engine.py mounts_preamble: "Always use ABSOLUTE
 *  paths"), so chat links arrive as `<root>/<subject>/kg/...` (home) or
 *  `<root>/.attached/<subject>/<slug>/kg/...` (an attached workspace). */
function fromWorkerPath(p: string): { path: string; slug?: string } | undefined {
  if (!p.startsWith("/")) return undefined;
  const att = p.match(/\/\.attached\/[^/]+\/([^/]+)\/(.+)$/);
  if (att) return { slug: att[1], path: att[2] };
  const kg = p.match(/\/(kg\/.+)$/);  // home mount — only the kg/ tail is workspace-addressable
  if (kg) return { path: kg[1] };
  return undefined;
}

/** Resolve any doc link to a concrete { path, slug } target, or undefined when a
 *  [[wikilink]] matches no entity doc in any mounted workspace. */
export async function resolveDocRef(ref: DocRef, meta: DocMeta = {}): Promise<ResolvedDoc | undefined> {
  // Search order (ADR-0028: reads are slug-addressed; the ACTIVE SET is the source of truth):
  // the doc's own workspace, then every active mount in order, then the legacy no-slug read
  // (= the seed-slot storage dir) strictly last — it can hold a DEACTIVATED workspace's tree.
  const searchOrder = async (): Promise<(string | undefined)[]> =>
    [...new Set<string | undefined>([
      ...(meta.slug !== undefined ? [meta.slug] : []),
      ...(await activeSlugs()),
      undefined,
    ])];
  if (ref.path) {
    // A worker-visible ABSOLUTE path (quoted verbatim by the agent in chat) carries its own
    // workspace: translate to {slug, relative} and verify against THAT workspace's tree.
    const worker = fromWorkerPath(ref.path);
    if (worker) {
      const tree = await workspaceTree(worker.slug);
      if (tree.includes(worker.path)) return { path: worker.path, slug: worker.slug };
      // attached-store slug didn't resolve — try the rest of the search order before giving up
      for (const ws of await searchOrder()) {
        if (ws !== worker.slug && (await workspaceTree(ws)).includes(worker.path)) return { path: worker.path, slug: ws };
      }
      return { path: worker.path, slug: worker.slug };
    }
    // Try root-relative first, then doc-relative (authors write both `kg/x.md` and `entities/x.md`
    // meaning a sibling) — pick whichever actually exists, searching workspaces in order.
    const root = normalizeDocPath(ref.path, meta.path);
    const sibling = meta.path ? normalizeDocPath(`./${ref.path.replace(/^\.\//, "")}`, meta.path) : null;
    const order = await searchOrder();
    for (const ws of order) {
      const tree = await workspaceTree(ws);
      if (tree.includes(root)) return { path: root, slug: ws };
      if (sibling && tree.includes(sibling)) return { path: sibling, slug: ws };
    }
    // Not in any tree — still open it in the most specific workspace (the doc tab shows
    // "(not found)", which is louder and more debuggable than a click that does nothing).
    return { path: root, slug: order[0] };
  }
  if (ref.wikilink) {
    const target = ref.wikilink.split('|')[0].trim();
    if (target.includes('/') || /\.md(?:[?#]|$)/.test(target)) return resolveDocRef({ path: target }, meta);
    const slug = entitySlug(target);
    if (!slug) return undefined;
    const order = await searchOrder();
    for (const ws of order) {
      const tree = await workspaceTree(ws);
      for (const p of tree) {
        const m = ENTITY_FILE_RE.exec(p);
        if (m && m[2] !== "index" && m[2] !== "log" && entitySlug(m[2]) === slug) {
          return { path: p, slug: ws, type: m[1] };
        }
      }
    }
    // Fallback: match frontmatter `title:` / `aliases:` when filename differs from title (e.g. brief-row-48.md).
    for (const ws of order) {
      const hit = (await workspaceTitleIndex(ws)).get(slug);
      if (hit) return { path: hit.path, slug: ws, type: hit.type };
    }
  }
  return undefined;
}

// ── entity chip styling (mirrors the TYPE map in surfaces/entities.tsx) ───────────
export const ENTITY_CHIP: Record<string, { icon: string; color: string; bg: string }> = {
  person: { icon: "user", color: "var(--blue)", bg: "var(--bluebg)" },
  company: { icon: "building", color: "var(--accent)", bg: "var(--accentbg)" },
  organization: { icon: "web", color: "var(--violet)", bg: "var(--violetbg)" },
  project: { icon: "zap", color: "var(--green)", bg: "var(--greenbg)" },
  meeting: { icon: "cal", color: "var(--violet)", bg: "var(--violetbg)" },
  task: { icon: "tasks", color: "var(--green)", bg: "var(--greenbg)" },
  product: { icon: "zap", color: "var(--green)", bg: "var(--greenbg)" },
};
export const DEFAULT_ENTITY_CHIP = { icon: "link", color: "var(--blue)", bg: "var(--bluebg)" };

/** The ONE entity-kind → color lookup for the whole client (chips, inline transcript
 *  highlights, entity dots). Returns undefined for unknown kinds so each site picks its
 *  own fallback (chips default blue, transcript text defaults muted). */
export function entityColor(kind?: string): string | undefined {
  return kind ? ENTITY_CHIP[kind]?.color : undefined;
}

/** Rich entity chip for [[wikilinks]] — typed pill (icon + color per entity type).
 *  Resolves against the doc's workspace (DocMetaContext); a title that matches no entity
 *  doc renders muted with a "not found" tooltip instead of a dead click. */
export function Wikilink({ title }: { title: string }) {
  const label = title.includes('|') ? title.split('|').slice(1).join('|') : title;
  const [hover, setHover] = useState(false);
  const meta = useContext(DocMetaContext);
  // undefined = resolving, null = not found, ResolvedDoc = found
  const [target, setTarget] = useState<ResolvedDoc | null | undefined>(undefined);
  useEffect(() => {
    let on = true;
    void resolveDocRef({ wikilink: title }, meta).then((r) => { if (on) setTarget(r ?? null); });
    return () => { on = false; };
  }, [title, meta.path, meta.slug]);
  const openEntity = useOpenEntity();
  const missing = target === null;
  const c = (target?.type && ENTITY_CHIP[target.type]) || DEFAULT_ENTITY_CHIP;
  const labelStyle = {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  } as const;
  if (missing) {
    return (
      <span title={`No entity doc found for “${title}” in the mounted workspaces`}
        style={{ display: "inline-flex", alignItems: "center", gap: 5, verticalAlign: "baseline",
          maxWidth: "100%", boxSizing: "border-box",
          background: "var(--panel2)", border: "1px dashed var(--line)", borderRadius: 999,
          padding: "0.5px 9px 0.5px 7px", color: "var(--t3)", fontSize: "0.92em",
          fontWeight: 500, lineHeight: 1.45 }}>
        <Icon name="link" size={11} style={{ opacity: 0.5, flexShrink: 0 }} />
        <span style={labelStyle}>{label}</span>
      </span>
    );
  }
  return (
    <span title={label}
      onClick={() => { if (target) openEntity({ path: target.path, slug: target.slug }); else openEntity({ wikilink: title }); }}
      onMouseEnter={() => { if (canHoverPointer()) setHover(true); }} onMouseLeave={() => setHover(false)}
      style={{ display: "inline-flex", alignItems: "center", gap: 5, verticalAlign: "baseline",
        maxWidth: "100%", boxSizing: "border-box",
        background: hover ? c.bg : "var(--panel2)",
        border: `1px solid ${hover ? c.color : "var(--line)"}`, borderRadius: 999,
        padding: "0.5px 9px 0.5px 7px", color: c.color, fontSize: "0.92em",
        fontWeight: 500, cursor: "pointer", lineHeight: 1.45 }}>
      <Icon name={c.icon} size={11} style={{ opacity: 0.8, flexShrink: 0 }} />
      <span style={labelStyle}>{label}</span>
    </span>
  );
}

function canHoverPointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return !window.matchMedia("(hover: none)").matches;
}

export type DocLinkKind = "meeting" | "person" | "task" | "org" | "doc";

/** Classify a workspace or meeting link target so inline citation chips show the right icon & subtle tint. */
export function classifyDocLinkKind(href: string, labelText?: string): DocLinkKind {
  if (/^\/meetings\/\d+/.test(href) || /(?:^|\/)(?:kg\/entities\/)?meetings?\//i.test(href)) {
    return "meeting";
  }
  if (/(?:^|\/)kg\/entities\/person\//i.test(href)) return "person";
  if (/(?:^|\/)kg\/entities\/task\//i.test(href)) return "task";
  if (/(?:^|\/)kg\/entities\/(?:company|organization)\//i.test(href)) return "org";
  if (labelText && /\bmeeting\b/i.test(labelText)) return "meeting";
  return "doc";
}

function formatDocChipTooltip(rawPath: string): string {
  const worker = fromWorkerPath(rawPath);
  if (worker) return worker.slug ? `${worker.slug}/${worker.path}` : worker.path;
  return rawPath;
}

function DocLinkIcon({ kind }: { kind: DocLinkKind }) {
  switch (kind) {
    case "meeting":
      return (
        <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="2.5" y="5.5" width="13.5" height="13" rx="2.5" />
          <path d="m16 10.2 5.2-3a.6.6 0 0 1 .8.55v8.5a.6.6 0 0 1-.8.55L16 13.8" />
        </svg>
      );
    case "person":
      return (
        <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="8.5" r="3.6" />
          <path d="M5 19.5a7 7 0 0 1 14 0" />
        </svg>
      );
    case "task":
      return (
        <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3.5" y="3.5" width="17" height="17" rx="3.5" />
          <path d="m8.2 12.2 2.5 2.6 5.2-5.4" />
        </svg>
      );
    case "org":
      return (
        <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="4" y="3.5" width="16" height="17" rx="2" />
          <path d="M9 8h2M13 8h2M9 12h2M13 12h2M10 20.5v-4h4v4" />
        </svg>
      );
    default:
      return (
        <svg className={styles.icon} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M14.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8.5L14.5 3.5Z" />
          <path d="M14 3.5V9h5M8.5 13h7M8.5 16.5h4.5" />
        </svg>
      );
  }
}

function DocLinkArrow() {
  return (
    <svg className={styles.arrow} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 17 17 7M9.5 7H17v7.5" />
    </svg>
  );
}

/** Workspace-internal link (schemeless href) — navigates the doc pane in place (or opens
 *  a tab outside one), resolving relative hrefs against the linking doc. Both renderers
 *  (MdxDoc's `a` mapping and the plain-Markdown fallback) emit this for internal links. */
export function InternalLink({ href, children }: { href: string; children?: ReactNode }) {
  const meta = useContext(DocMetaContext);
  const openEntity = useOpenEntity();
  if (/^\/meetings\/\d+(?:\?answer=[0-9a-f]{32})?$/.test(href)) {
    return (
      <a href={href} className={styles.chip} data-kind="meeting" title={href}>
        <DocLinkIcon kind="meeting" />
        <span className={styles.label}>{children}</span>
        <DocLinkArrow />
      </a>
    );
  }
  // absolute = a worker-visible mount path — pass verbatim; resolveDocRef translates it
  const path = href.startsWith("/") ? href : normalizeDocPath(href.replace(/^\.\//, ""), meta.path);
  const labelText = typeof children === "string" ? children : undefined;
  const kind = classifyDocLinkKind(path, labelText);
  return (
    <span
      role="link"
      tabIndex={0}
      className={styles.chip}
      data-kind={kind}
      title={formatDocChipTooltip(path)}
      onClick={() => openEntity({ path })}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openEntity({ path });
        }
      }}
    >
      <DocLinkIcon kind={kind} />
      <span className={styles.label}>{children}</span>
      <DocLinkArrow />
    </span>
  );
}

/** Clickable inline workspace-path code chip (`kg/entities/...md`, `notes/...md`) matching InternalLink styling. */
export function EntityPathChip({ code }: { code: string }) {
  const openEntity = useOpenEntity();
  const kind = classifyDocLinkKind(code);
  return (
    <span
      role="link"
      tabIndex={0}
      className={`${styles.chip} ${styles.chipMono}`}
      data-kind={kind}
      title={formatDocChipTooltip(code)}
      onClick={() => openEntity({ path: code })}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openEntity({ path: code });
        }
      }}
    >
      <DocLinkIcon kind={kind} />
      <code className={styles.label}>{code}</code>
      <DocLinkArrow />
    </span>
  );
}

/** Link-card (Mintlify <Card>) — lives here so BOTH renderers share one implementation:
 *  MdxDoc registers it in the MDX component vocabulary, and the plain-Markdown fallback
 *  reconstructs it from raw <Card> tags so a failed MDX compile doesn't print tag soup. */
export function Card({ title, icon, href, children }: { title?: string; icon?: string; href?: string; children?: ReactNode }) {
  const [hover, setHover] = useState(false);
  const clickable = Boolean(href);
  const openEntity = useOpenEntity();
  const meta = useContext(DocMetaContext);
  const open = () => {
    if (!href) return;
    // scheme allowlist: http(s) opens externally, scheme-less opens in-workspace,
    // anything else (javascript:, data:, //host) is untrusted-doc content — ignore
    if (/^https?:/i.test(href)) window.open(href, "_blank", "noreferrer");
    else if (isInternalHref(href)) openEntity({ path: href.startsWith("/") ? href : normalizeDocPath(href.replace(/^\.\//, ""), meta.path) });
  };
  return (
    <div onClick={clickable ? open : undefined} onMouseEnter={() => { if (canHoverPointer()) setHover(true); }} onMouseLeave={() => setHover(false)}
      style={{ border: `1px solid ${hover && clickable ? "var(--line2)" : "var(--line)"}`, borderRadius: 10, background: hover && clickable ? "var(--panel2)" : "var(--panel)", padding: "12px 14px", cursor: clickable ? "pointer" : undefined, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: children ? 6 : 0 }}>
        {icon && <span style={{ color: "var(--blue)" }}><Icon name={icon} size={14} /></span>}
        <span style={{ fontWeight: 600, color: "var(--t1)", fontSize: 13.5 }}>{title}</span>
      </div>
      <div style={{ color: "var(--t2)", fontSize: 13, lineHeight: 1.5 }}>{children}</div>
    </div>
  );
}

export function CardGroup({ cols = 2, children }: { cols?: number; children?: ReactNode }) {
  return <div style={{ display: "grid", gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gap: 10, margin: "8px 0 12px" }}>{children}</div>;
}

/** True when an href points inside the workspace (no scheme, not an anchor, not //host). */
export const isInternalHref = (href?: string): boolean =>
  Boolean(href) && !/^[a-z][a-z0-9+.-]*:/i.test(href!) && !href!.startsWith("#") && !href!.startsWith("//");
