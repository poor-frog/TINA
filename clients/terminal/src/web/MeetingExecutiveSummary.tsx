"use client";
/** MeetingExecutiveSummary — Editorial Executive Brief card for MeetingDetailView Notes tab.
 *  Parses `- **Topic:** Description` lists into clean scannable topic rows (eliminating raw
 *  Markdown syntax), falls back to `<Markdown>` for richer prose/headings/tables, supports
 *  collapsible long summaries, inline edit/save via `POST /api/meetings/{id}/annotate`,
 *  one-click Save to Knowledge, Copy, and Ask Tina Vietnamese rewrite. */
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { WebIcon } from "./Icons";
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

const COMPLEX_MARKDOWN_RE = /(^|\n)\s*(#{1,6}\s|```|\|[^\n]+\||\s{2,}[-*•]\s)/;
const BULLET_LINE_RE = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;
const BOLD_TOPIC_RE = /^\*\*([^*]{1,80}?)(?::|\s*—|\s*-)?\*\*\s*(?:[:—–-]\s*)?([\s\S]*)$/;

/** Parse raw summary text into structured topic rows when formatted as a flat bullet list,
 *  or keep as Markdown when headings/tables/code/nested lists are present. */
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

export function MeetingExecutiveSummary({
  meetingId,
  meetingTitle,
  summaryText,
  phase,
  isLive,
  meetingsOnly,
  canEdit,
  processingBusy,
  onGenerateAiNotes,
  onAskRewrite,
  onSummarySaved,
}: {
  meetingId: string;
  meetingTitle: string;
  summaryText: string;
  phase: "prep" | "live" | "post";
  isLive: boolean;
  meetingsOnly: boolean;
  canEdit: boolean;
  processingBusy: boolean;
  onGenerateAiNotes: () => void;
  onAskRewrite: (prompt: string) => void;
  onSummarySaved: (nextSummary: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState("");
  const [saveEditBusy, setSaveEditBusy] = useState(false);
  const [editError, setEditError] = useState("");
  const [savingWiki, setSavingWiki] = useState(false);
  const [savedWiki, setSavedWiki] = useState(false);
  const savingWikiRef = useRef(false);

  useEffect(() => {
    setEditing(false);
    setEditError("");
    setExpanded(false);
    setSavedWiki(false);
  }, [meetingId]);

  const parsed = useMemo(() => parseExecutiveSummary(summaryText), [summaryText]);
  const topicCount = parsed.kind === "topics" ? parsed.items.length : 0;
  const isLongTopics = parsed.kind === "topics" && parsed.items.length > COLLAPSED_TOPIC_LIMIT;
  const isLongMarkdown = parsed.kind === "markdown" && summaryText.length > COLLAPSED_MARKDOWN_CHARS;

  const handleCopy = async () => {
    if (!summaryText) return;
    try {
      await navigator.clipboard.writeText(summaryText);
      setCopied(true);
      emitWebToast("Đã sao chép Executive Summary");
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const handleSaveWiki = async () => {
    if (!summaryText.trim() || savingWikiRef.current) return;
    savingWikiRef.current = true;
    setSavingWiki(true);
    try {
      const { path } = await saveReplyToKnowledge({
        replyText: summaryText,
        titleHint: `${meetingTitle} — Executive Summary`,
      });
      setSavedWiki(true);
      emitWebToast({ message: `Đã lưu tóm tắt vào Knowledge: ${path}`, tone: "success" });
      window.setTimeout(() => setSavedWiki(false), 2200);
    } catch (err) {
      emitWebToast({
        message: err instanceof Error ? err.message : "Chưa lưu được tóm tắt vào Knowledge.",
        tone: "error",
      });
    } finally {
      savingWikiRef.current = false;
      setSavingWiki(false);
    }
  };

  const openEditor = () => {
    setEditDraft(summaryText);
    setEditError("");
    setEditing(true);
  };

  const submitEdit = async () => {
    if (saveEditBusy) return;
    const trimmed = editDraft.trim();
    if (trimmed.length > MAX_SUMMARY_CHARS) {
      setEditError(`Nội dung tóm tắt tối đa ${MAX_SUMMARY_CHARS} ký tự.`);
      return;
    }
    setSaveEditBusy(true);
    setEditError("");
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(meetingId)}/annotate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ summary: trimmed }),
      });
      if (!res.ok) throw await readApiFailure(res);
      onSummarySaved(trimmed);
      setEditing(false);
      emitWebToast({ message: "Đã lưu chỉnh sửa tóm tắt cuộc họp", tone: "success" });
    } catch (err) {
      setEditError(presentMeetingActionFailure(err));
    } finally {
      setSaveEditBusy(false);
    }
  };

  const visibleTopics =
    parsed.kind === "topics"
      ? expanded
        ? parsed.items
        : parsed.items.slice(0, COLLAPSED_TOPIC_LIMIT)
      : [];

  return (
    <section className={styles.summaryCard} aria-label="AI Executive Summary">
      <div className={styles.summaryHead}>
        <div className={styles.summaryHeadLeft}>
          <span className={styles.summaryLabel}>
            <WebIcon name="sparkleSmall" size={15} />
            <span>AI Executive Summary</span>
          </span>
          {topicCount > 0 && !editing && (
            <span className={styles.summaryCountPill}>{topicCount} chủ đề</span>
          )}
        </div>

        <div className={styles.summaryActions}>
          {summaryText && !editing && (
            <>
              <button
                type="button"
                className={styles.summaryActBtn}
                onClick={() => void handleCopy()}
              >
                <WebIcon name={copied ? "check" : "copy"} size={12} />
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
              {canEdit && (
                <button
                  type="button"
                  className={styles.summaryActBtn}
                  onClick={openEditor}
                >
                  <WebIcon name="edit" size={12} />
                  <span>Sửa</span>
                </button>
              )}
              {!meetingsOnly && (
                <button
                  type="button"
                  className={styles.summaryActBtn}
                  disabled={savingWiki}
                  onClick={() => void handleSaveWiki()}
                >
                  <WebIcon name={savedWiki ? "check" : "fileText"} size={12} />
                  <span>{savingWiki ? "Đang lưu…" : savedWiki ? "Đã lưu" : "Lưu Wiki"}</span>
                </button>
              )}
              {!meetingsOnly && (
                <button
                  type="button"
                  className={styles.summaryActBtn}
                  title="Nhờ Ask Tina viết lại tóm tắt súc tích bằng tiếng Việt"
                  onClick={() =>
                    onAskRewrite(
                      "Hãy viết lại bản tóm tắt điều hành (Executive Summary) cho cuộc họp này bằng tiếng Việt súc tích, chia rõ từng chủ đề chính (- **Chủ đề:** Nội dung), các quyết định đã chốt và bước tiếp theo.",
                    )
                  }
                >
                  <WebIcon name="refresh" size={12} />
                  <span>Viết lại</span>
                </button>
              )}
            </>
          )}
          {phase === "post" && !summaryText && !editing && (
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={processingBusy}
              onClick={onGenerateAiNotes}
            >
              <span>{processingBusy ? "Generating…" : "Generate AI notes"}</span>
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <div className={styles.summaryEditWrap}>
          <textarea
            aria-label="Chỉnh sửa AI Executive Summary"
            className={styles.summaryEditArea}
            rows={6}
            maxLength={MAX_SUMMARY_CHARS}
            value={editDraft}
            disabled={saveEditBusy}
            placeholder="- **Chủ đề:** Nội dung tóm tắt…"
            onChange={(e) => setEditDraft(e.target.value)}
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
                Hủy
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={saveEditBusy}
                onClick={() => void submitEdit()}
              >
                {saveEditBusy ? "Đang lưu…" : "Lưu thay đổi"}
              </button>
            </div>
          </div>
          {editError && (
            <p role="alert" className={styles.citedErrorText}>
              {editError}
            </p>
          )}
        </div>
      ) : summaryText ? (
        parsed.kind === "topics" ? (
          <div className={styles.summaryBriefBody}>
            {parsed.lead && <p className={styles.summaryLead}>{renderInlineText(parsed.lead)}</p>}
            <ul className={styles.summaryTopicList}>
              {visibleTopics.map((item, idx) => (
                <li key={idx} className={styles.summaryTopicRow}>
                  <span className={styles.summaryTopicDot} aria-hidden="true" />
                  <div className={styles.summaryTopicContent}>
                    {item.topic && <span className={styles.summaryTopicTitle}>{item.topic}</span>}
                    <p className={styles.summaryTopicBody}>{renderInlineText(item.body)}</p>
                  </div>
                </li>
              ))}
            </ul>
            {isLongTopics && (
              <button
                type="button"
                className={styles.summaryExpandBtn}
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                <span>
                  {expanded
                    ? "Thu gọn"
                    : `Xem thêm ${parsed.items.length - COLLAPSED_TOPIC_LIMIT} chủ đề`}
                </span>
                <WebIcon name={expanded ? "chevronDown" : "chevronRight"} size={12} />
              </button>
            )}
          </div>
        ) : (
          <div className={styles.summaryBriefBody}>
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
                <span>{expanded ? "Thu gọn" : "Xem đầy đủ"}</span>
                <WebIcon name={expanded ? "chevronDown" : "chevronRight"} size={12} />
              </button>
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
                    "Hãy viết bản tóm tắt điều hành (Executive Summary) cho cuộc họp này gồm các chủ đề chính, quyết định đã chốt và việc cần làm.",
                  )
                }
              >
                <WebIcon name="sparkleSmall" size={14} />
                <span>Summarize with Ask Tina</span>
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
