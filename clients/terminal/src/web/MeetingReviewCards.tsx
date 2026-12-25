"use client";
/** MeetingReviewCards — Left-column review ledgers for MeetingDetailView:
 *  1. MeetingVoiceDraftsCard: owner-only approval for Voice Assistant task/decision drafts
 *     (`/api/workspace/meeting-knowledge/{id}/voice-drafts`), auto-hidden when empty.
 *  2. MeetingFactReviewsCard: transcript-grounded extracted fact/action/decision review
 *     (`/api/workspace/meeting-knowledge/{id}?facts_only=true` + `/facts/review`), auto-hidden when empty. */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { WebIcon } from "./Icons";
import {
  fetchMeetingFactsOnly,
  isNumericMeetingId,
  meetingKnowledgeBase,
} from "./meetingKnowledgeClient";
import type { FactItem } from "../surfaces/MeetingFactReviews";
import { meetingSourceClock as clock } from "../surfaces/meetingWikiSource";
import { invalidateDocLinkCaches, useOpenEntity } from "../ui-kit/docLinks";
import styles from "./meetingDetail.module.css";

async function readJsonSafe<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

interface VoiceDraft {
  id: string;
  kind: "task" | "decision";
  title: string;
  details: string;
  status: "pending" | "approved" | "discarded";
  revision: number;
  path: string | null;
}

function VoiceDraftItem({
  draft,
  base,
  verified,
  refresh,
  onDirty,
}: {
  draft: VoiceDraft;
  base: string;
  verified: boolean;
  refresh: () => Promise<void>;
  onDirty: (id: string, dirty: boolean) => void;
}) {
  const [baseSnapshot, setBaseSnapshot] = useState({
    revision: draft.revision,
    title: draft.title,
    details: draft.details,
  });
  const [title, setTitle] = useState(draft.title);
  const [details, setDetails] = useState(draft.details);
  const [assignee, setAssignee] = useState("");
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const errorId = useId();
  const openDoc = useOpenEntity();
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  useEffect(() => {
    // Auto-sync untouched drafts when server revision updates; keep dirty user edits as an explicit conflict.
    if (!busy && title === baseSnapshot.title && details === baseSnapshot.details && !assignee && !due) {
      setBaseSnapshot({ revision: draft.revision, title: draft.title, details: draft.details });
      setTitle(draft.title);
      setDetails(draft.details);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.revision, draft.title, draft.details]);

  const isDirty =
    draft.status === "pending" &&
    (busy ||
      title !== baseSnapshot.title ||
      details !== baseSnapshot.details ||
      Boolean(assignee) ||
      Boolean(due));

  useEffect(() => {
    onDirty(draft.id, isDirty);
  }, [draft.id, isDirty, onDirty]);

  const conflict = draft.revision !== baseSnapshot.revision;

  async function submitReview(status: "approved" | "discarded") {
    if (busy || !verified || conflict) return;
    if (status === "approved" && (!title.trim() || !details.trim())) {
      setError("Title and details are required before saving this draft.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`${base}/${encodeURIComponent(draft.id)}/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          expected_revision: baseSnapshot.revision,
          status,
          title,
          details,
          assignee_label: assignee,
          due: due || null,
        }),
      });
      const value = await readJsonSafe<{ detail?: unknown }>(response);
      if (!response.ok) {
        throw new Error(typeof value?.detail === "string" ? value.detail : "Could not save draft.");
      }
      if (!active.current) return;
      if (status === "approved" && draft.kind === "task") {
        window.dispatchEvent(new Event("tina:tasks-changed"));
      }
      invalidateDocLinkCaches();
      await refresh();
    } catch (e) {
      if (active.current) {
        setError(e instanceof Error ? e.message : "Could not save draft.");
      }
    } finally {
      if (active.current) setBusy(false);
    }
  }

  const statusClass =
    draft.status === "approved"
      ? styles.reviewStatusApproved
      : draft.status === "discarded"
        ? styles.reviewStatusDismissed
        : styles.reviewStatusPending;

  const statusText =
    draft.status === "pending" ? "Pending" : draft.status === "approved" ? "Saved" : "Dismissed";
  const titleInvalid = Boolean(error && !title.trim());
  const detailsInvalid = Boolean(error && !details.trim());

  return (
    <article className={styles.reviewRow}>
      <div className={styles.reviewRowMeta}>
        <span className={styles.reviewKindTag}>
          {draft.kind === "task" ? "Task draft" : "Decision draft"}
        </span>
        <span className={statusClass}>{statusText}</span>
      </div>

      {draft.status === "pending" ? (
        <form
          className={styles.reviewForm}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void submitReview("approved");
          }}
        >
          <label className={styles.reviewField}>
            <span>Title (required)</span>
            <input
              aria-label="Voice draft title"
              aria-required="true"
              aria-invalid={titleInvalid ? "true" : undefined}
              aria-describedby={error ? errorId : undefined}
              required
              className={`${styles.reviewInput} ${titleInvalid ? styles.fieldInvalid : ""}`}
              maxLength={200}
              value={title}
              disabled={busy}
              onChange={(e) => {
                setTitle(e.target.value);
                if (error) setError("");
              }}
            />
          </label>
          <label className={styles.reviewField}>
            <span>Details (required)</span>
            <textarea
              aria-label="Voice draft details"
              aria-required="true"
              aria-invalid={detailsInvalid ? "true" : undefined}
              aria-describedby={error ? errorId : undefined}
              required
              className={`${styles.reviewEditArea} ${detailsInvalid ? styles.fieldInvalid : ""}`}
              rows={3}
              maxLength={10000}
              value={details}
              disabled={busy}
              onChange={(e) => {
                setDetails(e.target.value);
                if (error) setError("");
              }}
            />
          </label>
          {draft.kind === "task" && (
            <div className={styles.reviewFieldRow}>
              <label className={styles.reviewField}>
                <span>Assignee (optional)</span>
                <input
                  aria-label="Task assignee"
                  className={styles.reviewInput}
                  maxLength={128}
                  value={assignee}
                  disabled={busy}
                  onChange={(e) => setAssignee(e.target.value)}
                />
              </label>
              <label className={styles.reviewField}>
                <span>Due date (optional)</span>
                <input
                  aria-label="Task due date"
                  type="date"
                  className={styles.reviewInput}
                  value={due}
                  disabled={busy}
                  onChange={(e) => setDue(e.target.value)}
                />
              </label>
            </div>
          )}
          {conflict && (
            <p role="status" className={styles.citedWarnText}>
              This draft changed elsewhere. Your edits are still here.{" "}
              <button
                type="button"
                className={styles.reviewInlineLink}
                onClick={() => {
                  setBaseSnapshot({ revision: draft.revision, title: draft.title, details: draft.details });
                  setTitle(draft.title);
                  setDetails(draft.details);
                }}
              >
                Use latest
              </button>
            </p>
          )}
          <p id={errorId} role="alert" className={styles.fieldErrorSlot}>
            {error}
          </p>
          <div className={styles.reviewActions}>
            <button
              type="submit"
              className={styles.primaryBtn}
              disabled={busy || !verified || conflict}
            >
              {busy
                ? "Saving…"
                : draft.kind === "task"
                  ? "Create task"
                  : "Save decision"}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy || !verified || conflict}
              onClick={() => void submitReview("discarded")}
            >
              Dismiss
            </button>
          </div>
        </form>
      ) : (
        <div className={styles.reviewResolvedRow}>
          <span className={styles.reviewFactText}>{draft.title}</span>
          {draft.path && (
            <button
              type="button"
              className={styles.reviewActBtn}
              onClick={() => openDoc({ path: draft.path! })}
            >
              Open note
            </button>
          )}
        </div>
      )}
    </article>
  );
}

export function MeetingVoiceDraftsCard({
  meetingId,
  isLive = false,
}: {
  meetingId: string;
  isLive?: boolean;
}) {
  const [drafts, setDrafts] = useState<VoiceDraft[]>([]);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState("");
  const [page, setPage] = useState({ meetingId: "", offset: 0 });
  const offset = page.meetingId === meetingId ? page.offset : 0;
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [dirty, setDirty] = useState<Set<string>>(() => new Set());
  const refreshRef = useRef<() => Promise<void>>(async () => {});
  const hasPendingRef = useRef(false);
  hasPendingRef.current = drafts.some((d) => d.status === "pending");
  const hadDraftsRef = useRef(false);
  hadDraftsRef.current = drafts.length > 0;

  const onDirty = useCallback((id: string, changed: boolean) => {
    setDirty((prev) => {
      if (prev.has(id) === changed) return prev;
      const next = new Set(prev);
      if (changed) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const valid = isNumericMeetingId(meetingId);
  const base = `${meetingKnowledgeBase(meetingId)}/voice-drafts`;

  useEffect(() => {
    if (!valid) {
      setDrafts([]);
      setVerified(false);
      setError("");
      setNextOffset(null);
      return;
    }
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let serial = 0;
    setDrafts([]);
    setVerified(false);
    setError("");
    setNextOffset(null);
    setDirty(new Set());
    hasPendingRef.current = false;
    hadDraftsRef.current = false;

    async function load() {
      const ticket = ++serial;
      try {
        const signal =
          typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function"
            ? AbortSignal.any([abort.signal, AbortSignal.timeout(5000)])
            : abort.signal;
        const response = await fetch(offset ? `${base}?offset=${offset}` : base, {
          cache: "no-store",
          signal,
        });
        if ([401, 403, 404].includes(response.status)) {
          if (!abort.signal.aborted && ticket === serial) {
            hasPendingRef.current = false;
            hadDraftsRef.current = false;
            setDrafts([]);
            setVerified(false);
            setError("");
            setNextOffset(null);
          }
          return;
        }
        if (!response.ok) throw new Error("Could not load voice assistant drafts.");
        const value = (await response.json()) as {
          drafts?: VoiceDraft[];
          next_offset?: number | null;
        };
        if (!abort.signal.aborted && ticket === serial) {
          const rows = Array.isArray(value.drafts) ? value.drafts : [];
          // Update refs synchronously so poll() sees pending drafts immediately on first load
          hasPendingRef.current = rows.some((d) => d.status === "pending");
          hadDraftsRef.current = rows.length > 0;
          setDrafts(rows);
          setVerified(true);
          setError("");
          setNextOffset(
            Number.isSafeInteger(value.next_offset) && value.next_offset === offset + 20
              ? (value.next_offset as number)
              : null,
          );
          setDirty((prev) => new Set([...prev].filter((id) => rows.some((d) => d.id === id))));
        }
      } catch (e) {
        if (!abort.signal.aborted && ticket === serial) {
          setVerified(false);
          if (hadDraftsRef.current || offset > 0) {
            setError(e instanceof Error ? e.message : "Could not read voice drafts.");
          }
        }
      }
    }

    async function poll() {
      if (typeof document === "undefined" || !document.hidden) {
        await load();
      }
      if (!abort.signal.aborted && (isLive || hasPendingRef.current)) {
        timer = setTimeout(poll, 5000);
      }
    }

    refreshRef.current = load;
    void poll();
    const onFocus = () => {
      if (!abort.signal.aborted) void load();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      abort.abort();
      if (timer) clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, isLive, offset, valid]);

  if (!valid) return null;
  if (!drafts.length && offset === 0) return null;

  const pendingCount = drafts.filter((d) => d.status === "pending").length;

  return (
    <section className={styles.docSection} aria-label="Voice assistant drafts">
      <div className={styles.docSectionHead}>
        <h2>Voice assistant drafts</h2>
        <span className={pendingCount > 0 ? styles.reviewCountPending : styles.reviewCount}>
          {pendingCount > 0
            ? `${pendingCount} pending`
            : `${drafts.length} ${drafts.length === 1 ? "item" : "items"}`}
        </span>
      </div>

      {error && (
        <p role="alert" className={styles.citedWarnText}>
          {error} Actions are paused until the latest draft state loads.{" "}
          <button
            type="button"
            className={styles.reviewInlineLink}
            onClick={() => void refreshRef.current()}
          >
            Retry
          </button>
        </p>
      )}

      <div className={styles.reviewList}>
        {drafts.map((draft) => (
          <VoiceDraftItem
            key={`${meetingId}-${draft.id}`}
            draft={draft}
            base={base}
            verified={verified}
            refresh={() => refreshRef.current()}
            onDirty={onDirty}
          />
        ))}
      </div>

      {(offset > 0 || nextOffset !== null) && (
        <div className={styles.reviewActions}>
          {offset > 0 && (
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={dirty.size > 0}
              onClick={() => setPage({ meetingId, offset: Math.max(0, offset - 20) })}
            >
              Previous
            </button>
          )}
          {nextOffset !== null && (
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={dirty.size > 0}
              onClick={() => setPage({ meetingId, offset: nextOffset })}
            >
              Next
            </button>
          )}
        </div>
      )}
    </section>
  );
}

const FACT_STATUS_LABELS: Record<string, string> = {
  approved: "Approved",
  discarded: "Dismissed",
  pending: "Pending",
};

function FactReviewRow({
  item,
  meetingId,
  verified,
  onRefresh,
  onSeekSegment,
}: {
  item: FactItem;
  meetingId: string;
  verified: boolean;
  onRefresh: () => Promise<void>;
  onSeekSegment?: (segmentId: string) => void;
}) {
  const current = {
    revision: item.review?.revision || 0,
    text: item.review?.text || item.fact.text,
  };
  const [base, setBase] = useState(current);
  const [text, setText] = useState(current.text);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const errorId = useId();

  useEffect(() => {
    if (current.revision === base.revision && current.text === base.text) return;
    if (text === base.text) {
      setBase(current);
      setText(current.text);
    }
    // Keep dirty drafts so remote edits become a visible conflict rather than overwriting user input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.revision, current.text]);

  const conflict = current.revision !== base.revision;
  const status = item.review?.status || "pending";
  const hasUnsavedDraft = text !== base.text;

  async function submitReview(nextStatus: "approved" | "discarded" | "pending", useEditedText = editing) {
    if (busy || !verified || item.stale || conflict) return;
    const payloadText = useEditedText ? text : current.text;
    if (!payloadText.trim()) {
      setError("Enter text before saving this item.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      const r = await fetch(`${meetingKnowledgeBase(meetingId)}/facts/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fact_id: item.fact.id,
          expected_fingerprint: item.fingerprint,
          expected_revision: base.revision,
          text: payloadText,
          status: nextStatus,
        }),
      });
      const result = await readJsonSafe<{ revision?: number; text?: string; detail?: unknown }>(r);
      if (!r.ok) {
        throw new Error(typeof result?.detail === "string" ? result.detail : "Could not save review.");
      }
      const nextRev = typeof result?.revision === "number" ? result.revision : base.revision + 1;
      const nextText = typeof result?.text === "string" ? result.text : payloadText;
      setBase({ revision: nextRev, text: nextText });
      setText(nextText);
      setEditing(false);
      await onRefresh();
    } catch (e) {
      await onRefresh();
      setError(e instanceof Error ? e.message : "Could not save review.");
    } finally {
      setBusy(false);
    }
  }

  const kindLabel =
    item.fact.type === "action_item"
      ? "Action item"
      : item.fact.type === "decision"
        ? "Decision"
        : "Note";

  const statusClass =
    status === "approved"
      ? styles.reviewStatusApproved
      : status === "discarded"
        ? styles.reviewStatusDismissed
        : styles.reviewStatusPending;

  return (
    <article className={styles.reviewRow}>
      {!editing ? (
        <p className={styles.reviewFactText}>{current.text}</p>
      ) : (
        <div className={styles.reviewForm}>
          <textarea
            aria-label="Edit extracted item"
            aria-required="true"
            aria-invalid={error ? "true" : undefined}
            aria-describedby={error ? errorId : undefined}
            required
            className={`${styles.reviewEditArea} ${error ? styles.fieldInvalid : ""}`}
            rows={3}
            maxLength={4000}
            value={text}
            disabled={busy || item.stale}
            onChange={(e) => {
              setText(e.target.value);
              if (error) setError("");
            }}
          />
          {item.fact.evidence.length > 0 && (
            <div className={styles.reviewEvidenceList}>
              {item.fact.evidence.map((ev) => (
                <blockquote key={ev.segment_id} className={styles.reviewEvidence}>
                  <p>{ev.quote}</p>
                  <div className={styles.reviewEvidenceMeta}>
                    <span className={styles.reviewEvidenceSpeaker}>
                      <span>{ev.speaker_name}</span>
                      <time className={styles.reviewEvidenceTime}>{clock(ev.start_ms)}</time>
                    </span>
                    {onSeekSegment && ev.segment_id && (
                      <button
                        type="button"
                        className={styles.reviewInlineLink}
                        onClick={() => onSeekSegment(ev.segment_id)}
                      >
                        Jump to transcript
                      </button>
                    )}
                  </div>
                </blockquote>
              ))}
            </div>
          )}
          <div className={styles.reviewActions}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy || !verified || item.stale || conflict}
              onClick={() => void submitReview("approved")}
            >
              {busy ? "Saving…" : "Save & approve"}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy}
              onClick={() => {
                setText(base.text);
                setError("");
                setEditing(false);
              }}
            >
              Cancel
            </button>
            {status !== "pending" && (
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={busy || !verified || item.stale || conflict}
                onClick={() => void submitReview("pending")}
              >
                Reopen
              </button>
            )}
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy || !verified || item.stale || conflict}
              onClick={() => void submitReview("discarded")}
            >
              Dismiss
            </button>
          </div>
          <p id={errorId} role="alert" className={styles.fieldErrorSlot}>
            {error}
          </p>
          <p className={styles.citedMetaText}>
            Saved separately; the original transcript stays unchanged.
          </p>
        </div>
      )}

      <div className={styles.reviewRowFooter}>
        <div className={styles.reviewRowMeta}>
          <span className={styles.reviewKindTag}>{kindLabel}</span>
          <span className={statusClass}>{FACT_STATUS_LABELS[status] || status}</span>
          {!editing && hasUnsavedDraft && (
            <span className={styles.reviewStatusPending}>Unsaved edit</span>
          )}
        </div>

        <div className={styles.reviewQuickBtns}>
          {status !== "approved" && !editing && (
            <button
              type="button"
              className={`${styles.reviewActBtn} ${styles.reviewActApprove}`}
              disabled={busy || !verified || item.stale || conflict}
              onClick={() => void submitReview("approved")}
            >
              Approve
            </button>
          )}
          <button
            type="button"
            className={styles.reviewActBtn}
            aria-expanded={editing}
            disabled={busy}
            onClick={() => setEditing((v) => !v)}
          >
            {item.stale
              ? editing
                ? "Hide source"
                : "View source"
              : editing
                ? "Hide editor"
                : "Edit & source"}
          </button>
          {!editing &&
            (status !== "discarded" ? (
              <button
                type="button"
                className={`${styles.reviewActBtn} ${styles.reviewActDismiss}`}
                disabled={busy || !verified || item.stale || conflict}
                onClick={() => void submitReview("discarded")}
              >
                Dismiss
              </button>
            ) : (
              <button
                type="button"
                className={styles.reviewActBtn}
                disabled={busy || !verified || item.stale || conflict}
                onClick={() => void submitReview("pending")}
              >
                Reopen
              </button>
            ))}
        </div>
      </div>

      {item.stale && (
        <p role="status" className={styles.citedWarnText}>
          Source transcript changed. Review this item again before approving.
        </p>
      )}
      {conflict && (
        <p role="alert" className={styles.citedWarnText}>
          Updated elsewhere. Your draft is still here.{" "}
          <button
            type="button"
            className={styles.reviewInlineLink}
            onClick={() => {
              setBase(current);
              setText(current.text);
            }}
          >
            Use latest
          </button>
        </p>
      )}
      {!editing && error && (
        <p role="alert" className={styles.citedErrorText}>
          {error}
        </p>
      )}
    </article>
  );
}

export function MeetingFactReviewsCard({
  meetingId,
  defaultExpanded = false,
  onSeekSegment,
  onFactReviewed,
}: {
  meetingId: string;
  defaultExpanded?: boolean;
  onSeekSegment?: (segmentId: string) => void;
  onFactReviewed?: () => void;
}) {
  const [items, setItems] = useState<FactItem[]>([]);
  const [verified, setVerified] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [expanded, setExpanded] = useState(defaultExpanded);
  const valid = isNumericMeetingId(meetingId);
  const identityRef = useRef(meetingId);
  identityRef.current = meetingId;
  const serialRef = useRef(0);

  const load = useCallback(async () => {
    if (!valid) return;
    const ticket = ++serialRef.current;
    try {
      const facts = await fetchMeetingFactsOnly(meetingId);
      if (identityRef.current !== meetingId || ticket !== serialRef.current) return;
      setItems(facts);
      setVerified(true);
      setLoadError("");
    } catch (e) {
      if (identityRef.current === meetingId && ticket === serialRef.current) {
        setVerified(false);
        setLoadError(
          e instanceof Error && e.message
            ? e.message
            : "Could not verify the latest review state.",
        );
      }
    }
  }, [meetingId, valid]);

  useEffect(() => {
    setItems([]);
    setVerified(false);
    setLoadError("");
    setExpanded(defaultExpanded);
    if (!valid) return;
    void load();
    const refresh = () => {
      setVerified(false);
      void load();
    };
    const onRevision = (event: Event) => {
      const id = (event as CustomEvent).detail?.meetingId;
      if (id == null || String(id) === meetingId) refresh();
    };
    window.addEventListener("tina:transcript-corrected", onRevision);
    window.addEventListener("focus", refresh);
    return () => {
      serialRef.current++;
      window.removeEventListener("tina:transcript-corrected", onRevision);
      window.removeEventListener("focus", refresh);
    };
    // Intentionally omit defaultExpanded so switching Notes <-> Action Items never wipes in-progress drafts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, meetingId, valid]);

  useEffect(() => {
    if (defaultExpanded) setExpanded(true);
  }, [defaultExpanded]);

  if (!valid || (items.length === 0 && !loadError)) return null;

  const pendingCount = items.filter((it) => (it.review?.status || "pending") === "pending").length;

  const handleRefreshAfterReview = async () => {
    await load();
    onFactReviewed?.();
  };

  const countLabel =
    items.length === 0 && loadError
      ? "Sync error"
      : pendingCount > 0
        ? pendingCount === items.length
          ? `${pendingCount} pending`
          : `${pendingCount} of ${items.length} pending`
        : `${items.length} reviewed`;

  return (
    <section className={styles.docSection} aria-label="Decisions and tasks to review">
      <div className={styles.docSectionHead}>
        <h2 className={styles.reviewSectionHeading}>
          <button
            type="button"
            className={styles.reviewSectionToggle}
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            <WebIcon name={expanded ? "chevronDown" : "chevronRight"} size={14} />
            <span>Decisions &amp; tasks</span>
          </button>
        </h2>
        <span className={pendingCount > 0 ? styles.reviewCountPending : styles.reviewCount}>
          {countLabel}
        </span>
      </div>
      {(expanded || pendingCount > 0) && (
        <p className={styles.citedMetaText}>
          Extracted from transcript for review — approving saves to meeting memory.
        </p>
      )}

      {loadError && (
        <p role="alert" className={styles.citedWarnText}>
          {loadError} Review actions are paused until sync succeeds.{" "}
          <button
            type="button"
            className={styles.reviewInlineLink}
            onClick={() => void load()}
          >
            Retry
          </button>
        </p>
      )}

      {expanded && (
        <div className={styles.reviewList}>
          {items.map((item) => (
            <FactReviewRow
              key={item.fact.id}
              item={item}
              meetingId={meetingId}
              verified={verified}
              onRefresh={handleRefreshAfterReview}
              onSeekSegment={onSeekSegment}
            />
          ))}
        </div>
      )}
    </section>
  );
}
