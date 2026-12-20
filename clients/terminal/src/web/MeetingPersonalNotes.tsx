"use client";
/** MeetingPersonalNotes — Dedicated user-authored scratchpad stored in
 *  `metadata.tina_personal_notes` via `POST /api/meetings/{id}/annotate`, kept completely
 *  separate from AI Executive Summary so clicking Regenerate never overwrites user notes. */
import { useEffect, useId, useRef, useState } from "react";
import { Check, ClipboardCopy, NotebookPen, Pencil } from "lucide-react";
import { Markdown } from "../ui-kit/Markdown";
import { readApiFailure } from "../surfaces/apiClient";
import { presentMeetingActionFailure } from "../surfaces/meeting";
import { emitWebToast } from "./lucian/webToast";
import styles from "./meetingDetail.module.css";

export const MAX_PERSONAL_NOTES_CHARS = 3000;

export function MeetingPersonalNotes({
  meetingId,
  notes,
  canEdit,
  onSaved,
}: {
  meetingId: string;
  notes: string;
  canEdit: boolean;
  onSaved: (nextNotes: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);

  const mountedRef = useRef(true);
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;
  const abortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const errorId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setEditing(false);
    setDraft("");
    setSaving(false);
    setError("");
    setCopied(false);
  }, [meetingId]);

  const trimmedExisting = notes.trim();
  if (!trimmedExisting && !editing && !canEdit) {
    return null;
  }

  const openEditor = () => {
    setDraft(notes);
    setError("");
    setEditing(true);
  };

  const handleCopy = async () => {
    if (!trimmedExisting) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(notes);
      if (!mountedRef.current) return;
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 1800);
    } catch {
      emitWebToast({ message: "Could not copy personal notes to clipboard.", tone: "error" });
    }
  };

  const submitNotes = async () => {
    if (saving || abortRef.current) return;
    const clean = draft.trim();
    if (clean.length > MAX_PERSONAL_NOTES_CHARS) {
      setError(`Personal notes cannot exceed ${MAX_PERSONAL_NOTES_CHARS} characters.`);
      return;
    }
    if (clean === trimmedExisting) {
      setEditing(false);
      setError("");
      return;
    }
    const targetMeetingId = meetingId;
    const controller = new AbortController();
    abortRef.current = controller;
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/meetings/${encodeURIComponent(targetMeetingId)}/annotate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ metadata: { tina_personal_notes: clean || null } }),
        signal: controller.signal,
      });
      if (!res.ok) throw await readApiFailure(res);
      if (controller.signal.aborted || !mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      onSaved(clean);
      setEditing(false);
      emitWebToast({
        message: clean ? "Personal notes saved." : "Personal notes cleared.",
        tone: "success",
      });
    } catch (err) {
      if (controller.signal.aborted || !mountedRef.current || activeMeetingIdRef.current !== targetMeetingId) return;
      const failure = presentMeetingActionFailure(err);
      setError(failure);
      emitWebToast({ message: failure, tone: "error" });
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        if (mountedRef.current && activeMeetingIdRef.current === targetMeetingId) {
          setSaving(false);
        }
      }
    }
  };

  return (
    <section className={styles.personalNotesSection} aria-label="Personal notes">
      <div className={styles.personalNotesHead}>
        <div className={styles.personalNotesTitleGroup}>
          <h2 className={styles.summaryTitle}>Personal Notes</h2>
          <span className={styles.personalNotesHint}>Kept separate from AI recap</span>
        </div>
        {!editing && (
          <div className={styles.summaryActions}>
            {trimmedExisting && (
              <button
                type="button"
                className={styles.summaryActBtn}
                onClick={() => void handleCopy()}
              >
                {copied ? (
                  <Check size={13} strokeWidth={1.65} aria-hidden="true" />
                ) : (
                  <ClipboardCopy size={13} strokeWidth={1.65} aria-hidden="true" />
                )}
                <span>{copied ? "Copied" : "Copy"}</span>
              </button>
            )}
            {canEdit && (
              <button
                type="button"
                className={styles.summaryActBtn}
                onClick={openEditor}
              >
                {trimmedExisting ? (
                  <Pencil size={13} strokeWidth={1.65} aria-hidden="true" />
                ) : (
                  <NotebookPen size={13} strokeWidth={1.65} aria-hidden="true" />
                )}
                <span>{trimmedExisting ? "Edit" : "Add notes"}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {editing ? (
        <div className={styles.summaryEditWrap}>
          <textarea
            aria-label="Edit personal notes"
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? errorId : undefined}
            className={`${styles.summaryEditArea} ${error ? styles.fieldInvalid : ""}`}
            rows={4}
            maxLength={MAX_PERSONAL_NOTES_CHARS}
            value={draft}
            disabled={saving}
            autoFocus
            placeholder="Jot down takeaways, private reminders, or context that AI Regenerate won't overwrite…"
            onChange={(e) => {
              setDraft(e.target.value);
              if (error) setError("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape" && !saving) {
                e.preventDefault();
                setEditing(false);
                setError("");
              } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !saving) {
                e.preventDefault();
                void submitNotes();
              }
            }}
          />
          <div className={styles.summaryEditFoot}>
            <span className={styles.summaryCharCount}>
              {draft.length}/{MAX_PERSONAL_NOTES_CHARS}
            </span>
            <div className={styles.summaryEditBtns}>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={saving}
                onClick={() => {
                  setEditing(false);
                  setError("");
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className={styles.primaryBtn}
                disabled={saving}
                onClick={() => void submitNotes()}
              >
                {saving ? "Saving…" : "Save notes"}
              </button>
            </div>
          </div>
          <p id={errorId} role="alert" className={styles.fieldErrorSlot}>
            {error}
          </p>
        </div>
      ) : trimmedExisting ? (
        <div className={styles.personalNotesBody}>
          <div className={styles.summaryMarkdown}>
            <Markdown>{notes}</Markdown>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className={styles.personalNotesEmptyBtn}
          onClick={openEditor}
        >
          <NotebookPen size={14} strokeWidth={1.65} aria-hidden="true" />
          <span>Add private scratchpad notes (never overwritten by AI Regenerate)…</span>
        </button>
      )}
    </section>
  );
}
