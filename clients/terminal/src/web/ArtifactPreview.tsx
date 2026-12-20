"use client";
/** ArtifactPreview — Inline Artifact card and side-by-side preview pane for structured long-form
 *  Ask Tina outputs (Meeting Briefs, Recaps, Email drafts, Research reports, and Markdown docs).
 *  Supports Preview/Markdown toggle, Copy, safe .md Download, Save to Knowledge, and multi-artifact nav. */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { WebIcon, type WebIconName } from "./Icons";
import { ChatMarkdown } from "./openui/ChatMarkdown";
import { openuiToMarkdown } from "./openui/openuiGuard";
import type { ChatSource } from "../surfaces/chatMeta";
import styles from "./ArtifactPreview.module.css";

export type ArtifactKind = "brief" | "recap" | "email" | "research" | "document";

export interface AskArtifact {
  id: string;
  messageId: string;
  title: string;
  kind: ArtifactKind;
  content: string;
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

function detectKind(text: string, userPrompt?: string): ArtifactKind {
  const prompt = (userPrompt ?? "").trim();
  const cmd = SLASH_CMD_RE.exec(prompt)?.[1]?.toLowerCase();
  if (cmd === "prep") return "brief";
  if (cmd === "recap") return "recap";
  if (cmd === "research") return "research";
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
  branchLabel?: string;
  streaming?: boolean;
}

/** Build an Artifact descriptor unconditionally (for manual "Open in panel" triggers). */
export function buildArtifactRecord(input: ExtractArtifactInput): AskArtifact {
  const trimmed = input.text.trim();
  const kind = detectKind(trimmed, input.userPrompt);
  const title = inferTitle(trimmed, kind, input.userPrompt);
  const wordCount = countWords(trimmed);
  return {
    id: `art-${input.messageId}`,
    messageId: input.messageId,
    title,
    kind,
    content: trimmed,
    sources: input.sources,
    wordCount,
    readMinutes: Math.max(1, Math.round(wordCount / 200)),
    branchLabel: input.branchLabel,
    streaming: input.streaming,
  };
}

/** Detect whether an agent reply qualifies as an inline structured Artifact (brief, recap, email, doc). */
export function extractMessageArtifact(input: ExtractArtifactInput): AskArtifact | null {
  const trimmed = input.text.trim();
  if (!trimmed) return null;
  if (input.streaming && trimmed.length < 220) return null;
  const prose = stripFencedCode(trimmed);
  const prompt = (input.userPrompt ?? "").trim();
  const hasSlashWorkflow = SLASH_CMD_RE.test(prompt);
  const hasEmailSubject = EMAIL_SUBJECT_RE.test(prose);
  const headings = prose.match(HEADING_RE) ?? [];

  const qualifies =
    (hasSlashWorkflow && (trimmed.length >= 160 || headings.length >= 1 || hasEmailSubject)) ||
    (hasEmailSubject && trimmed.length >= 180) ||
    (headings.length >= 2 && trimmed.length >= 360) ||
    (headings.length >= 1 && trimmed.length >= 650);

  if (!qualifies) return null;
  return buildArtifactRecord(input);
}

export interface ArtifactCardProps {
  artifact: AskArtifact;
  active?: boolean;
  compact?: boolean;
  onOpen: (triggerEl: HTMLButtonElement | null) => void;
  onCopy?: () => void;
  copied?: boolean;
}

export function ArtifactCard({
  artifact,
  active = false,
  compact = false,
  onOpen,
  onCopy,
  copied = false,
}: ArtifactCardProps) {
  const meta = KIND_META[artifact.kind];
  return (
    <div
      className={`${styles.card} ${active ? styles.cardActive : ""} ${compact ? styles.cardCompact : ""}`}
      data-testid="artifact-card"
      data-artifact-kind={artifact.kind}
    >
      <button
        type="button"
        className={styles.cardMain}
        aria-pressed={active}
        aria-label={`${active ? "Viewing" : "Open"} ${meta.label.toLowerCase()}: ${artifact.title}`}
        onClick={(e) => onOpen(e.currentTarget)}
      >
        <span className={styles.cardIcon} aria-hidden="true">
          <WebIcon name={meta.icon} size={compact ? 14 : 16} />
        </span>
        <span className={styles.cardCopy}>
          <span className={styles.cardTitle} title={artifact.title}>
            {artifact.title}
          </span>
          <span className={styles.cardMeta}>
            <span>{meta.label}</span>
            <span aria-hidden="true">·</span>
            <span>{artifact.wordCount} words</span>
            {!compact && (
              <>
                <span aria-hidden="true">·</span>
                <span>{artifact.readMinutes} min read</span>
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
      {onCopy && !compact && (
        <button
          type="button"
          className={styles.cardCopyBtn}
          aria-label={copied ? "Copied artifact" : `Copy ${artifact.title}`}
          title={copied ? "Copied" : "Copy Markdown"}
          onClick={onCopy}
        >
          <WebIcon name={copied ? "check" : "copy"} size={13} />
        </button>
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

  useEffect(() => {
    setCopied(false);
  }, [artifact.messageId, artifact.content]);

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
      await navigator.clipboard.writeText(openuiToMarkdown(artifact.content));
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
  }, [artifact.content, onCopyResult]);

  const handleDownload = useCallback(() => {
    if (typeof document === "undefined" || typeof URL === "undefined") return;
    const blob = new Blob([openuiToMarkdown(artifact.content)], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = artifactFilename(artifact.title);
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Defer revoking so Safari/WebKit download managers finish reading the Blob before cleanup.
    if (typeof window !== "undefined") {
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    } else {
      URL.revokeObjectURL(url);
    }
  }, [artifact.content, artifact.title]);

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
          <h2 id={headingId} className={styles.paneTitle} title={artifact.title}>
            {artifact.title}
          </h2>
          <p className={styles.paneSub}>
            {artifact.wordCount} words · {artifact.readMinutes} min read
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
            disabled={!artifact.content}
            aria-label={copied ? "Copied artifact" : "Copy artifact Markdown"}
            onClick={() => void handleCopy()}
          >
            <WebIcon name={copied ? "check" : "copy"} size={13} />
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
          <button
            type="button"
            className={styles.toolBtn}
            disabled={!artifact.content}
            aria-label="Download artifact as Markdown"
            onClick={handleDownload}
          >
            <WebIcon name="download" size={13} />
            <span>Download</span>
          </button>
          {onSaveToKnowledge && (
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
        {!artifact.content && artifact.streaming ? (
          <div className={styles.streamingPlaceholder} role="status">
            Generating response…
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
              {artifact.content}
            </ChatMarkdown>
          </div>
        ) : (
          <pre className={styles.sourcePre} data-testid="artifact-markdown-source">
            <code>{openuiToMarkdown(artifact.content)}</code>
          </pre>
        )}
      </div>
    </aside>
  );
}
