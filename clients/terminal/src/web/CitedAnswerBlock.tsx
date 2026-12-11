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
  retryLabel,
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
  retryLabel?: string;
}) {
  const openDoc = useOpenEntity();
  const [confirmSave, setConfirmSave] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [copied, setCopied] = useState(false);
  const saveAbortRef = useRef<AbortController | null>(null);

  const outdated = !verified || answer.stale;

  useEffect(() => {
    setConfirmSave(false);
    setSaveError("");
    setCopied(false);
    return () => {
      saveAbortRef.current?.abort();
      saveAbortRef.current = null;
    };
  }, [meetingId, answer.id]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(formatCitedAnswerForCopy(answer));
      setCopied(true);
      emitWebToast("Copied cited answer with sources");
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore clipboard error */
    }
  };

  const handleSaveWiki = async () => {
    if (saving || outdated) return;
    saveAbortRef.current?.abort();
    const controller = new AbortController();
    saveAbortRef.current = controller;
    setSaving(true);
    setSaveError("");
    try {
      const applied = await applyCitedAnswerToWiki(meetingId, answer.id, controller.signal);
      if (controller.signal.aborted) return;
      invalidateDocLinkCaches();
      setConfirmSave(false);
      let nextAnswer: CitedAnswerData = {
        ...answer,
        saved_path: applied.path ?? answer.saved_path,
      };
      try {
        nextAnswer = await fetchCitedAnswerState(meetingId, answer.id, controller.signal);
      } catch {
        // Keep optimistic saved_path if immediate follow-up read fails
      }
      if (controller.signal.aborted) return;
      onAnswerUpdated(nextAnswer);
      emitWebToast({
        message: nextAnswer.saved_path
          ? `Saved Wiki page: ${nextAnswer.saved_path}`
          : "Saved cited answer to Wiki",
        tone: "success",
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      const msg = err instanceof Error ? err.message : "Could not save to Wiki.";
      setSaveError(msg);
      try {
        const refreshed = await fetchCitedAnswerState(meetingId, answer.id, controller.signal);
        if (!controller.signal.aborted) onAnswerUpdated(refreshed);
      } catch {
        // keep current state
      }
    } finally {
      if (saveAbortRef.current === controller) {
        saveAbortRef.current = null;
        setSaving(false);
      }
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
              ? "Sources changed"
              : !verified
                ? "Verifying sources…"
                : "Verified sources"}
          </span>
        </span>
        {onDismiss && (
          <button
            type="button"
            className={styles.citedDismissBtn}
            aria-label="Dismiss cited answer"
            onClick={onDismiss}
          >
            <WebIcon name="close" size={12} />
          </button>
        )}
      </div>

      {showQuestion && <div className={styles.citedQuestion}>{answer.question}</div>}

      {answer.stale && (
        <p role="status" className={styles.citedWarnText}>
          Sources changed. Ask again before relying on this answer or saving it to Wiki.
        </p>
      )}

      {answer.coverage.bounded && (
        <p className={styles.citedMetaText}>
          Checked {answer.coverage.selected}/{answer.coverage.available} matching segments; full meeting not scanned.
        </p>
      )}

      {answer.claims.length === 0 ? (
        <p className={styles.citedEmptyText}>
          Not enough evidence to answer yet. Try a more specific question or attach @document / @meeting.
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
                              ? `${citation.meeting_title || "Other meeting"}, `
                              : ""
                          }${citation.speaker_name || "Transcript"} (${clock(citation.start_ms)})`
                        : citation.path || "Document";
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
            <span>Open Wiki page</span>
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
              <span>{saving ? "Saving…" : "Save to Wiki"}</span>
            </button>
          )
        )}

        {onRetry && (
          <button
            type="button"
            className={styles.bubbleActBtn}
            aria-label={retryLabel ?? "Retry with citations"}
            disabled={busy || saving}
            onClick={onRetry}
          >
            <WebIcon name="refresh" size={12} />
            <span>{retryLabel ?? "Retry"}</span>
          </button>
        )}
      </div>

      {confirmSave && !answer.saved_path && (
        <div role="region" aria-label="Review Wiki draft" className={styles.citedConfirmBox}>
          <p>
            This draft includes the question, answer, and all cited sources above. Confirming creates a new Wiki page without modifying existing documents.
          </p>
          <div className={styles.citedConfirmActions}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={saving || outdated}
              onClick={() => void handleSaveWiki()}
            >
              {saving ? "Saving…" : "Confirm & save to Wiki"}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={saving}
              onClick={() => setConfirmSave(false)}
            >
              Cancel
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
      aria-label="Cited source"
      className={styles.sourceDialog}
    >
      {src && (
        <div className={styles.sourceDialogInner}>
          <div className={styles.sourceDialogHead}>
            <h3>Cited source</h3>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="Close cited source"
              onClick={closeModal}
            >
              <WebIcon name="close" size={14} />
            </button>
          </div>

          {verifying && (
            <p role="status" className={styles.citedMetaText}>
              Re-verifying source…
            </p>
          )}

          {outdated && (
            <p role="alert" className={styles.citedWarnText}>
              Source changed or could not be verified. The excerpt below was used when this answer was generated.
            </p>
          )}

          <p className={styles.sourceDialogMeta}>
            {src.kind === "transcript"
              ? `${src.speaker_name || "Transcript"} (${clock(src.start_ms)})${
                  src.revision != null ? `, revision ${src.revision}` : ""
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
                  aria-label="Play original audio clip"
                  onError={() => setAudioError(true)}
                  src={`/api/transcripts/by-id/${encodeURIComponent(
                    String(src.meeting_id ?? meetingId),
                  )}/segments/${encodeURIComponent(src.segment_id)}/audio`}
                />
                {audioError && (
                  <p role="status" className={styles.citedMetaText}>
                    Could not play original audio. The recording may no longer be available.
                  </p>
                )}
              </div>
            ) : (
              <p className={styles.citedMetaText}>
                Original audio playback is unavailable for this segment. You can still review the speaker and quote above.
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
                <span>Jump to transcript</span>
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
                <span>Open source document</span>
              </button>
            )}
            <button type="button" className={styles.primaryBtn} onClick={closeModal}>
              Close
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}
