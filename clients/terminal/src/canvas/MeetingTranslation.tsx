"use client";
import styles from "./MeetingTranscript.module.css";
import { useEffect, useRef, useState } from "react";
import type { TranslationGroup } from "./translationGroups";

export type TranscriptLanguage = "vi" | "en" | "bilingual";
export interface TranslationSnapshot {
  version: "meeting-translation.v2";
  meeting_id: number; target_language?: "en" | "vi";
  status: "pending" | "running" | "paused" | "complete";
  total: number; completed: number; retry_after: number; groups: TranslationGroup[];
  can_advance?: boolean;
  service_error?: string;
}

/** Poll independently of capture. POST advances one ready, server-grouped phrase. */
export function useMeetingTranslation(
  meetingId: string,
  language: TranscriptLanguage,
  segmentIds: string[] = [],
  options: { cleanVietnamese?: boolean } = {},
) {
  const cleanVietnamese = Boolean(options.cleanVietnamese);
  const targetLang: "en" | "vi" = language === "vi" ? "vi" : "en";
  const enabled = /^[1-9]\d*$/.test(meetingId) && (language !== "vi" || cleanVietnamese);
  const [snapshot, setSnapshot] = useState<TranslationSnapshot | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const retryRequested = useRef(false);
  const recentIds = segmentIds.length > 128 ? segmentIds.slice(-128) : segmentIds;
  const priority = useRef(recentIds);
  priority.current = recentIds;
  const nudgeRef = useRef<(force?: boolean) => void>(() => {});
  const segmentDigest = recentIds.join("|");
  const valid = /^[1-9]\d*$/.test(meetingId);
  useEffect(() => {
    setSnapshot(null); setError(""); retryRequested.current = false;
  }, [meetingId, targetLang]);
  useEffect(() => {
    if (!enabled) return;
    nudgeRef.current();
  }, [segmentDigest, enabled]);
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let es: EventSource | null = null;
    let sseOpen = false;
    let sseErrors = 0;
    let terminalDone = false;
    let permanentStopped = false;
    let lastSseSnapshotAt = 0;
    let advancing = false;
    let drafting = false;
    let polling = false;
    let queuedNudge = false;
    const baseDelay = () => (terminalDone ? 10000 : sseOpen ? 5000 : 500);
    const stopPermanently = () => {
      permanentStopped = true;
      terminalDone = true;
      sseOpen = false;
      clearTimeout(timer);
      es?.close();
      es = null;
    };
    const isValidSnapshot = (value: unknown): value is TranslationSnapshot => {
      if (!value || typeof value !== "object") return false;
      const s = value as Partial<TranslationSnapshot>;
      const langOk = s.target_language === undefined ? targetLang === "en" : s.target_language === targetLang;
      return s.version === "meeting-translation.v2" && s.meeting_id === Number(meetingId) && Array.isArray(s.groups) && langOk;
    };
    const progressKey = (snap: TranslationSnapshot) => {
      const drafts = snap.groups
        .filter(g => g.status === "waiting" && g.translated_text)
        .map(g => `${g.group_id}:${g.source_text.length}:${g.translated_text}`)
        .join("\n");
      return `${snap.completed ?? 0}|${drafts}`;
    };
    const querySuffix = targetLang === "vi" ? "?lang=vi" : "";
    const url = `/api/meeting-translations/${meetingId}${querySuffix}`;
    const streamUrl = `/api/meeting-translations/${meetingId}/stream${querySuffix}`;
    const read = async (method = "GET", force = false): Promise<TranslationSnapshot> => {
      const response = await fetch(url, { method, cache: "no-store", signal: abort.signal,
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ retry: force, segment_ids: priority.current.slice(0, 128) }) } : {}) });
      if (!response.ok) {
        const err = new Error("Translation unavailable. Vietnamese transcript is still available.") as Error & { status?: number };
        err.status = response.status;
        throw err;
      }
      const state = await response.json() as unknown;
      if (!isValidSnapshot(state)) throw new Error("Translation unavailable.");
      if (!abort.signal.aborted) { setSnapshot(state); setError(""); }
      return state;
    };
    const schedule = (delay: number) => {
      if (abort.signal.aborted || permanentStopped) return;
      clearTimeout(timer);
      timer = setTimeout(poll, delay);
    };
    const draftOnce = async () => {
      if (drafting || abort.signal.aborted) return;
      drafting = true;
      try { await read("POST", false); } catch { /* silent ephemeral draft */ }
      finally { drafting = false; }
    };
    const advanceLoop = async (initialForce: boolean, initialKey: string) => {
      if (advancing || abort.signal.aborted) return;
      advancing = true;
      let force = initialForce;
      let lastKey = initialKey;
      try {
        while (!abort.signal.aborted) {
          const next = await read("POST", force);
          force = false;
          const currentKey = progressKey(next);
          if (next.status === "complete" || next.can_advance === false || (next.retry_after > 0 && next.can_advance !== true) || currentKey === lastKey) break;
          lastKey = currentKey;
        }
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (targetLang === "vi" && (status === 401 || status === 403 || status === 404)) {
          stopPermanently();
          return;
        }
        if (!abort.signal.aborted && targetLang !== "vi") setError("Translation unavailable. Vietnamese transcript is still available.");
      } finally {
        advancing = false;
        if (queuedNudge && !abort.signal.aborted) {
          queuedNudge = false;
          schedule(0);
        }
      }
    };
    const handleSnapshot = (state: TranslationSnapshot) => {
      if (abort.signal.aborted) return;
      const force = retryRequested.current;
      if (!advancing && state.status !== "complete" && (state.can_advance !== false || force) && (state.retry_after === 0 || force || state.can_advance === true)) {
        retryRequested.current = false;
        // Do not block GET polling while another client is waiting for the provider.
        void advanceLoop(force, progressKey(state));
      } else if (advancing && !drafting && state.can_advance === true) {
        void draftOnce();
      }
    };
    const poll = async () => {
      if (polling || abort.signal.aborted) {
        queuedNudge = true;
        return;
      }
      polling = true;
      let delay = baseDelay();
      try {
        const state = await read();
        handleSnapshot(state);
      } catch (err) {
        const status = (err as { status?: number } | null)?.status;
        if (targetLang === "vi" && (status === 401 || status === 403 || status === 404)) {
          stopPermanently();
          return;
        }
        if (!abort.signal.aborted && targetLang !== "vi") setError("Translation unavailable. Vietnamese transcript is still available.");
        delay = 10000;
      } finally {
        polling = false;
      }
      if (queuedNudge && !abort.signal.aborted) {
        queuedNudge = false;
        schedule(0);
      } else {
        schedule(delay);
      }
    };
    nudgeRef.current = (force = false) => {
      if (abort.signal.aborted || permanentStopped) return;
      if (!force && sseOpen && Date.now() - lastSseSnapshotAt < 500) return;
      if (polling || advancing) { queuedNudge = true; return; }
      schedule(0);
    };
    const onTranscriptCorrected = (event: Event) => {
      const detail = (event as CustomEvent<{ meetingId?: string | number }>).detail;
      if (detail?.meetingId == null || String(detail.meetingId) !== String(meetingId)) return;
      nudgeRef.current(true);
    };
    window.addEventListener("tina:transcript-corrected", onTranscriptCorrected);
    if (typeof EventSource !== "undefined") {
      try {
        es = new EventSource(streamUrl);
        es.onopen = () => {
          if (abort.signal.aborted || terminalDone) return;
          sseOpen = true;
          sseErrors = 0;
          if (!polling) schedule(baseDelay());
        };
        es.onmessage = event => {
          if (abort.signal.aborted) return;
          try {
            const payload = JSON.parse(event.data) as { type?: string; snapshot?: unknown };
            if (payload.type === "translation" && isValidSnapshot(payload.snapshot)) {
              sseErrors = 0;
              lastSseSnapshotAt = Date.now();
              setSnapshot(payload.snapshot);
              setError("");
              handleSnapshot(payload.snapshot);
              if (!polling) schedule(baseDelay());
            } else if (payload.type === "done") {
              terminalDone = true;
              sseOpen = false;
              es?.close();
              es = null;
              if (!polling) schedule(10000);
            }
          } catch { /* ignore malformed SSE comment/frame */ }
        };
        es.onerror = () => {
          if (abort.signal.aborted || terminalDone || permanentStopped) return;
          sseOpen = false;
          sseErrors += 1;
          const retryDelay = Math.min(10000, 500 * Math.pow(2, Math.min(sseErrors - 1, 5)));
          if (!polling) schedule(retryDelay);
        };
        schedule(500);
      } catch {
        es = null;
        void poll();
      }
    } else {
      void poll();
    }
    return () => {
      window.removeEventListener("tina:transcript-corrected", onTranscriptCorrected);
      nudgeRef.current = () => {};
      abort.abort();
      clearTimeout(timer);
      es?.close();
      es = null;
    };
  }, [meetingId, targetLang, enabled, retry]);
  const snapshotMatches =
    snapshot?.meeting_id === Number(meetingId) &&
    (snapshot.target_language === undefined ? targetLang === "en" : snapshot.target_language === targetLang);
  return { snapshot: snapshotMatches ? snapshot : null, error,
    retry: () => { retryRequested.current = true; setRetry(n => n + 1); }, valid };
}

export function TranslationControls({ language, onChange, snapshot, error, onRetry, disabled }: {
  language: TranscriptLanguage; onChange: (mode: TranscriptLanguage) => void;
  snapshot: TranslationSnapshot | null; error: string; onRetry: () => void; disabled?: boolean;
}) {
  const paused = snapshot?.status === "paused";
  const retrying = snapshot?.groups.filter(g => g.status === "retrying").length ?? 0;
  const failed = snapshot?.groups.filter(g => g.status === "failed").length ?? 0;
  const serviceMessages: Record<string, string> = {
    auth: "API từ chối quyền truy cập · kiểm tra khóa trong Settings → Models rồi thử lại",
    configuration: "Kiểm tra provider và model trong Settings → Models rồi thử lại",
    rate_limit: "API đang giới hạn lượt gọi · sẽ tự thử lại",
    unavailable: "Dịch vụ dịch chưa khả dụng · sẽ tự thử lại",
  };
  const message = snapshot?.service_error ? serviceMessages[snapshot.service_error] : undefined;
  const hasWaitingDraft = snapshot?.groups.some(g => (!g.ready || (g.status !== undefined && g.status !== "complete")) && !!g.translated_text) ?? false;
  const hasWaitingEmpty = snapshot?.groups.some(g => !g.ready && !g.translated_text) ?? false;
  const progress = snapshot ? [
    `VI → EN · ${snapshot.completed}/${snapshot.total} cụm`,
    retrying ? `${retrying} cụm chờ thử lại` : "",
    failed ? `${failed} cụm cần thử lại` : "",
    hasWaitingDraft ? "Đang dịch live…" : hasWaitingEmpty ? "Đang gom câu…" : "",
  ].filter(Boolean).join(" · ") : "Đang tải bản dịch…";
  return <>
    <select className={styles.select} aria-label="Transcript language" title="Transcript language" value={language} disabled={disabled}
      onChange={event => onChange(event.currentTarget.value as TranscriptLanguage)}>
      {([["vi", "Tiếng Việt"], ["en", "English"], ["bilingual", "Song ngữ"]] as const).map(([mode, label]) =>
        <option key={mode} value={mode}>{label}</option>)}
    </select>
    {language !== "vi" && <div className={styles.translationStatus} data-state={paused || error ? "attention" : "normal"}>
      <span role="status">{error || message || (paused && !retrying && !failed ? "Dịch tạm dừng · sẽ tự thử lại" : progress)}</span>
      {(paused || error || retrying > 0 || failed > 0) && <button className={styles.retry} type="button" onClick={onRetry}>Thử lại</button>}
    </div>}
  </>;
}
