"use client";
/** LiveLookupTray — Ephemeral, read-only lookup results tray for Live Assist.
 *
 *  Guarantees:
 *  - Strictly in-memory per session (max 10 cards); never writes to DB, notes, summaries, or manual_fields.
 *  - Web lookup NEVER auto-dispatches from transcript speech: it renders an editable anonymized query
 *    preview that the user must explicitly review and submit.
 *  - Citations allow only safe `http(s)` URLs or validated workspace paths (`isSafeNavEntityPath`)
 *    carrying the workspace `slug` when known.
 *  - Clamped summaries include an expand/collapse toggle so Copy / Send to chat never hide text. */
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  BookOpen,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Loader2,
  MessageSquarePlus,
  Search,
  ShieldAlert,
  X,
} from "lucide-react";
import { isSafeNavEntityPath, type ChatSource } from "../surfaces/chatMeta";
import styles from "../surfaces/liveAssistRunningView.module.css";

export type LiveLookupSource = "internal" | "web";
export type LiveLookupStatus = "loading" | "ready" | "error";

export interface LiveLookupCitation {
  label: string;
  href: string;
  kind: "external" | "workspace";
  workspacePath?: string;
}

export interface LiveLookupEntry {
  id: string;
  itemId?: string;
  query: string;
  source: LiveLookupSource;
  status: LiveLookupStatus;
  summary: string;
  error?: string;
  citations: LiveLookupCitation[];
  startMs?: number;
  segmentId?: string;
  createdAtMs: number;
}

export interface WebLookupPreviewState {
  itemId: string;
  initialQuery: string;
  startMs?: number;
  segmentId?: string;
}

export const MAX_LIVE_LOOKUP_RESULTS = 10;
const MAX_CITATIONS_PER_CARD = 6;
const MAX_WEB_QUERY_CHARS = 240;

export function upsertLiveLookupEntry(
  entries: LiveLookupEntry[],
  next: LiveLookupEntry,
): { entries: LiveLookupEntry[]; evictedIds: string[] } {
  const idx = entries.findIndex((entry) => entry.id === next.id);
  if (idx >= 0) {
    const updated = [...entries];
    updated[idx] = next;
    return { entries: updated, evictedIds: [] };
  }
  const combined = [next, ...entries];
  if (combined.length <= MAX_LIVE_LOOKUP_RESULTS) {
    return { entries: combined, evictedIds: [] };
  }
  return {
    entries: combined.slice(0, MAX_LIVE_LOOKUP_RESULTS),
    evictedIds: combined.slice(MAX_LIVE_LOOKUP_RESULTS).map((e) => e.id),
  };
}

export function sanitizeLookupUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function sanitizeLookupWorkspaceHref(rawPath: string, slug?: string | null): string | null {
  const cleaned = rawPath
    .trim()
    .replace(/^[`"']+|["'`]+$/g, "")
    .replace(/[.,;:)\]>}*!?]+$/, "");
  if (!cleaned || !isSafeNavEntityPath(cleaned)) return null;
  const slugParam = slug && slug.trim() ? `&slug=${encodeURIComponent(slug.trim())}` : "";
  return `/api/workspace/file?path=${encodeURIComponent(cleaned)}${slugParam}`;
}

// Allow one level of balanced parentheses in URLs (e.g. Wikipedia `React_(software)`).
const MARKDOWN_LINK_RE = /\[([^\]\n]{1,120})\]\((https?:\/\/(?:[^\s()<>]+|\([^\s()<>]*\))+)\)/gi;
const WORKSPACE_FILE_RE = /@file:\s*([^\s),;`"'\]]+)/gi;

export function extractLookupCitations(
  sources: ChatSource[] | undefined,
  text: string,
  workspaceSlug?: string | null,
): LiveLookupCitation[] {
  const seen = new Set<string>();
  const citations: LiveLookupCitation[] = [];

  const push = (citation: LiveLookupCitation | null) => {
    if (!citation || seen.has(citation.href) || citations.length >= MAX_CITATIONS_PER_CARD) return;
    seen.add(citation.href);
    citations.push(citation);
  };

  for (const src of sources || []) {
    const href = sanitizeLookupUrl(src.url);
    if (!href) continue;
    let fallbackLabel = href;
    try {
      fallbackLabel = new URL(href).hostname;
    } catch {
      fallbackLabel = href;
    }
    push({
      label: (src.title || "").trim() || fallbackLabel,
      href,
      kind: "external",
    });
  }

  MARKDOWN_LINK_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_LINK_RE.exec(text)) !== null) {
    const href = sanitizeLookupUrl(match[2]);
    if (href) push({ label: match[1].trim() || href, href, kind: "external" });
  }

  WORKSPACE_FILE_RE.lastIndex = 0;
  while ((match = WORKSPACE_FILE_RE.exec(text)) !== null) {
    const rawPath = match[1].trim().replace(/[.,;:)\]>}*!?]+$/, "");
    const href = sanitizeLookupWorkspaceHref(rawPath, workspaceSlug);
    if (href) push({ label: rawPath, href, kind: "workspace", workspacePath: rawPath });
  }

  return citations;
}

const GENERIC_PREFIX_RE = /^(?:question|note|notes|todo|task|action|summary|topic|status|error|api error|warning|info|tip|hint|context|issue|bug|goal|agenda|decision|follow[- ]?up|update|plan|idea|option|step|next|pro|con|pros|cons|tl;?dr|faq)$/i;

/** Strip obvious PII / secrets / internal hints to seed the editable Web Lookup preview box.
 *  The user still reviews and explicitly confirms before any web query is sent. */
export function anonymizeLookupQuery(raw: string): string {
  let clean = raw.replace(/\r?\n+/g, " ");

  // Strip leading speaker label (supports "Speaker 1:", "Người nói 2:", "Alice (PM):", "Dr. Tran [Host]:", "P1:")
  // without stripping topical labels like "Question:" or "API error:".
  const prefixMatch = clean.match(/^\s*([^:]{1,48}):\s+/);
  if (prefixMatch) {
    const label = prefixMatch[1].trim();
    const isExplicitSpeaker = /^(?:speaker|host|participant|moderator|người\s+nói|p)\s*\d+$/iu.test(label);
    const hasRoleBracket = /\([^)]*\)|\[[^\]]*\]/.test(label);
    const looksLikePersonName =
      !GENERIC_PREFIX_RE.test(label) &&
      /^[\p{L}][\p{L}\p{N}.'\s()-]*[\p{L}\p{N})\]]$/u.test(label) &&
      !label.includes("/") &&
      label.split(/\s+/).length >= 2 &&
      label.split(/\s+/).length <= 5;
    if (isExplicitSpeaker || (hasRoleBracket && !GENERIC_PREFIX_RE.test(label.replace(/\s*[([].*$/, ""))) || looksLikePersonName) {
      clean = clean.slice(prefixMatch[0].length);
    }
  }

  clean = clean
    // Strip @file: references BEFORE generic @mention stripping so paths never leak as `:wiki/...`.
    .replace(/@file:\s*\S+/gi, "")
    // Strip internal workspace paths across all allowed root dirs (case-insensitive).
    .replace(/\b(?:kg|wiki|notes|sources|concepts|docs|mail|tasks|meetings)\/[^\s),;`"'\]]+/gi, "")
    // Strip email addresses.
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "")
    // Strip URLs with any scheme + localhost / internal hostnames.
    .replace(/\b(?:https?|wss?|ftp|postgres(?:ql)?|mysql|redis|ssh):\/\/\S+/gi, "")
    .replace(/\blocalhost(?::\d+)?(?:\/\S*)?\b/gi, "")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|local|corp|lan)(?::\d+)?(?:\/\S*)?\b/gi, "")
    // Strip common API keys, tokens, Bearer headers, and JWTs.
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, "")
    // Strip IPv4 (including short 1.1.1.1) and IPv6 addresses.
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "")
    .replace(/(?:\b[0-9a-f]{1,4}:){2,}[0-9a-f:]*|::1\b/gi, "")
    // Strip phone numbers including optional leading `(+84)` / `(028)` and underscore separators.
    .replace(/\(?\+?\d[\d\s()._-]{6,}\d\)?/g, "")
    // Strip @mentions last.
    .replace(/@[\p{L}\p{N}_.-]+/gu, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (clean.length > MAX_WEB_QUERY_CHARS) {
    clean = clean.slice(0, MAX_WEB_QUERY_CHARS).trimEnd();
  }
  return clean;
}

function formatJumpLabel(startMs?: number): string {
  if (typeof startMs !== "number" || !Number.isFinite(startMs) || startMs < 0) return "Jump";
  if (startMs > 1e12) return new Date(startMs).toLocaleTimeString();
  const totalSec = Math.floor(startMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

export function LiveLookupTray({
  entries,
  webPreview,
  meetingsOnly = false,
  researchAvailable = true,
  onConfirmWebLookup,
  onCancelWebLookup,
  onJumpToSource,
  onCopy,
  onSendToChat,
  onDismiss,
  onClearAll,
}: {
  entries: LiveLookupEntry[];
  webPreview?: WebLookupPreviewState | null;
  meetingsOnly?: boolean;
  researchAvailable?: boolean;
  onConfirmWebLookup?: (query: string) => void;
  onCancelWebLookup?: () => void;
  onJumpToSource?: (target: { segmentId?: string; startMs?: number }) => void;
  onCopy?: (entry: LiveLookupEntry) => void;
  onSendToChat?: (entry: LiveLookupEntry) => void;
  onDismiss?: (entryId: string) => void;
  onClearAll?: () => void;
}) {
  const [webQueryDraft, setWebQueryDraft] = useState(webPreview?.initialQuery ?? "");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const copiedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setWebQueryDraft(webPreview?.initialQuery ?? "");
  }, [webPreview?.itemId, webPreview?.initialQuery]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = null;
      }
    };
  }, []);

  const showWebPreview = Boolean(webPreview && !meetingsOnly && researchAvailable && onConfirmWebLookup);
  const prevShowWebPreviewRef = useRef(false);
  useEffect(() => {
    const wasShown = prevShowWebPreviewRef.current;
    prevShowWebPreviewRef.current = showWebPreview;
    if (wasShown && !showWebPreview) {
      onCancelWebLookup?.();
    }
  }, [onCancelWebLookup, showWebPreview]);

  if (!showWebPreview && entries.length === 0) return null;

  const loadingCount = entries.filter((e) => e.status === "loading").length;
  const readyCount = entries.filter((e) => e.status === "ready").length;
  const liveStatusMessage =
    loadingCount > 0
      ? `${loadingCount} lookup${loadingCount === 1 ? "" : "s"} in progress`
      : readyCount > 0
        ? `${readyCount} lookup result${readyCount === 1 ? "" : "s"} ready`
        : "";

  const submitWebPreview = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = webQueryDraft.trim();
    if (!trimmed || !onConfirmWebLookup) return;
    onConfirmWebLookup(trimmed);
  };

  const handleCopy = (entry: LiveLookupEntry) => {
    if (!entry.summary.trim()) return;
    if (onCopy) {
      onCopy(entry);
    } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      const citationLines = entry.citations
        .map((c) => (c.kind === "workspace" && c.workspacePath ? `- ${c.label}: @file:${c.workspacePath}` : `- ${c.label}: ${c.href}`))
        .join("\n");
      const text = citationLines ? `${entry.summary}\n${citationLines}` : entry.summary;
      void navigator.clipboard.writeText(text).catch(() => undefined);
    }
    setCopiedId(entry.id);
    if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = window.setTimeout(() => {
      setCopiedId((cur) => (cur === entry.id ? null : cur));
      copiedTimerRef.current = null;
    }, 1800);
  };

  return (
    <section className={styles.lookupTray} aria-label="Lookup results" role="region">
      <span className={styles.srOnly} role="status">
        {liveStatusMessage}
      </span>
      <div className={styles.lookupTrayHead}>
        <div className={styles.lookupTrayTitleGroup}>
          <Search size={13} strokeWidth={1.8} aria-hidden="true" className={styles.lookupTrayIcon} />
          <h3 className={styles.lookupTrayTitle}>Lookup results</h3>
          {entries.length > 0 && (
            <span className={styles.lookupCountPill}>
              {entries.length}/{MAX_LIVE_LOOKUP_RESULTS}
            </span>
          )}
          <span className={styles.lookupEphemeralNote}>Read-only · session memory</span>
        </div>
        {entries.length > 1 && onClearAll && (
          <button type="button" onClick={onClearAll} className={styles.lookupTextBtn}>
            Clear all
          </button>
        )}
      </div>

      {showWebPreview && (
        <form className={styles.webPreviewBox} onSubmit={submitWebPreview} aria-label="Confirm web lookup query">
          <div className={styles.webPreviewHead}>
            <ShieldAlert size={13} strokeWidth={1.8} aria-hidden="true" className={styles.lookupWarnIcon} />
            <span>Review &amp; remove internal names or PII before searching the web</span>
          </div>
          <div className={styles.webPreviewRow}>
            <input
              autoFocus
              type="text"
              aria-label="Web lookup query"
              value={webQueryDraft}
              maxLength={MAX_WEB_QUERY_CHARS}
              onChange={(event) => setWebQueryDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  onCancelWebLookup?.();
                }
              }}
              placeholder="Enter anonymized search query"
              className={styles.textInput}
            />
            <button
              type="submit"
              disabled={!webQueryDraft.trim()}
              className={`${styles.actionBtn} ${styles.actionBtnPrimary}`}
            >
              <Globe size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>Search web</span>
            </button>
            <button type="button" onClick={onCancelWebLookup} className={styles.actionBtn}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {entries.length > 0 && (
        <div className={styles.lookupList}>
          {entries.map((entry) => {
            const canJump = Boolean(onJumpToSource && (entry.segmentId || typeof entry.startMs === "number"));
            const hasSummary = entry.summary.trim().length > 0;
            const isExpanded = Boolean(expandedIds[entry.id]);
            const canExpandSummary = hasSummary && (entry.summary.length > 220 || entry.summary.split("\n").length > 3);
            return (
              <article key={entry.id} className={styles.lookupCard}>
                <div className={styles.lookupCardTop}>
                  <span
                    className={`${styles.lookupSourceBadge} ${
                      entry.source === "web" ? styles.lookupSourceWeb : styles.lookupSourceInternal
                    }`}
                  >
                    {entry.source === "web" ? (
                      <Globe size={11} strokeWidth={1.8} aria-hidden="true" />
                    ) : (
                      <BookOpen size={11} strokeWidth={1.8} aria-hidden="true" />
                    )}
                    <span>{entry.source === "web" ? "Web" : "Internal"}</span>
                  </span>
                  {canJump ? (
                    <button
                      type="button"
                      className={styles.lookupQueryLink}
                      title={`${entry.query} — Jump to transcript source`}
                      onClick={() => onJumpToSource?.({ segmentId: entry.segmentId, startMs: entry.startMs })}
                    >
                      <span className={styles.lookupQueryText} title={entry.query}>
                        {entry.query}
                      </span>
                      <span className={styles.lookupJumpStamp}>{formatJumpLabel(entry.startMs)}</span>
                    </button>
                  ) : (
                    <span className={styles.lookupQueryText} title={entry.query}>
                      {entry.query}
                    </span>
                  )}
                  {onDismiss && (
                    <button
                      type="button"
                      aria-label={`Dismiss lookup for ${entry.query}`}
                      title="Dismiss"
                      onClick={() => onDismiss(entry.id)}
                      className={styles.lookupDismissBtn}
                    >
                      <X size={13} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  )}
                </div>

                {entry.status === "loading" && (
                  <p className={styles.lookupLoading}>
                    <Loader2 size={12} strokeWidth={1.8} aria-hidden="true" className={styles.lookupSpinner} />
                    <span>{entry.source === "web" ? "Searching web…" : "Checking wiki, tasks & meetings…"}</span>
                  </p>
                )}

                {entry.status === "error" && (
                  <p role="alert" className={styles.lookupError}>
                    {entry.error || "Lookup failed."}
                  </p>
                )}

                {entry.status === "ready" && (
                  <>
                    <p
                      className={`${styles.lookupSummary} ${isExpanded ? styles.lookupSummaryExpanded : ""}`}
                    >
                      {hasSummary ? entry.summary : "No matching details found."}
                    </p>
                    {canExpandSummary && (
                      <button
                        type="button"
                        className={styles.lookupExpandBtn}
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setExpandedIds((cur) => ({ ...cur, [entry.id]: !cur[entry.id] }))
                        }
                      >
                        {isExpanded ? "Show less" : "Show more"}
                      </button>
                    )}
                  </>
                )}

                {entry.status === "ready" && entry.citations.length > 0 && (
                  <div className={styles.lookupCitations}>
                    {entry.citations.map((cite) => (
                      <a
                        key={cite.href}
                        href={cite.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        className={styles.lookupCiteLink}
                      >
                        <span>{cite.label}</span>
                        <ExternalLink size={10} strokeWidth={1.8} aria-hidden="true" />
                      </a>
                    ))}
                  </div>
                )}

                {entry.status === "ready" && hasSummary && (
                  <div className={styles.lookupCardActions}>
                    <button type="button" onClick={() => handleCopy(entry)} className={styles.lookupChipBtn}>
                      {copiedId === entry.id ? (
                        <Check size={11} strokeWidth={2} aria-hidden="true" />
                      ) : (
                        <Copy size={11} strokeWidth={1.8} aria-hidden="true" />
                      )}
                      <span>{copiedId === entry.id ? "Copied" : "Copy"}</span>
                    </button>
                    {!meetingsOnly && onSendToChat && (
                      <button type="button" onClick={() => onSendToChat(entry)} className={styles.lookupChipBtn}>
                        <MessageSquarePlus size={11} strokeWidth={1.8} aria-hidden="true" />
                        <span>Send to chat</span>
                      </button>
                    )}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
