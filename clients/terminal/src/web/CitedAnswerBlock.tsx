"use client";
/** CitedAnswerBlock & CitedSourceDialog — Native Ask Tina chat rendering for source-cited
 *  Wiki Q&A answers (claims + clickable transcript/doc citation chips + audio verification
 *  dialog + Save-to-Wiki confirmation with staleness protection). */
import { useEffect, useRef, useState } from "react";
import { WebIcon } from "./Icons";
import { emitWebToast } from "./lucian/webToast";
import {
  applyCitedAnswerToWiki,
  fetchCitedAnswerState,
  formatCitedAnswerForCopy,
  type CitedAnswerData,
} from "./meetingKnowledgeClient";
import { invalidateDocLinkCaches, useOpenEntity } from "../ui-kit/docLinks";
import { meetingSourceClock as clock, type MeetingWikiCitation } from "../surfaces/meetingWikiSource";
import styles from "./meetingDetail.module.css";

export function CitedAnswerBlock({
  meetingId,
  answer,
  verified,
  showQuestion = false,
  highlight = false,
  busy = false,
  onDismiss,
  onInspectCitation,
  onAnswerUpdated,
  onRetry,
}: {
  meetingId: string;
  answer: CitedAnswerData;
  verified: boolean;
  showQuestion?: boolean;
  highlight?: boolean;
  busy?: boolean;
  onDismiss?: () => void;
  onInspectCitation: (answer: CitedAnswerData, citation: MeetingWikiCitation) => void;
  onAnswerUpdated: (updated: CitedAnswerData) => void;
  onRetry?: () => void;
}) {
  const openDoc = useOpenEntity();
  const [confirmSave, setConfirmSave] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [copied, setCopied] = useState(false);

  const outdated = !verified || answer.stale;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(formatCitedAnswerForCopy(answer));
      setCopied(true);
      emitWebToast("Đã sao chép câu trả lời kèm nguồn");
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const handleSaveWiki = async () => {
    if (saving || outdated) return;
    setSaving(true);
    setSaveError("");
    try {
      const applied = await applyCitedAnswerToWiki(meetingId, answer.id);
      invalidateDocLinkCaches();
      setConfirmSave(false);
      let nextAnswer: CitedAnswerData = {
        ...answer,
        saved_path: applied.path ?? answer.saved_path,
      };
      try {
        nextAnswer = await fetchCitedAnswerState(meetingId, answer.id);
      } catch {
        // Keep optimistic saved_path if immediate follow-up read fails
      }
      onAnswerUpdated(nextAnswer);
      emitWebToast({
        message: nextAnswer.saved_path
          ? `Đã lưu trang Wiki: ${nextAnswer.saved_path}`
          : "Đã lưu câu trả lời vào Wiki",
        tone: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Không lưu được vào Wiki.";
      setSaveError(msg);
      try {
        const refreshed = await fetchCitedAnswerState(meetingId, answer.id);
        onAnswerUpdated(refreshed);
      } catch {
        // keep current state
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <article
      id={`meeting-answer-${answer.id}`}
      data-testid="cited-answer-card"
      data-answer-id={answer.id}
      className={`${styles.citedCard} ${highlight ? styles.citedCardHighlight : ""}`}
    >
      <div className={styles.citedHeader}>
        <span
          className={outdated ? styles.citedBadgeStale : styles.citedBadgeVerified}
          role="status"
        >
          <WebIcon name={outdated ? "alertTriangle" : "shield"} size={11} />
          <span>
            {answer.stale
              ? "Nguồn đã thay đổi"
              : !verified
                ? "Đang kiểm tra nguồn…"
                : "Nguồn đã xác thực"}
          </span>
        </span>
        {onDismiss && (
          <button
            type="button"
            className={styles.citedDismissBtn}
            aria-label="Đóng thẻ trích dẫn"
            onClick={onDismiss}
          >
            <WebIcon name="close" size={12} />
          </button>
        )}
      </div>

      {showQuestion && <div className={styles.citedQuestion}>{answer.question}</div>}

      {answer.stale && (
        <p role="status" className={styles.citedWarnText}>
          Nguồn đã thay đổi — hãy hỏi lại trước khi dùng hoặc lưu vào Wiki.
        </p>
      )}

      {answer.coverage.bounded && (
        <p className={styles.citedMetaText}>
          Đã đối chiếu {answer.coverage.selected}/{answer.coverage.available} đoạn phù hợp; chưa kiểm tra toàn bộ nội dung.
        </p>
      )}

      {answer.claims.length === 0 ? (
        <p className={styles.citedEmptyText}>
          Chưa tìm thấy đủ bằng chứng để trả lời. Thử hỏi cụ thể hơn hoặc gắn thêm @tài liệu / @cuộc họp.
        </p>
      ) : (
        <div className={styles.citedClaims}>
          {answer.claims.map((claim, idx) => (
            <div key={idx} className={styles.citedClaim}>
              <p className={styles.citedClaimText}>{claim.text}</p>
              {claim.source_ids.length > 0 && (
                <div className={styles.citedChipRow}>
                  {claim.source_ids.map((sourceId) => {
                    const citation = answer.sources.find((s) => s.id === sourceId);
                    if (!citation) return null;
                    const label =
                      citation.kind === "transcript"
                        ? `${
                            citation.meeting_id && String(citation.meeting_id) !== meetingId
                              ? `${citation.meeting_title || "Cuộc họp khác"} · `
                              : ""
                          }${citation.speaker_name || "Transcript"} · ${clock(citation.start_ms)}`
                        : citation.path || "Tài liệu";
                    return (
                      <button
                        key={sourceId}
                        type="button"
                        className={styles.citeChip}
                        onClick={() => onInspectCitation(answer, citation)}
                      >
                        <WebIcon name={citation.kind === "transcript" ? "play" : "fileText"} size={10} />
                        <span>{label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {saveError && (
        <p role="alert" className={styles.citedErrorText}>
          {saveError}
        </p>
      )}

      <div className={styles.bubbleActions}>
        <button type="button" className={styles.bubbleActBtn} onClick={() => void handleCopy()}>
          <WebIcon name={copied ? "check" : "copy"} size={12} />
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>

        {answer.saved_path ? (
          <button
            type="button"
            className={styles.bubbleActBtn}
            onClick={() => openDoc({ path: answer.saved_path! })}
          >
            <WebIcon name="externalLink" size={12} />
            <span>Mở trang Wiki</span>
          </button>
        ) : (
          answer.claims.length > 0 && (
            <button
              type="button"
              className={styles.bubbleActBtn}
              disabled={saving || busy || outdated}
              onClick={() => setConfirmSave((v) => !v)}
            >
              <WebIcon name="fileText" size={12} />
              <span>{saving ? "Đang lưu…" : "Lưu vào Wiki"}</span>
            </button>
          )
        )}

        {onRetry && (
          <button
            type="button"
            className={styles.bubbleActBtn}
            aria-label="Hỏi lại với trích dẫn"
            disabled={busy || saving}
            onClick={onRetry}
          >
            <WebIcon name="refresh" size={12} />
            <span>Retry</span>
          </button>
        )}
      </div>

      {confirmSave && !answer.saved_path && (
        <div role="region" aria-label="Duyệt bản nháp Wiki" className={styles.citedConfirmBox}>
          <p>
            Bản nháp gồm câu hỏi, câu trả lời và toàn bộ nguồn trích dẫn ở trên. Khi xác nhận, TINA tạo một trang Wiki mới; tài liệu hiện có được giữ nguyên.
          </p>
          <div className={styles.citedConfirmActions}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={saving || outdated}
              onClick={() => void handleSaveWiki()}
            >
              {saving ? "Đang lưu…" : "Xác nhận lưu vào Wiki"}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={saving}
              onClick={() => setConfirmSave(false)}
            >
              Hủy
            </button>
          </div>
        </div>
      )}
    </article>
  );
}

export function CitedSourceDialog({
  meetingId,
  active,
  verified,
  verifying = false,
  onClose,
  onJumpToSegment,
}: {
  meetingId: string;
  active: { answer: CitedAnswerData; source: MeetingWikiCitation } | null;
  verified: boolean;
  verifying?: boolean;
  onClose: () => void;
  onJumpToSegment?: (segmentId: string) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openDoc = useOpenEntity();
  const [audioError, setAudioError] = useState(false);

  useEffect(() => {
    setAudioError(false);
    const node = dialogRef.current;
    if (!node) return;
    if (active) {
      if (!node.open) {
        if (typeof node.showModal === "function") node.showModal();
        else node.setAttribute("open", "");
      }
    } else if (node.open) {
      if (typeof node.close === "function") node.close();
      else node.removeAttribute("open");
    }
  }, [active]);

  const outdated = !verifying && (!verified || Boolean(active?.answer.stale));
  const src = active?.source;
  const sameMeetingSegment =
    src?.kind === "transcript" &&
    Boolean(src.segment_id) &&
    (!src.meeting_id || String(src.meeting_id) === meetingId);

  const closeModal = () => {
    const node = dialogRef.current;
    if (node?.open) {
      if (typeof node.close === "function") node.close();
      else node.removeAttribute("open");
    }
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) closeModal();
      }}
      aria-label="Nguồn trích dẫn"
      className={styles.sourceDialog}
    >
      {src && (
        <div className={styles.sourceDialogInner}>
          <div className={styles.sourceDialogHead}>
            <h3>Nguồn trích dẫn</h3>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="Đóng nguồn trích dẫn"
              onClick={closeModal}
            >
              <WebIcon name="close" size={14} />
            </button>
          </div>

          {verifying && (
            <p role="status" className={styles.citedMetaText}>
              Đang kiểm tra lại nguồn gốc…
            </p>
          )}

          {outdated && (
            <p role="alert" className={styles.citedWarnText}>
              Nguồn đã thay đổi hoặc chưa kiểm tra được. Đoạn dưới là bản được dùng khi trả lời.
            </p>
          )}

          <p className={styles.sourceDialogMeta}>
            {src.kind === "transcript"
              ? `${src.speaker_name || "Transcript"} · ${clock(src.start_ms)}${
                  src.revision != null ? ` · revision ${src.revision}` : ""
                }`
              : src.path}
          </p>

          <blockquote className={styles.sourceDialogQuote}>{src.quote}</blockquote>

          {!verifying && !outdated && src.kind === "transcript" && (
            src.audio_available && src.segment_id ? (
              <div className={styles.sourceDialogAudio}>
                <audio
                  key={`${src.meeting_id ?? meetingId}/${src.segment_id}`}
                  controls
                  preload="none"
                  aria-label="Nghe đoạn audio gốc"
                  onError={() => setAudioError(true)}
                  src={`/api/transcripts/by-id/${encodeURIComponent(
                    String(src.meeting_id ?? meetingId),
                  )}/segments/${encodeURIComponent(src.segment_id)}/audio`}
                />
                {audioError && (
                  <p role="status" className={styles.citedMetaText}>
                    Chưa phát được audio gốc. Bản ghi có thể không còn khả dụng.
                  </p>
                )}
              </div>
            ) : (
              <p className={styles.citedMetaText}>
                Đoạn này chưa có audio gốc để phát lại. Bạn vẫn có thể kiểm tra câu chữ và người nói ở trên.
              </p>
            )
          )}

          <div className={styles.sourceDialogFooter}>
            {sameMeetingSegment && onJumpToSegment && src.segment_id && (
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => {
                  const targetSeg = src.segment_id!;
                  closeModal();
                  onJumpToSegment(targetSeg);
                }}
              >
                <WebIcon name="play" size={12} />
                <span>Nhảy tới transcript</span>
              </button>
            )}
            {src.path && (
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => {
                  const docPath = src.path!;
                  closeModal();
                  openDoc({ path: docPath });
                }}
              >
                <WebIcon name="externalLink" size={12} />
                <span>Mở tài liệu nguồn</span>
              </button>
            )}
            <button type="button" className={styles.primaryBtn} onClick={closeModal}>
              Đóng
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
