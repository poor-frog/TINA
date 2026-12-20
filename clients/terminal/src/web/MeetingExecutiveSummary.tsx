"use client";
/** MeetingExecutiveSummary — Editorial brief section for MeetingDetailView Notes tab.
 *  Parses `- **Topic:** Description` lists into a scannable hairline `<dl>` brief (no raw
 *  Markdown syntax, no card-in-card chrome or decorative dots), falls back to `<Markdown>`
 *  for richer prose/headings/tables, supports collapsible long briefs, inline edit/save via
 *  `POST /api/meetings/{id}/annotate`, Save to Wiki, Copy, and Ask Tina rewrite. */
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  BookPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Ellipsis,
  Pencil,
  Play,
  RefreshCw,
  Sparkles,
  WandSparkles,
} from "lucide-react";
import { Markdown } from "../ui-kit/Markdown";
import { saveReplyToKnowledge } from "./chatComposerUtils";
import { emitWebToast } from "./lucian/webToast";
import { readApiFailure } from "../surfaces/apiClient";
import { presentMeetingActionFailure } from "../surfaces/meeting";
import styles from "./meetingDetail.module.css";

export const MAX_SUMMARY_CHARS = 6000;
const COLLAPSED_TOPIC_LIMIT = 5;
const COLLAPSED_MARKDOWN_CHARS = 900;

export interface ExecutiveSummaryTopic {
  topic?: string;
  body: string;
}

export type ParsedExecutiveSummary =
  | { kind: "topics"; lead?: string; items: ExecutiveSummaryTopic[] }
  | { kind: "markdown"; markdown: string };

const COMPLEX_MARKDOWN_RE = /(^|\n)\s*(#{1,6}\s|```|\|[^\n]+\||\s{2,}[-*•]\s)|\[[^\]]+\]\([^)]+\)/;
const BULLET_LINE_RE = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;
const BOLD_TOPIC_RE = /^\*\*([^*]{1,80}?)(?::|\s*—|\s*-)?\*\*\s*(?:[:—–-]\s*)?([\s\S]*)$/;

/** Parse raw summary text into structured topic rows when formatted as a flat bullet list,
 *  or keep as Markdown when headings/tables/code/nested lists/links are present. */
export function parseExecutiveSummary(raw: string): ParsedExecutiveSummary {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: "markdown", markdown: "" };
  if (COMPLEX_MARKDOWN_RE.test(trimmed)) {
    return { kind: "markdown", markdown: trimmed };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return { kind: "markdown", markdown: "" };

  let lead: string | undefined;
  let startIndex = 0;
  if (lines.length >= 2 && !BULLET_LINE_RE.test(lines[0]) && BULLET_LINE_RE.test(lines[1])) {
    lead = lines[0].replace(/^\*\*(.+)\*\*$/, "$1").trim();
    startIndex = 1;
  }

  const items: ExecutiveSummaryTopic[] = [];
  for (let i = startIndex; i < lines.length; i++) {
    const bulletMatch = BULLET_LINE_RE.exec(lines[i]);
    if (!bulletMatch) {
      return { kind: "markdown", markdown: trimmed };
    }
    const content = bulletMatch[1].trim();
    if (!content) continue;
    const boldMatch = BOLD_TOPIC_RE.exec(content);
    if (boldMatch) {
      const topic = boldMatch[1].replace(/[:—–-]+\s*$/, "").trim();
      const body = boldMatch[2].trim();
      if (topic && body) {
        items.push({ topic, body });
        continue;
      }
      if (topic) {
        items.push({ body: topic });
        continue;
      }
    }
    items.push({ body: content });
  }

  if (items.length === 0) return { kind: "markdown", markdown: trimmed };
  return { kind: "topics", lead, items };
}

/** Render light inline markdown (`**bold**` and `` `code` ``) inside topic body text without raw tokens. */
function renderInlineText(text: string): ReactNode {
  const tokens = text.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
  return tokens.map((part, idx) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={idx}>{part.slice(2, -2)}</strong>;
    }
    if (part.startsWith("`") && part.endsWith("`") && part.length > 2) {
      return (
        <code key={idx} className={styles.summaryInlineCode}>
          {part.slice(1, -1)}
        </code>
      );
    }
    return <Fragment key={idx}>{part}</Fragment>;
  });
}

export interface SummaryCitationItem {
  title?: string;
  text: string;
  segmentId?: string;
  time?: string;
}

export function MeetingExecutiveSummary({
  meetingId,
  meetingTitle,
  summaryText,
  citations,
  phase,
  isLive,
  meetingsOnly,
  canEdit,
  canRegenerate = true,
  processingBusy,
  manuallyEdited = false,
  confirmRegenerateRequestSeq = 0,
  meetingTypeGuidance,
  onGenerateAiNotes,
  onAskRewrite,
  onSummarySaved,
  onSeekSegment,
}: {
  meetingId: string;
  meetingTitle: string;
  summaryText: string;
  citations?: SummaryCitationItem[];
  phase: "prep" | "live" | "post";
  isLive: boolean;
  meetingsOnly: boolean;
  canEdit: boolean;
  canRegenerate?: boolean;
  processingBusy: boolean;
  manuallyEdited?: boolean;
  confirmRegenerateRequestSeq?: number;
  meetingTypeGuidance?: string;
  onGenerateAiNotes: () => void;
  onAskRewrite: (prompt: string) => void;
  onSummarySaved: (nextSummary: string) => void;
  onSeekSegment?: (segmentId: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [saveEditBusy, setSaveEditBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const [savingWiki, setSavingWiki] = useState(false);
  const [savedWiki, setSavedWiki] = useState(false);
  const [summaryMenuOpen, setSummaryMenuOpen] = useState(false);
  const [confirmRegenerate, setConfirmRegenerate] = useState(false);
  const savingWikiRef = useRef(false);
  const mountedRef = useRef(true);
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;
  const editAbortRef = useRef<AbortController | null>(null);
  const wikiTimerRef = useRef<number | null>(null);
  const summaryMenuRef = useRef<HTMLDivElement | null>(null);
  const summaryMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastConfirmSeqRef = useRef(confirmRegenerateRequestSeq);
  const errorId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      editAbortRef.current?.abort();
      editAbortRef.current = null;
      if (wikiTimerRef.current !== null) window.clearTimeout(wikiTimerRef.current);
    };
  }, []);

  useEffect(() => {
    editAbortRef.current?.abort();
    editAbortRef.current = null;
    savingWikiRef.current = false;
    setEditing(false);
    setEditError("");
    setSaveEditBusy(false);
    setSavingWiki(false);
    setExpanded(false);
    setSavedWiki(false);
    setSummaryMenuOpen(false);
    setConfirmRegenerate(false);
  }, [meetingId]);

  useEffect(() => {
    if (processingBusy || editing) {
      setSummaryMenuOpen(false);
      setConfirmRegenerate(false);
    }
  }, [processingBusy, editing]);

  useEffect(() => {
    if (!manuallyEdited) setConfirmRegenerate(false);
  }, [manuallyEdited]);

  useEffect(() => {
    if (confirmRegenerateRequestSeq !== lastConfirmSeqRef.current) {
      lastConfirmSeqRef.current = confirmRegenerateRequestSeq;
      if (manuallyEdited && !processingBusy && !editing) {
        setConfirmRegenerate(true);
      }
    }
  }, [confirmRegenerateRequestSeq, manuallyEdited, processingBusy, editing]);

  useEffect(() => {
    if (!summaryMenuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (summaryMenuRef.current && !summaryMenuRef.current.contains(event.target as Node)) {
        setSummaryMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setSummaryMenuOpen(false);
        summaryMenuBtnRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [summaryMenuOpen]);

  const parsed = useMemo(() => parseExecutiveSummary(summaryText), [summaryText]);
  const isLongTopics = parsed.kind === "topics" && parsed.items.length > COLLAPSED_TOPIC_LIMIT;
  const isLongMarkdown = parsed.kind === "markdown" && summaryText.length > COLLAPSED_MARKDOWN_CHARS;
  const hiddenTopicCount =
    parsed.kind === "topics" ? Math.max(0, parsed.items.length - COLLAPSED_TOPIC_LIMIT) : 0;

  const handleSaveWiki = async () => {
    if (!summaryText.trim() || savingWikiRef.current) return;
    const targetMeetingId = meetingId;
    savingWikiRef.current = true;
    setSavingWiki(true);
    try {
      const { path } = await saveReplyToKnowledge({
        replyText: summaryText,
        titleHint: `${meetingTitle} - Executive Summary`,
      });
      if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      setSavedWiki(true);
      emitWebToast({ message: `Saved summary to Knowledge: ${path}`, tone: "success" });
      if (wikiTimerRef.current !== null) window.clearTimeout(wikiTimerRef.current);
      wikiTimerRef.current = window.setTimeout(() => {
        wikiTimerRef.current = null;
        if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId) setSavedWiki(false);
      }, 2200);
    } catch (err) {
      if (!mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      emitWebToast({
        message: err instanceof Error ? err.message : "Could not save summary to Knowledge.",
        tone: "error",
      });
    } finally {
      if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId) {
        savingWikiRef.current = false;
        setSavingWiki(false);
      }
    }
  };

  const openEditor = () => {
    setSummaryMenuOpen(false);
    setConfirmRegenerate(false);
    setEditDraft(summaryText);
    setEditError("");
    setEditing(true);
  };

  const handleRegenerateClick = () => {
    setSummaryMenuOpen(false);
    if (processingBusy) return;
    if (manuallyEdited) {
      setConfirmRegenerate(true);
      return;
    }
    onGenerateAiNotes();
  };

  const submitEdit = async () => {
    if (saveEditBusy || editAbortRef.current) return;
    const trimmed = editDraft.trim();
    if (!trimmed && summaryText.trim()) {
      setEditError("Summary cannot be empty. Edit the text or click Cancel.");
      return;
    }
    if (trimmed.length > MAX_SUMMARY_CHARS) {
      setEditError(`Summary cannot exceed ${MAX_SUMMARY_CHARS} characters.`);
      return;
    }
    const targetMeetingId = meetingId;
    const controller = new AbortController();
    editAbortRef.current = controller;
    setSaveEditBusy(true);
    setEditError("");
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(targetMeetingId)}/annotate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ summary: trimmed }),
        signal: controller.signal,
      });
      if (!res.ok) throw await readApiFailure(res);
      if (controller.signal.aborted || !mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      onSummarySaved(trimmed);
      setEditing(false);
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      const failureMessage = presentMeetingActionFailure(err);
      setEditError(failureMessage);
      emitWebToast({ message: failureMessage, tone: "error" });
    } finally {
      if (editAbortRef.current === controller) {
        editAbortRef.current = null;
        if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId) setSaveEditBusy(false);
      }
    }
  };

  const normalizeCitationText = (raw: string) =>
    raw
      .replace(/\*\*/g, "")
      .replace(/`/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();

  const normalizedCitations = useMemo(() => {
    const list: Array<{ norm: string; cite: SummaryCitationItem }> = [];
    const seen = new Set<string>();
    for (const c of citations ?? []) {
      if (!c.segmentId || !c.text.trim()) continue;
      const norm = normalizeCitationText(c.text);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      list.push({ norm, cite: c });
    }
    return list;
  }, [citations]);

  const citationForTopic = (item: ExecutiveSummaryTopic): SummaryCitationItem | undefined => {
    if (!onSeekSegment || normalizedCitations.length === 0) return undefined;
    const candidates = [normalizeCitationText(item.body)];
    if (item.topic) {
      candidates.push(normalizeCitationText(`${item.topic}: ${item.body}`));
      candidates.push(normalizeCitationText(`${item.topic} ${item.body}`));
    }
    // 1. Exact normalized match first.
    for (const cand of candidates) {
      if (!cand) continue;
      const exact = normalizedCitations.find((entry) => entry.norm === cand);
      if (exact) return exact.cite;
    }
    // 2. Prefix match handles long claims whose persisted metadata text was capped for 16KB safety.
    for (const cand of candidates) {
      if (!cand) continue;
      const prefix = normalizedCitations.find(
        (entry) =>
          (entry.norm.length >= 24 && cand.startsWith(entry.norm)) ||
          (cand.length >= 24 && entry.norm.startsWith(cand)),
      );
      if (prefix) return prefix.cite;
    }
    return undefined;
  };

  const markdownStripCitations = useMemo(() => {
    if (parsed.kind !== "markdown" || normalizedCitations.length === 0) return [];
    const normMd = normalizeCitationText(
      parsed.markdown
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/^#{1,6}\s+/gm, "")
        .replace(/^[-*•]\s+/gm, ""),
    );
    const matched: SummaryCitationItem[] = [];
    const seenStrip = new Set<string>();
    for (const { norm, cite } of normalizedCitations) {
      const titleNorm = cite.title ? normalizeCitationText(cite.title) : "";
      const prefix = norm.length >= 24 ? norm.slice(0, 24) : norm;
      const appearsInSummary =
        (norm && normMd.includes(norm)) ||
        (prefix.length >= 16 && normMd.includes(prefix)) ||
        (titleNorm.length >= 3 && normMd.includes(titleNorm));
      if (!appearsInSummary) continue;
      const stripKey = `${cite.segmentId}:${titleNorm}`;
      if (seenStrip.has(stripKey)) continue;
      seenStrip.add(stripKey);
      matched.push(cite);
    }
    return matched;
  }, [normalizedCitations, parsed]);

  const visibleTopics =
    parsed.kind === "topics"
      ? expanded
        ? parsed.items
        : parsed.items.slice(0, COLLAPSED_TOPIC_LIMIT)
      : [];
  const useDefinitionList =
    parsed.kind === "topics" && parsed.items.every((item) => Boolean(item.topic));

  return (
    <section className={styles.summarySection} aria-label="AI Executive Summary">
      <div className={styles.summaryHead}>
        <h2 className={styles.summaryTitle}>AI Executive Summary</h2>

        <div className={styles.summaryActions}>
          {summaryText && !editing && (
            <>
              {canEdit && (
                <button
                  type="button"
                  className={styles.summaryActBtn}
                  disabled={processingBusy}
                  onClick={openEditor}
                >
                  <Pencil size={13} strokeWidth={1.65} aria-hidden="true" />
                  <span>Edit</span>
                </button>
              )}
              {phase === "post" && canEdit && canRegenerate && !meetingsOnly && (
                <button
                  type="button"
                  className={styles.summaryActBtn}
                  disabled={processingBusy}
                  title="Regenerate grounded summary, chapters, decisions, and action items from the transcript"
                  onClick={handleRegenerateClick}
                >
                  <RefreshCw
                    size={13}
                    strokeWidth={1.65}
                    className={processingBusy ? styles.iconSpin : undefined}
                    aria-hidden="true"
                  />
                  <span>{processingBusy ? "Regenerating…" : "Regenerate"}</span>
                </button>
              )}
              {!meetingsOnly && (
                <div className={styles.menuWrap} ref={summaryMenuRef}>
                  <button
                    ref={summaryMenuBtnRef}
                    type="button"
                    className={`${styles.summaryActBtn} ${styles.summaryMoreBtn}`}
                    aria-label="More summary actions"
                    aria-haspopup="menu"
                    aria-expanded={summaryMenuOpen}
                    title="More summary actions"
                    disabled={processingBusy}
                    onClick={() => setSummaryMenuOpen((v) => !v)}
                  >
                    <Ellipsis size={14} strokeWidth={1.65} aria-hidden="true" />
                  </button>
                  {summaryMenuOpen && (
                    <div
                      className={`${styles.menuPop} ${styles.summaryMenuPop}`}
                      role="menu"
                      aria-label="More summary actions"
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuItem}
                        disabled={processingBusy}
                        onClick={() => {
                          setSummaryMenuOpen(false);
                          onAskRewrite(
                            `Rewrite the executive summary for this meeting in the meeting's primary language (or clear, concise English if mixed) with structured topics (- **Topic:** summary), key decisions, and next steps.${meetingTypeGuidance ? ` ${meetingTypeGuidance}` : ""}`,
                          );
                        }}
                      >
                        <WandSparkles size={14} strokeWidth={1.65} aria-hidden="true" />
                        <span>Rewrite with Ask Tina</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuItem}
                        disabled={savingWiki || processingBusy}
                        onClick={() => {
                          setSummaryMenuOpen(false);
                          void handleSaveWiki();
                        }}
                      >
                        {savedWiki ? (
                          <Check size={14} strokeWidth={1.65} aria-hidden="true" />
                        ) : (
                          <BookPlus size={14} strokeWidth={1.65} aria-hidden="true" />
                        )}
                        <span>{savingWiki ? "Saving…" : savedWiki ? "Saved to Wiki" : "Save to Wiki"}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          {phase === "post" && canEdit && canRegenerate && !meetingsOnly && !summaryText && !editing && (
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={processingBusy}
              onClick={onGenerateAiNotes}
            >
              <Sparkles size={13} strokeWidth={1.65} aria-hidden="true" />
              <span>{processingBusy ? "Generating…" : "Generate AI notes"}</span>
            </button>
          )}
        </div>
      </div>

      {processingBusy && !editing && (
        <div className={styles.summaryRegenStatus} role="status" aria-live="polite">
          <span className={styles.summaryRegenDot} aria-hidden="true" />
          <span>Regenerating grounded summary, chapters, decisions, and action items…</span>
        </div>
      )}

      {confirmRegenerate && manuallyEdited && !editing && !processingBusy && (
        <div className={styles.summaryConfirmBar} role="region" aria-label="Confirm summary regeneration">
          <p className={styles.summaryConfirmText}>
            You edited this summary manually. Regenerating will replace it with a fresh AI recap from the transcript.
          </p>
          <div className={styles.summaryConfirmActions}>
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => {
                setConfirmRegenerate(false);
                onGenerateAiNotes();
              }}
            >
              Replace summary
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => setConfirmRegenerate(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {editing ? (
        <div className={styles.summaryEditWrap}>
          <textarea
            aria-label="Edit AI Executive Summary"
            aria-invalid={editError ? "true" : undefined}
            aria-describedby={editError ? errorId : undefined}
            className={`${styles.summaryEditArea} ${editError ? styles.fieldInvalid : ""}`}
            rows={6}
            maxLength={MAX_SUMMARY_CHARS}
            value={editDraft}
            disabled={saveEditBusy}
            placeholder="- **Topic:** Key takeaway"
            onChange={(e) => {
              setEditDraft(e.target.value);
              if (editError) setEditError("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !saveEditBusy) {
                e.preventDefault();
                setEditing(false);
                setEditError("");
              } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !saveEditBusy) {
                e.preventDefault();
                void submitEdit();
              }
            }}
          />
          <div className={styles.summaryEditFoot}>
            <span className={styles.summaryCharCount}>
              {editDraft.length}/{MAX_SUMMARY_CHARS}
            </span>
            <div className={styles.summaryEditBtns}>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={saveEditBusy}
                onClick={() => {
                  setEditing(false);
                  setEditError("");
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={saveEditBusy}
                onClick={() => void submitEdit()}
              >
                {saveEditBusy ? "Saving…" : "Save summary"}
              </button>
            </div>
          </div>
          <p id={errorId} role="alert" className={styles.fieldErrorSlot}>
            {editError}
          </p>
        </div>
      ) : summaryText ? (
        parsed.kind === "topics" ? (
          <div
            className={`${styles.summaryBriefBody} ${processingBusy ? styles.summaryBriefBusy : ""}`}
            aria-busy={processingBusy || undefined}
          >
            {parsed.lead && <p className={styles.summaryLead}>{renderInlineText(parsed.lead)}</p>}
            {useDefinitionList ? (
              <dl className={styles.summaryTopicList}>
                {visibleTopics.map((item, idx) => {
                  const cite = citationForTopic(item);
                  return (
                    <div key={idx} className={styles.summaryTopicRow}>
                      <dt className={styles.summaryTopicTitle}>{item.topic}</dt>
                      <dd className={styles.summaryTopicBody}>
                        <span>{renderInlineText(item.body)}</span>
                        {cite?.segmentId && onSeekSegment && (
                          <button
                            type="button"
                            className={styles.summaryCiteBtn}
                            aria-label={`Jump to source at ${cite.time || "transcript"}`}
                            onClick={() => onSeekSegment(cite.segmentId!)}
                          >
                            <Play size={9} strokeWidth={1.75} aria-hidden="true" />
                            <span>{cite.time || "Jump"}</span>
                          </button>
                        )}
                      </dd>
                    </div>
                  );
                })}
              </dl>
            ) : (
              <ul className={styles.summaryPlainList}>
                {visibleTopics.map((item, idx) => {
                  const cite = citationForTopic(item);
                  return (
                    <li key={idx} className={styles.summaryPlainItem}>
                      {item.topic && <strong className={styles.summaryInlineTopic}>{item.topic}: </strong>}
                      {renderInlineText(item.body)}
                      {cite?.segmentId && onSeekSegment && (
                        <button
                          type="button"
                          className={styles.summaryCiteBtn}
                          aria-label={`Jump to source at ${cite.time || "transcript"}`}
                          onClick={() => onSeekSegment(cite.segmentId!)}
                        >
                          <Play size={9} strokeWidth={1.75} aria-hidden="true" />
                          <span>{cite.time || "Jump"}</span>
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {isLongTopics && (
              <button
                type="button"
                className={styles.summaryExpandBtn}
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                <span>
                  {expanded
                    ? "Show less"
                    : `Show ${hiddenTopicCount} more ${hiddenTopicCount === 1 ? "topic" : "topics"}`}
                </span>
                {expanded ? (
                  <ChevronUp size={12} strokeWidth={1.65} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} strokeWidth={1.65} aria-hidden="true" />
                )}
              </button>
            )}
          </div>
        ) : (
          <div
            className={`${styles.summaryBriefBody} ${processingBusy ? styles.summaryBriefBusy : ""}`}
            aria-busy={processingBusy || undefined}
          >
            <div
              className={`${styles.summaryMarkdown} ${
                isLongMarkdown && !expanded ? styles.summaryMarkdownCollapsed : ""
              }`}
            >
              <Markdown>{parsed.markdown}</Markdown>
            </div>
            {isLongMarkdown && (
              <button
                type="button"
                className={styles.summaryExpandBtn}
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                <span>{expanded ? "Show less" : "Show full summary"}</span>
                {expanded ? (
                  <ChevronUp size={12} strokeWidth={1.65} aria-hidden="true" />
                ) : (
                  <ChevronDown size={12} strokeWidth={1.65} aria-hidden="true" />
                )}
              </button>
            )}
            {onSeekSegment && markdownStripCitations.length > 0 && (
              <div className={styles.summaryCitationStrip} aria-label="Summary source timestamps">
                <span className={styles.summaryCitationLabel}>Sources:</span>
                {markdownStripCitations.map((cite, idx) => (
                  <button
                    key={`${cite.segmentId}-${idx}`}
                    type="button"
                    className={styles.summaryCiteBtn}
                    aria-label={`Jump to source${cite.title ? ` (${cite.title})` : ""} at ${cite.time || "transcript"}`}
                    onClick={() => onSeekSegment(cite.segmentId!)}
                  >
                    <Play size={9} strokeWidth={1.75} aria-hidden="true" />
                    <span>{cite.title ? `${cite.time || "Jump"} · ${cite.title}` : cite.time || "Jump"}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )
      ) : (
        <div className={styles.summaryEmpty}>
          <p>
            {isLive
              ? "Summary updates once enough transcript segments are captured or Live Assist is enabled."
              : "No executive summary has been saved for this meeting yet."}
          </p>
          {!meetingsOnly && (
            <div>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() =>
                  onAskRewrite(
                    "Write a concise executive summary of this meeting including main topics and key decisions.",
                  )
                }
              >
                Summarize with Ask Tina
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
