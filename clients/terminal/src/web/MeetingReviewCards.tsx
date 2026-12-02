"use client";
/** MeetingReviewCards — Native left-column review cards for MeetingDetailView:
 *  1. MeetingVoiceDraftsCard: owner-only approval for Voice Assistant task/decision drafts
 *     (`/api/workspace/meeting-knowledge/{id}/voice-drafts`), auto-hidden when empty.
 *  2. MeetingFactReviewsCard: compact transcript-grounded fact/action/decision review
 *     (`/api/workspace/meeting-knowledge/{id}` + `/facts/review`), auto-hidden when empty. */
import { useCallback, useEffect, useRef, useState } from "react";
import { WebIcon } from "./Icons";
import { emitWebToast } from "./lucian/webToast";
import {
  fetchMeetingFactsOnly,
  isNumericMeetingId,
  meetingKnowledgeBase,
} from "./meetingKnowledgeClient";
import type { FactItem } from "../surfaces/MeetingFactReviews";
import { meetingSourceClock as clock } from "../surfaces/meetingWikiSource";
import { invalidateDocLinkCaches, useOpenEntity } from "../ui-kit/docLinks";
import styles from "./meetingDetail.module.css";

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
      const value = (await response.json()) as { detail?: unknown };
      if (!response.ok) {
        throw new Error(typeof value.detail === "string" ? value.detail : "Không lưu được bản nháp.");
      }
      if (!active.current) return;
      if (status === "approved" && draft.kind === "task") {
        window.dispatchEvent(new Event("tina:tasks-changed"));
      }
      invalidateDocLinkCaches();
      emitWebToast({
        message:
          status === "approved"
            ? draft.kind === "task"
              ? "Đã xác nhận tạo task từ bản nháp voice"
              : "Đã lưu quyết định từ bản nháp voice"
            : "Đã bỏ bản nháp voice",
        tone: "success",
      });
      await refresh();
    } catch (e) {
      if (active.current) {
        setError(e instanceof Error ? e.message : "Không lưu được bản nháp.");
      }
    } finally {
      if (active.current) setBusy(false);
    }
  }

  const badgeClass =
    draft.status === "approved"
      ? styles.reviewBadgeApproved
      : draft.status === "discarded"
        ? styles.reviewBadgeDiscarded
        : styles.reviewBadgePending;

  return (
    <article className={styles.reviewCard}>
      <div className={styles.reviewCardHead}>
        <span className={styles.reviewKindTag}>
          {draft.kind === "task" ? "Task · Voice" : "Quyết định · Voice"}
        </span>
        <span className={badgeClass}>
          {draft.status === "pending"
            ? "Chờ xác nhận"
            : draft.status === "approved"
              ? "Đã lưu"
              : "Đã bỏ"}
        </span>
      </div>

      {draft.status === "pending" ? (
        <form
          className={styles.reviewForm}
          onSubmit={(e) => {
            e.preventDefault();
            void submitReview("approved");
          }}
        >
          <label className={styles.reviewField}>
            <span>Tiêu đề</span>
            <input
              aria-label="Tiêu đề bản nháp voice"
              className={styles.reviewInput}
              maxLength={200}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className={styles.reviewField}>
            <span>Nội dung</span>
            <textarea
              aria-label="Nội dung bản nháp voice"
              className={styles.reviewEditArea}
              rows={3}
              maxLength={10000}
              value={details}
              onChange={(e) => setDetails(e.target.value)}
            />
          </label>
          {draft.kind === "task" && (
            <div className={styles.reviewFieldRow}>
              <label className={styles.reviewField}>
                <span>Người phụ trách (tùy chọn)</span>
                <input
                  aria-label="Người phụ trách task"
                  className={styles.reviewInput}
                  maxLength={128}
                  value={assignee}
                  onChange={(e) => setAssignee(e.target.value)}
                />
              </label>
              <label className={styles.reviewField}>
                <span>Hạn (tùy chọn)</span>
                <input
                  aria-label="Hạn task"
                  type="date"
                  className={styles.reviewInput}
                  value={due}
                  onChange={(e) => setDue(e.target.value)}
                />
              </label>
            </div>
          )}
          {conflict && (
            <p role="status" className={styles.citedWarnText}>
              Bản nháp đã thay đổi ở nơi khác. Nội dung bạn nhập vẫn được giữ.{" "}
              <button
                type="button"
                className={styles.reviewInlineLink}
                onClick={() => {
                  setBaseSnapshot({ revision: draft.revision, title: draft.title, details: draft.details });
                  setTitle(draft.title);
                  setDetails(draft.details);
                }}
              >
                Dùng bản mới nhất
              </button>
            </p>
          )}
          {error && (
            <p role="alert" className={styles.citedErrorText}>
              {error}
            </p>
          )}
          <div className={styles.reviewActions}>
            <button
              type="submit"
              className={styles.primaryBtn}
              disabled={busy || !verified || conflict || !title.trim() || !details.trim()}
            >
              {draft.kind === "task" ? "Xác nhận tạo task" : "Xác nhận ghi quyết định"}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy || !verified || conflict}
              onClick={() => void submitReview("discarded")}
            >
              Bỏ bản nháp
            </button>
          </div>
        </form>
      ) : (
        <div className={styles.reviewResolvedRow}>
          <span className={styles.taskText}>{draft.title}</span>
          {draft.path && (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => openDoc({ path: draft.path! })}
            >
              <WebIcon name="externalLink" size={12} />
              <span>Mở tài liệu</span>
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
        if (!response.ok) throw new Error("Chưa kiểm tra được bản nháp voice.");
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
            setError(e instanceof Error ? e.message : "Không đọc được bản nháp.");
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
    <section className={styles.summaryCard} aria-label="Đề xuất từ trợ lý giọng nói">
      <div className={styles.summaryHead}>
        <h3 className={styles.summaryLabel}>
          <WebIcon name="mic" size={14} />
          <span>Đề xuất từ Voice Assistant</span>
        </h3>
        <span className={styles.countTag}>
          {pendingCount > 0 ? `${pendingCount} chờ duyệt` : `${drafts.length} mục`}
        </span>
      </div>

      {error && (
        <p role="status" className={styles.citedWarnText}>
          {error}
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
              Trang trước
            </button>
          )}
          {nextOffset !== null && (
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={dirty.size > 0}
              onClick={() => setPage({ meetingId, offset: nextOffset })}
            >
              Trang sau
            </button>
          )}
        </div>
      )}
    </section>
  );
}

const FACT_STATUS_LABELS: Record<string, string> = {
  approved: "Đã duyệt",
  discarded: "Đã bỏ",
  pending: "Chờ duyệt",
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

  useEffect(() => {
    if (text === base.text) {
      setBase(current);
      setText(current.text);
    }
    // Keep dirty drafts so remote edits become a visible conflict rather than overwriting user input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current.revision, current.text]);

  const conflict = current.revision !== base.revision;
  const status = item.review?.status || "pending";

  async function submitReview(nextStatus: "approved" | "discarded" | "pending") {
    if (busy || !verified || item.stale || conflict || !text.trim()) return;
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
          text,
          status: nextStatus,
        }),
      });
      const result = (await r.json()) as { revision?: number; text?: string; detail?: string };
      if (!r.ok) throw new Error(result.detail || "Không lưu được đánh giá.");
      const nextRev = typeof result.revision === "number" ? result.revision : base.revision + 1;
      const nextText = typeof result.text === "string" ? result.text : text;
      setBase({ revision: nextRev, text: nextText });
      setText(nextText);
      setEditing(false);
      await onRefresh();
    } catch (e) {
      await onRefresh();
      setError(e instanceof Error ? e.message : "Không lưu được đánh giá.");
    } finally {
      setBusy(false);
    }
  }

  const kindLabel =
    item.fact.type === "action_item"
      ? "Công việc"
      : item.fact.type === "decision"
        ? "Quyết định"
        : "Thông tin";

  const badgeClass =
    status === "approved"
      ? styles.reviewBadgeApproved
      : status === "discarded"
        ? styles.reviewBadgeDiscarded
        : styles.reviewBadgePending;

  return (
    <article className={styles.reviewCard}>
      <div className={styles.reviewCardHead}>
        <div className={styles.reviewHeadLeft}>
          <span className={styles.reviewKindTag}>{kindLabel}</span>
          <span className={badgeClass}>{FACT_STATUS_LABELS[status] || status}</span>
        </div>
        <div className={styles.reviewQuickBtns}>
          {status !== "approved" && (
            <button
              type="button"
              className={styles.bubbleActBtn}
              disabled={busy || !verified || item.stale || conflict || !text.trim()}
              onClick={() => void submitReview("approved")}
            >
              <WebIcon name="check" size={12} />
              <span>Duyệt</span>
            </button>
          )}
          <button
            type="button"
            className={styles.bubbleActBtn}
            aria-expanded={editing}
            disabled={busy}
            onClick={() => setEditing((v) => !v)}
          >
            <WebIcon name={item.stale ? "eye" : "edit"} size={12} />
            <span>
              {item.stale
                ? editing
                  ? "Ẩn nguồn"
                  : "Xem nguồn"
                : editing
                  ? "Ẩn sửa"
                  : "Sửa & nguồn"}
            </span>
          </button>
          {status !== "discarded" ? (
            <button
              type="button"
              className={styles.bubbleActBtn}
              disabled={busy || !verified || item.stale || conflict || !text.trim()}
              onClick={() => void submitReview("discarded")}
            >
              <WebIcon name="close" size={12} />
              <span>Bỏ</span>
            </button>
          ) : (
            <button
              type="button"
              className={styles.bubbleActBtn}
              disabled={busy || !verified || item.stale || conflict || !text.trim()}
              onClick={() => void submitReview("pending")}
            >
              <WebIcon name="refresh" size={12} />
              <span>Mở lại</span>
            </button>
          )}
        </div>
      </div>

      {!editing ? (
        <p className={styles.reviewFactText}>{text}</p>
      ) : (
        <div className={styles.reviewForm}>
          <textarea
            aria-label="Nội dung đề xuất"
            className={styles.reviewEditArea}
            rows={3}
            maxLength={4000}
            value={text}
            disabled={busy || item.stale}
            onChange={(e) => setText(e.target.value)}
          />
          {item.fact.evidence.length > 0 && (
            <div className={styles.reviewEvidenceList}>
              {item.fact.evidence.map((ev) => (
                <blockquote key={ev.segment_id} className={styles.reviewEvidence}>
                  <p>{ev.quote}</p>
                  <div className={styles.reviewEvidenceMeta}>
                    <span>
                      {ev.speaker_name} · {clock(ev.start_ms)}
                    </span>
                    {onSeekSegment && ev.segment_id && (
                      <button
                        type="button"
                        className={styles.reviewInlineLink}
                        onClick={() => onSeekSegment(ev.segment_id)}
                      >
                        Nghe trong transcript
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
              disabled={busy || !verified || item.stale || conflict || !text.trim()}
              onClick={() => void submitReview("approved")}
            >
              Lưu &amp; Duyệt
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy || !verified || item.stale || conflict || !text.trim()}
              onClick={() => void submitReview("pending")}
            >
              Mở lại
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy || !verified || item.stale || conflict || !text.trim()}
              onClick={() => void submitReview("discarded")}
            >
              Bỏ đề xuất
            </button>
          </div>
          <p className={styles.citedMetaText}>
            Đánh giá này được lưu riêng; câu chữ gốc trong transcript được giữ nguyên.
          </p>
        </div>
      )}

      {item.stale && (
        <p role="status" className={styles.citedWarnText}>
          Nguồn đã thay đổi. Đánh giá cũ cần được kiểm tra lại.
        </p>
      )}
      {conflict && (
        <p role="alert" className={styles.citedWarnText}>
          Đánh giá đã được sửa ở nơi khác; bản nháp của bạn được giữ.{" "}
          <button
            type="button"
            className={styles.reviewInlineLink}
            onClick={() => {
              setBase(current);
              setText(current.text);
            }}
          >
            Dùng bản mới nhất
          </button>
        </p>
      )}
      {error && (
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
    } catch {
      if (identityRef.current === meetingId && ticket === serialRef.current) {
        setVerified(false);
      }
    }
  }, [meetingId, valid]);

  useEffect(() => {
    setItems([]);
    setVerified(false);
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
  }, [defaultExpanded, load, meetingId, valid]);

  if (!valid || items.length === 0) return null;

  const pendingCount = items.filter((it) => (it.review?.status || "pending") === "pending").length;

  const handleRefreshAfterReview = async () => {
    await load();
    onFactReviewed?.();
  };

  return (
    <section className={styles.docSection} aria-label="Quyết định và công việc cần duyệt">
      <div className={styles.docSectionHead}>
        <button
          type="button"
          className={styles.reviewSectionToggle}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <WebIcon name={expanded ? "chevronDown" : "chevronRight"} size={14} />
          <h3>Quyết định &amp; công việc cần duyệt</h3>
        </button>
        <span className={pendingCount > 0 ? styles.reviewBadgePending : styles.countTag}>
          {pendingCount > 0 ? `${pendingCount} chờ duyệt · ${items.length}` : `${items.length} đã rà`}
        </span>
      </div>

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
