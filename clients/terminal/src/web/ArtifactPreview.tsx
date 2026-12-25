"use client";
/** ArtifactPreview — Inline Artifact card and side-by-side preview pane for structured long-form
 *  Ask Tina outputs (Meeting Briefs, Recaps, Email drafts, Research reports, and Markdown docs).
 *  Supports inline expandable reading for saved `/research` notes (auto-expanded on the latest
 *  completed note with zero extra LLM tokens), Preview/Markdown toggle, Copy, safe .md Download,
 *  Save to Knowledge, and multi-artifact navigation. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronUp, Maximize2, Minimize2, PanelRight } from "lucide-react";
import { WebIcon, type WebIconName } from "./Icons";
import { ScrollFade, useScrollFade } from "../ui-kit/ScrollFade";
import { ChatMarkdown } from "./openui/ChatMarkdown";
import { openuiToMarkdown, validateOpenUiEntityTarget } from "./openui/openuiGuard";
import { parseDocumentClean } from "./knowledgeFriendly";
import { readWorkspaceDocument } from "../surfaces/workspaceApi";
import { normalizeAgentToolName } from "./AgentActivitySteps";
import type { ChatSource, ToolStepRecord } from "../surfaces/chatMeta";
import styles from "./ArtifactPreview.module.css";

export type ArtifactKind = "brief" | "recap" | "email" | "research" | "document";

export interface AskArtifact {
  id: string;
  messageId: string;
  title: string;
  kind: ArtifactKind;
  content: string;
  /** Safe workspace-relative path (`notes/research/*.md`) when backed by a saved research note. */
  sourcePath?: string;
  /** Optional non-personal workspace slug owning `sourcePath` (`undefined` for personal/`seed`). */
  sourceSlug?: string;
  sources?: ChatSource[];
  wordCount: number;
  readMinutes: number;
  branchLabel?: string;
  streaming?: boolean;
}

const KIND_META: Record<ArtifactKind, { label: string; icon: WebIconName; fallbackTitle: string }> = {
  brief: { label: "Meeting brief", icon: "calendarCheck", fallbackTitle: "Meeting brief" },
  recap: { label: "Meeting recap", icon: "listChecks", fallbackTitle: "Meeting recap" },
  email: { label: "Email draft", icon: "edit", fallbackTitle: "Email draft" },
  research: { label: "Research note", icon: "bookOpen", fallbackTitle: "Research report" },
  document: { label: "Document", icon: "fileText", fallbackTitle: "Draft document" },
};

const HEADING_RE = /^\s{0,3}#{1,3}\s+(.+)$/gm;
const EMAIL_SUBJECT_RE = /^\s*(?:\*\*)?(?:Subject|Tiêu đề|Chủ đề)(?:\*\*)?\s*:\s*(.+)$/im;
const SLASH_CMD_RE = /^\/(prep|recap|draft|research)\b/i;
const RESEARCH_FILE_REF_RE = /(?:^|[\s(`"\[])@file:\s*(notes\/research\/[A-Za-z0-9._/\-]+\.md)(?=$|[\s)`"\].,;:!?])/i;
const RESEARCH_PATH_PREFIX = "notes/research/";
const MAX_RESEARCH_CACHE_ENTRIES = 32;

const _researchNoteCache = new Map<string, string>();

function researchCacheKey(path: string, slug?: string): string {
  return `${slug ?? "personal"}:${path}`;
}

function getCachedResearchNote(path: string, slug?: string): string | undefined {
  const key = researchCacheKey(path, slug);
  const hit = _researchNoteCache.get(key);
  if (hit !== undefined) {
    // Refresh LRU order.
    _researchNoteCache.delete(key);
    _researchNoteCache.set(key, hit);
  }
  return hit;
}

function setCachedResearchNote(path: string, slug: string | undefined, content: string): void {
  const key = researchCacheKey(path, slug);
  _researchNoteCache.delete(key);
  _researchNoteCache.set(key, content);
  if (_researchNoteCache.size > MAX_RESEARCH_CACHE_ENTRIES) {
    const oldest = _researchNoteCache.keys().next().value;
    if (oldest !== undefined) _researchNoteCache.delete(oldest);
  }
}

/** Clear the in-memory research note reader cache (used by tests). */
export function clearResearchNoteCache(): void {
  _researchNoteCache.clear();
}

function cleanHeading(raw: string): string {
  return raw
    .replace(/\s+#+\s*$/, "")
    .replace(/[*_`~]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function stripFencedCode(text: string): string {
  // Strip both closed and trailing unclosed fenced code blocks (``` or ~~~) so streaming
  // code examples cannot trigger premature headings or email-subject detection.
  return text.replace(
    /(^|\r?\n)[ \t]{0,3}(`{3,}|~{3,})[^\r\n]*(?:\r?\n[\s\S]*?(?:\r?\n[ \t]{0,3}\2[ \t]*(?=\r?\n|$)|$)|$)/g,
    "$1",
  );
}

function countWords(text: string): number {
  const cleaned = openuiToMarkdown(text).replace(/[`#>*_\-|]/g, " ").trim();
  if (!cleaned) return 0;
  return cleaned.split(/\s+/).filter(Boolean).length;
}

function isSafeResearchNotePath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.startsWith(RESEARCH_PATH_PREFIX) && lower.endsWith(".md") && !path.includes("..");
}

/** Extract a safe saved research note reference from completed `create_wiki` tool steps or `@file:` text. */
export function extractResearchNoteRef(
  text: string,
  toolSteps?: ToolStepRecord[],
): { path: string; slug?: string } | null {
  if (Array.isArray(toolSteps)) {
    for (let i = toolSteps.length - 1; i >= 0; i -= 1) {
      const step = toolSteps[i];
      if (!step || step.status !== "done") continue;
      if (normalizeAgentToolName(step.tool) !== "create_wiki") continue;
      const args = step.args;
      if (!args || typeof args.path !== "string") continue;
      const validated = validateOpenUiEntityTarget(args.path, args.workspace);
      if (validated && isSafeResearchNotePath(validated.path)) {
        return validated;
      }
    }
  }
  const prose = stripFencedCode(text);
  const match = RESEARCH_FILE_REF_RE.exec(prose);
  if (match?.[1]) {
    const validated = validateOpenUiEntityTarget(match[1]);
    if (validated && isSafeResearchNotePath(validated.path)) {
      return validated;
    }
  }
  return null;
}

function detectKind(text: string, userPrompt?: string, hasResearchRef = false): ArtifactKind {
  const prompt = (userPrompt ?? "").trim();
  const cmd = SLASH_CMD_RE.exec(prompt)?.[1]?.toLowerCase();
  if (cmd === "prep") return "brief";
  if (cmd === "recap") return "recap";
  if (cmd === "research" || hasResearchRef) return "research";
  if (EMAIL_SUBJECT_RE.test(stripFencedCode(text))) return "email";
  if (/\b(email|mail|follow-up email|thư mời|gửi email)\b/i.test(prompt) && cmd === "draft") {
    return "email";
  }
  return "document";
}

function inferTitle(text: string, kind: ArtifactKind, userPrompt?: string): string {
  const prose = stripFencedCode(text);
  const subjectMatch = EMAIL_SUBJECT_RE.exec(prose);
  if (kind === "email" && subjectMatch?.[1]) {
    const cleaned = cleanHeading(subjectMatch[1]);
    if (cleaned) return cleaned.slice(0, 72);
  }
  const headingMatch = /^\s{0,3}#{1,3}\s+(.+)$/m.exec(prose);
  if (headingMatch?.[1]) {
    const cleaned = cleanHeading(headingMatch[1]);
    if (cleaned) return cleaned.slice(0, 72);
  }
  const promptClean = (userPrompt ?? "")
    .trim()
    .replace(/^\/\w+\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (promptClean.length >= 6) {
    return promptClean.length > 64 ? `${promptClean.slice(0, 61).trimEnd()}…` : promptClean;
  }
  return KIND_META[kind].fallbackTitle;
}

/** Build a safe `.md` download filename from an arbitrary artifact title. */
export function artifactFilename(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[đĐ]/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${ascii || "tina-artifact"}.md`;
}

export interface ExtractArtifactInput {
  messageId: string;
  text: string;
  userPrompt?: string;
  sources?: ChatSource[];
  toolSteps?: ToolStepRecord[];
  branchLabel?: string;
  streaming?: boolean;
}

/** Build an Artifact descriptor unconditionally (for manual "Open in panel" triggers). */
export function buildArtifactRecord(input: ExtractArtifactInput): AskArtifact {
  const trimmed = input.text.trim();
  const researchRef = extractResearchNoteRef(trimmed, input.toolSteps);
  const kind = detectKind(trimmed, input.userPrompt, Boolean(researchRef));
  const title = inferTitle(trimmed, kind, input.userPrompt);
  const wordCount = countWords(trimmed);
  return {
    id: `art-${input.messageId}`,
    messageId: input.messageId,
    title,
    kind,
    content: trimmed,
    ...(researchRef ? { sourcePath: researchRef.path, sourceSlug: researchRef.slug } : {}),
    sources: input.sources,
    wordCount,
    readMinutes: Math.max(1, Math.round(wordCount / 200)),
    branchLabel: input.branchLabel,
    streaming: input.streaming,
  };
}

/** Detect whether an agent reply qualifies as an inline structured Artifact (brief, recap, email, research, doc). */
export function extractMessageArtifact(input: ExtractArtifactInput): AskArtifact | null {
  const trimmed = input.text.trim();
  if (!trimmed) return null;
  if (input.streaming && trimmed.length < 220) return null;
  const prose = stripFencedCode(trimmed);
  const prompt = (userPromptClean(input.userPrompt));
  const hasSlashWorkflow = SLASH_CMD_RE.test(prompt);
  const hasEmailSubject = EMAIL_SUBJECT_RE.test(prose);
  const researchRef = extractResearchNoteRef(trimmed, input.toolSteps);
  const headings = prose.match(HEADING_RE) ?? [];

  const qualifies =
    (Boolean(researchRef) && !input.streaming) ||
    (hasSlashWorkflow && (trimmed.length >= 160 || headings.length >= 1 || hasEmailSubject)) ||
    (hasEmailSubject && trimmed.length >= 180) ||
    (headings.length >= 2 && trimmed.length >= 360) ||
    (headings.length >= 1 && trimmed.length >= 650);

  if (!qualifies) return null;
  return buildArtifactRecord(input);
}

function userPromptClean(raw?: string): string {
  return (raw ?? "").trim();
}

interface LoadedResearchNoteState {
  status: "idle" | "loading" | "ready" | "error";
  raw: string;
  body: string;
  title: string;
  wordCount: number;
  readMinutes: number;
  error: string;
  retry: () => void;
}

function useLoadedResearchNote(
  artifact: AskArtifact,
  shouldLoad: boolean,
): LoadedResearchNoteState {
  const sourcePath = artifact.kind === "research" ? artifact.sourcePath : undefined;
  const sourceSlug = artifact.sourceSlug;
  const eligible = Boolean(sourcePath && !artifact.streaming && shouldLoad);
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<{
    key: string;
    status: "idle" | "loading" | "ready" | "error";
    raw: string;
    error: string;
  }>(() => {
    if (!sourcePath) return { key: "", status: "idle", raw: "", error: "" };
    const cached = getCachedResearchNote(sourcePath, sourceSlug);
    if (cached !== undefined) {
      return { key: researchCacheKey(sourcePath, sourceSlug), status: "ready", raw: cached, error: "" };
    }
    return { key: researchCacheKey(sourcePath, sourceSlug), status: "idle", raw: "", error: "" };
  });

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    if (!eligible || !sourcePath) return;
    const key = researchCacheKey(sourcePath, sourceSlug);
    const cached = getCachedResearchNote(sourcePath, sourceSlug);
    if (cached !== undefined && attempt === 0) {
      setState((cur) => (cur.key === key && cur.status === "ready" && cur.raw === cached ? cur : { key, status: "ready", raw: cached, error: "" }));
      return;
    }
    let alive = true;
    setState({ key, status: "loading", raw: "", error: "" });
    void readWorkspaceDocument(sourcePath, sourceSlug ? { slug: sourceSlug } : undefined)
      .then((doc) => {
        if (!alive) return;
        const raw = typeof doc?.content === "string" ? doc.content : "";
        if (!raw.trim()) {
          setState({ key, status: "error", raw: "", error: "Research note is empty." });
          return;
        }
        setCachedResearchNote(sourcePath, sourceSlug, raw);
        setState({ key, status: "ready", raw, error: "" });
      })
      .catch(() => {
        if (!alive) return;
        setState({ key, status: "error", raw: "", error: "Could not load saved research note." });
      });
    return () => {
      alive = false;
    };
  }, [attempt, eligible, sourcePath, sourceSlug]);

  const currentKey = sourcePath ? researchCacheKey(sourcePath, sourceSlug) : "";
  const effective = state.key === currentKey ? state : { key: currentKey, status: "idle" as const, raw: "", error: "" };

  const parsed = useMemo(() => {
    if (!sourcePath || effective.status !== "ready" || !effective.raw) return null;
    return parseDocumentClean(effective.raw, sourcePath);
  }, [effective.raw, effective.status, sourcePath]);

  const body = parsed ? (parsed.bodyWithoutLeadingH1 || effective.raw).trim() : "";
  const wordCount = useMemo(() => (body ? countWords(body) : 0), [body]);
  const readMinutes = wordCount > 0 ? Math.max(1, Math.round(wordCount / 200)) : 1;

  return {
    status: effective.status,
    raw: effective.raw,
    body,
    title: parsed?.displayTitle?.trim() || "",
    wordCount,
    readMinutes,
    error: effective.error,
    retry,
  };
}

export interface ArtifactCardProps {
  artifact: AskArtifact;
  active?: boolean;
  compact?: boolean;
  /** When true on a saved research note, expands the inline Markdown reader automatically. */
  defaultExpanded?: boolean;
  onOpen: (triggerEl: HTMLButtonElement | null) => void;
  onCopy?: (overrideContent?: string) => void;
  copied?: boolean;
}

export function ArtifactCard({
  artifact,
  active = false,
  compact = false,
  defaultExpanded = false,
  onOpen,
  onCopy,
  copied = false,
}: ArtifactCardProps) {
  const meta = KIND_META[artifact.kind];
  const hasResearchFile = Boolean(artifact.kind === "research" && artifact.sourcePath && !artifact.streaming);
  const [expanded, setExpanded] = useState(() => Boolean(hasResearchFile && defaultExpanded && !compact));
  const [fullHeight, setFullHeight] = useState(false);
  const [localCopied, setLocalCopied] = useState(false);
  const userToggledRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const readerId = useId();

  useEffect(() => {
    if (hasResearchFile && defaultExpanded && !compact && !userToggledRef.current) {
      setExpanded(true);
    }
  }, [compact, defaultExpanded, hasResearchFile]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const loadedNote = useLoadedResearchNote(artifact, hasResearchFile && expanded);
  const { progress: fadeProgress, syncScrollFade } = useScrollFade(
    scrollRef,
    `${artifact.id}:${expanded}:${fullHeight}:${loadedNote.status}`,
  );

  const displayTitle =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.title
      ? loadedNote.title.slice(0, 88)
      : artifact.title;
  const displayWords =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.wordCount > 0
      ? loadedNote.wordCount
      : artifact.wordCount;
  const displayReadMin =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.wordCount > 0
      ? loadedNote.readMinutes
      : artifact.readMinutes;
  const copyPayload =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.raw
      ? loadedNote.raw
      : artifact.content;

  const handleToggleExpand = useCallback(() => {
    userToggledRef.current = true;
    setExpanded((cur) => !cur);
  }, []);

  const handleCopyClick = useCallback(() => {
    if (onCopy) {
      onCopy(copyPayload);
      return;
    }
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(openuiToMarkdown(copyPayload)).then(() => {
      setLocalCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setLocalCopied(false);
      }, 1800);
    }).catch(() => undefined);
  }, [copyPayload, onCopy]);

  const isCopied = copied || localCopied;
  const showFullToggle = loadedNote.status === "ready" && loadedNote.wordCount >= 180;

  return (
    <div
      className={`${styles.card} ${hasResearchFile && expanded ? styles.cardExpanded : ""} ${active ? styles.cardActive : ""} ${compact ? styles.cardCompact : ""}`}
      data-testid="artifact-card"
      data-artifact-kind={artifact.kind}
      data-expanded={hasResearchFile ? (expanded ? "true" : "false") : undefined}
    >
      <div className={styles.cardHeaderRow}>
        <button
          type="button"
          className={styles.cardMain}
          aria-pressed={active}
          aria-label={`${active ? "Viewing" : "Open"} ${meta.label.toLowerCase()}: ${displayTitle}`}
          onClick={(e) => onOpen(e.currentTarget)}
        >
          <span className={styles.cardIcon} aria-hidden="true">
            <WebIcon name={meta.icon} size={compact ? 14 : 16} />
          </span>
          <span className={styles.cardCopy}>
            <span className={styles.cardTitle} title={displayTitle}>
              {displayTitle}
            </span>
            <span className={styles.cardMeta}>
              <span>{meta.label}</span>
              <span aria-hidden="true">·</span>
              <span>{displayWords} words</span>
              {!compact && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{displayReadMin} min read</span>
                </>
              )}
              {artifact.branchLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{artifact.branchLabel}</span>
                </>
              )}
            </span>
          </span>
          <span className={styles.cardOpenTag}>
            {active ? "Viewing" : "Open"}
            <WebIcon name="chevronRight" size={12} />
          </span>
        </button>

        {hasResearchFile && (
          <button
            type="button"
            className={styles.cardToggleBtn}
            aria-expanded={expanded}
            aria-controls={readerId}
            aria-label={expanded ? `Collapse ${displayTitle}` : `Read ${displayTitle} inline`}
            onClick={handleToggleExpand}
          >
            <span>{expanded ? "Hide" : "Read"}</span>
            <span
              className={`${styles.cardToggleChevron} ${expanded ? styles.cardToggleChevronOpen : ""}`}
              aria-hidden="true"
            >
              <WebIcon name="chevronDown" size={12} />
            </span>
          </button>
        )}

        {(onCopy || hasResearchFile) && !compact && (
          <button
            type="button"
            className={styles.cardCopyBtn}
            aria-label={isCopied ? "Copied artifact" : `Copy ${displayTitle}`}
            title={isCopied ? "Copied" : "Copy Markdown"}
            onClick={handleCopyClick}
          >
            <WebIcon name={isCopied ? "check" : "copy"} size={13} />
          </button>
        )}
      </div>

      {hasResearchFile && expanded && (
        <div id={readerId} className={styles.inlineReader} data-testid="artifact-inline-reader">
          {loadedNote.status === "loading" || loadedNote.status === "idle" ? (
            <div className={styles.inlineReaderStatus} role="status">
              Loading research report…
            </div>
          ) : loadedNote.status === "error" ? (
            <div className={styles.inlineReaderError} role="alert">
              <span>{loadedNote.error}</span>
              <button type="button" className={styles.inlineFooterBtn} onClick={loadedNote.retry}>
                Retry
              </button>
            </div>
          ) : (
            <>
              <div className={styles.inlineReaderScrollWrap}>
                <ScrollFade progress={fadeProgress} />
                <div
                  ref={scrollRef}
                  tabIndex={0}
                  aria-label={`${displayTitle} content`}
                  onScroll={syncScrollFade}
                  className={`tina-web-agent-prose ${styles.inlineReaderBody} ${fullHeight ? styles.inlineReaderBodyFull : ""}`}
                >
                  <ChatMarkdown
                    interactive={false}
                    allowFollowUp={false}
                    canSave={false}
                    canMutate={false}
                  >
                    {loadedNote.body}
                  </ChatMarkdown>
                </div>
              </div>
              <div className={styles.inlineReaderFooter}>
                <span className={styles.inlineReaderPath} title={artifact.sourcePath}>
                  {artifact.sourcePath}
                </span>
                <div className={styles.inlineReaderFooterActions}>
                  {showFullToggle && (
                    <button
                      type="button"
                      className={styles.inlineFooterBtn}
                      onClick={() => setFullHeight((cur) => !cur)}
                    >
                      {fullHeight ? (
                        <Minimize2 size={11} strokeWidth={1.75} aria-hidden="true" />
                      ) : (
                        <Maximize2 size={11} strokeWidth={1.75} aria-hidden="true" />
                      )}
                      <span>{fullHeight ? "Compact view" : "Expand full"}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.inlineFooterBtn}
                    onClick={handleToggleExpand}
                  >
                    <ChevronUp size={12} strokeWidth={1.75} aria-hidden="true" />
                    <span>Collapse</span>
                  </button>
                  <button
                    type="button"
                    className={`${styles.inlineFooterBtn} ${styles.inlineFooterBtnPrimary}`}
                    onClick={(e) => onOpen(e.currentTarget)}
                  >
                    <PanelRight size={11.5} strokeWidth={1.75} aria-hidden="true" />
                    <span>Open in panel</span>
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export interface ArtifactPaneProps {
  artifact: AskArtifact;
  artifacts?: AskArtifact[];
  variant?: "docked" | "overlay";
  /** When false, keeps component mounted (preserving view mode) while hiding it and pausing Escape handling. */
  active?: boolean;
  saving?: boolean;
  saved?: boolean;
  onSelectArtifact?: (messageId: string) => void;
  onSaveToKnowledge?: (artifact: AskArtifact) => void;
  onCopyResult?: (ok: boolean) => void;
  onClose: () => void;
}

export function ArtifactPane({
  artifact,
  artifacts = [artifact],
  variant = "docked",
  active = true,
  saving = false,
  saved = false,
  onSelectArtifact,
  onSaveToKnowledge,
  onCopyResult,
  onClose,
}: ArtifactPaneProps) {
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const paneRef = useRef<HTMLElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const copyTimerRef = useRef<number | null>(null);
  const didInitialFocusRef = useRef(false);
  const headingId = useId();

  const hasResearchFile = Boolean(artifact.kind === "research" && artifact.sourcePath && !artifact.streaming);
  const loadedNote = useLoadedResearchNote(artifact, active && hasResearchFile);
  const effectiveContent =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.raw
      ? loadedNote.raw
      : artifact.content;
  const effectivePreview =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.body
      ? loadedNote.body
      : effectiveContent;
  const effectiveTitle =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.title
      ? loadedNote.title
      : artifact.title;
  const effectiveWords =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.wordCount > 0
      ? loadedNote.wordCount
      : artifact.wordCount;
  const effectiveReadMin =
    hasResearchFile && loadedNote.status === "ready" && loadedNote.wordCount > 0
      ? loadedNote.readMinutes
      : artifact.readMinutes;

  useEffect(() => {
    setCopied(false);
  }, [artifact.messageId, effectiveContent]);

  useEffect(() => {
    if (active && !didInitialFocusRef.current) {
      didInitialFocusRef.current = true;
      closeBtnRef.current?.focus({ preventScroll: true });
    }
  }, [active]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!active) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const paneEl = paneRef.current;
      // Yield Escape to any higher-layer visible popover, menu, listbox, or modal dialog (except self & ancestors).
      const overlays = document.querySelectorAll(
        '[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"]',
      );
      for (const node of overlays) {
        if (node === paneEl) continue;
        if (paneEl && node.contains(paneEl)) continue;
        if (!(node instanceof HTMLElement)) continue;
        if (node.closest('[hidden], [aria-hidden="true"], [inert]')) continue;
        const lucianPop = node.closest(".u451-pop, .u038-menu, .u408-m, .u010-menu, .u031-menu, .u475-menu");
        if (lucianPop && !lucianPop.classList.contains("is-open")) continue;
        if (node.style.display === "none" || node.style.visibility === "hidden") continue;
        return;
      }
      e.preventDefault();
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active, onClose]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(openuiToMarkdown(effectiveContent));
      setCopied(true);
      onCopyResult?.(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      onCopyResult?.(false);
    }
  }, [effectiveContent, onCopyResult]);

  const handleDownload = useCallback(() => {
    if (typeof document === "undefined" || typeof URL === "undefined") return;
    const blob = new Blob([openuiToMarkdown(effectiveContent)], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const revokeObjectURL = typeof URL.revokeObjectURL === "function" ? URL.revokeObjectURL.bind(URL) : null;
    const a = document.createElement("a");
    a.href = url;
    a.download = artifactFilename(effectiveTitle);
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Defer revoking so Safari/WebKit download managers finish reading the Blob before cleanup.
    // Bind revokeObjectURL at download time and guard idempotently so deferred timers never cross-talk.
    let revoked = false;
    const revoke = () => {
      if (revoked) return;
      revoked = true;
      revokeObjectURL?.(url);
    };
    if (typeof window !== "undefined") {
      window.setTimeout(revoke, 1500);
    } else {
      revoke();
    }
  }, [effectiveContent, effectiveTitle]);

  const meta = KIND_META[artifact.kind];
  const curIdx = Math.max(0, artifacts.findIndex((a) => a.messageId === artifact.messageId));
  const total = artifacts.length;

  return (
    <aside
      ref={paneRef}
      hidden={!active}
      aria-hidden={!active || undefined}
      className={`${styles.pane} ${variant === "overlay" ? styles.paneOverlay : styles.paneDocked}`}
      role={variant === "overlay" ? "dialog" : "complementary"}
      aria-modal={variant === "overlay" && active ? true : undefined}
      aria-labelledby={headingId}
      data-testid="artifact-pane"
      data-variant={variant}
    >
      <header className={styles.paneHeader}>
        <div className={styles.paneTitleGroup}>
          <span className={styles.paneKindPill}>
            <WebIcon name={meta.icon} size={12} />
            <span>{meta.label}</span>
          </span>
          <h2 id={headingId} className={styles.paneTitle} title={effectiveTitle}>
            {effectiveTitle}
          </h2>
          <p className={styles.paneSub}>
            {effectiveWords} words · {effectiveReadMin} min read
            {artifact.branchLabel ? ` · ${artifact.branchLabel}` : ""}
            {artifact.streaming ? " · Generating…" : ""}
          </p>
        </div>
        <div className={styles.paneHeaderActions}>
          {total > 1 && onSelectArtifact && (
            <span className={styles.paneNav} role="group" aria-label="Switch artifact">
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Previous artifact"
                disabled={curIdx <= 0}
                onClick={() => onSelectArtifact(artifacts[curIdx - 1].messageId)}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m15 18-6-6 6-6" />
                </svg>
              </button>
              <span className={styles.paneNavCount} aria-live="polite">
                {curIdx + 1}/{total}
              </span>
              <button
                type="button"
                className={styles.iconBtn}
                aria-label="Next artifact"
                disabled={curIdx >= total - 1}
                onClick={() => onSelectArtifact(artifacts[curIdx + 1].messageId)}
              >
                <WebIcon name="chevronRight" size={13} />
              </button>
            </span>
          )}
          <button
            ref={closeBtnRef}
            type="button"
            className={styles.iconBtn}
            aria-label="Close artifact preview"
            title="Close (Esc)"
            onClick={onClose}
          >
            <WebIcon name="close" size={15} />
          </button>
        </div>
      </header>

      <div className={styles.paneToolbar} role="toolbar" aria-label="Artifact actions">
        <div className={styles.modeGroup} role="group" aria-label="View mode">
          <button
            type="button"
            className={`${styles.modeBtn} ${viewMode === "preview" ? styles.modeBtnActive : ""}`}
            aria-pressed={viewMode === "preview"}
            onClick={() => setViewMode("preview")}
          >
            Preview
          </button>
          <button
            type="button"
            className={`${styles.modeBtn} ${viewMode === "source" ? styles.modeBtnActive : ""}`}
            aria-pressed={viewMode === "source"}
            onClick={() => setViewMode("source")}
          >
            Markdown
          </button>
        </div>

        <div className={styles.toolBtns}>
          <button
            type="button"
            className={styles.toolBtn}
            disabled={!effectiveContent}
            aria-label={copied ? "Copied artifact" : "Copy artifact Markdown"}
            onClick={() => void handleCopy()}
          >
            <WebIcon name={copied ? "check" : "copy"} size={13} />
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
          <button
            type="button"
            className={styles.toolBtn}
            disabled={!effectiveContent}
            aria-label="Download artifact as Markdown"
            onClick={handleDownload}
          >
            <WebIcon name="download" size={13} />
            <span>Download</span>
          </button>
          {onSaveToKnowledge && !hasResearchFile && (
            <button
              type="button"
              className={`${styles.toolBtn} ${styles.toolBtnPrimary}`}
              disabled={saving || artifact.streaming}
              aria-label="Save artifact to Knowledge"
              onClick={() => onSaveToKnowledge(artifact)}
            >
              <WebIcon name={saved ? "check" : "fileText"} size={13} />
              <span>{saving ? "Saving…" : saved ? "Saved" : "Save"}</span>
            </button>
          )}
        </div>
      </div>

      <div className={styles.paneBody}>
        {!effectiveContent && artifact.streaming ? (
          <div className={styles.streamingPlaceholder} role="status">
            Generating response…
          </div>
        ) : hasResearchFile && loadedNote.status === "loading" ? (
          <div className={styles.streamingPlaceholder} role="status">
            Loading research report…
          </div>
        ) : viewMode === "preview" ? (
          <div className={`tina-web-agent-prose ${styles.previewProse}`}>
            <ChatMarkdown
              sources={artifact.sources}
              hideWebSourcesBlock={Boolean(artifact.sources && artifact.sources.length > 0)}
              interactive={false}
              allowFollowUp={false}
              canSave={false}
              canMutate={false}
            >
              {effectivePreview}
            </ChatMarkdown>
          </div>
        ) : (
          <pre className={styles.sourcePre} data-testid="artifact-markdown-source">
            <code>{openuiToMarkdown(effectiveContent)}</code>
          </pre>
        )}
      </div>
    </aside>
  );
}
