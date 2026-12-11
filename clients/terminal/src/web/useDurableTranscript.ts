"use client";
/** Hook owning durable transcript loading, 12s live polling, post-stop catch-up retries,
 *  and multi-fragment audio master URL resolution for `MeetingDetailView`. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fetchDurableTranscript, type ProcessedNoteDTO } from "../surfaces/liveMeetings";
import type { MeetingAudioRecording, TranscriptLine } from "../surfaces/meetingModel";
import type { MeetingAudioFragment } from "../canvas/MeetingAudioPlayer";
import { DURABLE_REFETCH_ATTEMPTS, DURABLE_REFETCH_DELAY_MS } from "../canvas/useMeeting";

export function useDurableTranscript({
  meetingId,
  resolvedId,
  isLive,
  canPlayMeetingAudio,
  liveEnded,
  confirmedLiveCount,
}: {
  meetingId: string;
  resolvedId: string;
  isLive: boolean;
  canPlayMeetingAudio: boolean;
  liveEnded: boolean;
  confirmedLiveCount: number;
}) {
  const [durableLines, setDurableLines] = useState<TranscriptLine[]>([]);
  const [durableNotes, setDurableNotes] = useState<ProcessedNoteDTO[]>([]);
  const [recordings, setRecordings] = useState<MeetingAudioRecording[]>([]);
  const [refreshingTranscript, setRefreshingTranscript] = useState(false);

  const [audioFragments, setAudioFragments] = useState<MeetingAudioFragment[]>([]);
  const [audioLoading, setAudioLoading] = useState(false);
  const [audioMessage, setAudioMessage] = useState("");

  const mountedRef = useRef(true);
  const activeResolvedIdRef = useRef(resolvedId);
  activeResolvedIdRef.current = resolvedId;
  const durableAbortRef = useRef<AbortController | null>(null);
  const durableSerialRef = useRef(0);
  const recordingsOwnerRef = useRef<string | null>(null);
  const confirmedLiveCountRef = useRef(confirmedLiveCount);
  confirmedLiveCountRef.current = confirmedLiveCount;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      durableAbortRef.current?.abort();
      durableAbortRef.current = null;
    };
  }, []);

  // Reset per-meeting transcript & audio state when switching meetings
  useEffect(() => {
    durableAbortRef.current?.abort();
    durableAbortRef.current = null;
    durableSerialRef.current++;
    recordingsOwnerRef.current = null;
    setDurableLines([]);
    setDurableNotes([]);
    setRecordings([]);
    setAudioFragments([]);
    setAudioMessage("");
    setAudioLoading(false);
  }, [meetingId]);

  // Strict mode + AbortController + serial guard: never wipe already-loaded lines/recordings on a
  // transient 5xx/network hiccup, and discard out-of-order/other-meeting responses.
  const loadDurable = useCallback(async () => {
    if (!resolvedId) return null;
    const targetId = resolvedId;
    durableAbortRef.current?.abort();
    const controller = new AbortController();
    durableAbortRef.current = controller;
    const serial = ++durableSerialRef.current;
    setRefreshingTranscript(true);
    try {
      const durable = await fetchDurableTranscript(targetId, true, controller.signal);
      if (
        controller.signal.aborted ||
        !mountedRef.current ||
        serial !== durableSerialRef.current ||
        activeResolvedIdRef.current !== targetId
      ) {
        return null;
      }
      recordingsOwnerRef.current = targetId;
      setDurableLines(durable.lines);
      setDurableNotes(durable.notes);
      setRecordings(durable.recordings ?? []);
      return durable;
    } catch {
      // Preserve previously loaded durableLines/recordings on transient errors or abort.
      return null;
    } finally {
      if (mountedRef.current && serial === durableSerialRef.current) {
        if (durableAbortRef.current === controller) durableAbortRef.current = null;
        setRefreshingTranscript(false);
      }
    }
  }, [resolvedId]);

  useEffect(() => {
    void loadDurable();
    const onCorrected = (event: Event) => {
      const target = (event as CustomEvent).detail?.meetingId;
      if (target == null || String(target) === resolvedId) void loadDurable();
    };
    window.addEventListener("tina:transcript-corrected", onCorrected);
    return () => window.removeEventListener("tina:transcript-corrected", onCorrected);
  }, [loadDurable, resolvedId]);

  useEffect(() => {
    if (!isLive) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadDurable();
    }, 12_000);
    return () => window.clearInterval(timer);
  }, [isLive, loadDurable]);

  // Stop catch-up: when a live meeting ends (phase flips to post or SSE emits meeting-end),
  // immediately refresh durable transcript and retry boundedly until DB catches up to live rows.
  const sawLiveRef = useRef(false);
  useEffect(() => {
    sawLiveRef.current = false;
  }, [resolvedId]);

  useEffect(() => {
    if (isLive) {
      sawLiveRef.current = true;
      return;
    }
    if (!sawLiveRef.current && !liveEnded) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const catchUp = (attempt: number) => {
      void loadDurable().then((next) => {
        if (cancelled) return;
        const durableConfirmed = (next?.lines ?? []).filter((l) => l.completed !== false).length;
        if (durableConfirmed < confirmedLiveCountRef.current && attempt < DURABLE_REFETCH_ATTEMPTS) {
          timer = setTimeout(() => {
            if (!cancelled) catchUp(attempt + 1);
          }, DURABLE_REFETCH_DELAY_MS);
        }
      });
    };
    catchUp(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [isLive, liveEnded, loadDurable]);

  // Resolve real multi-fragment audio URLs for completed meetings
  const recordingsSignature = useMemo(
    () =>
      recordings
        .filter((r) => ["completed", "in_progress"].includes(r.status) && !!r.playback_url?.audio)
        .map((r) => `${r.id}:${r.status}:${r.audio_start_ms ?? ""}:${r.created_at ?? ""}`)
        .sort()
        .join("|"),
    [recordings],
  );
  const recordingsRef = useRef(recordings);
  recordingsRef.current = recordings;

  useEffect(() => {
    if (!canPlayMeetingAudio) {
      setAudioFragments([]);
      setAudioMessage("");
      setAudioLoading(false);
      return;
    }
    // Never fetch stale recordings left over from a previous meeting before loadDurable returns.
    if (recordingsOwnerRef.current !== resolvedId) {
      setAudioFragments([]);
      setAudioMessage("");
      setAudioLoading(false);
      return;
    }
    const candidates = recordingsRef.current
      .filter((rec) => ["completed", "in_progress"].includes(rec.status) && !!rec.playback_url?.audio)
      .sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
    const controller = new AbortController();
    setAudioFragments([]);
    setAudioMessage("");
    setAudioLoading(candidates.length > 0);
    if (!candidates.length) {
      setAudioMessage("No audio recording");
      return () => {
        controller.abort();
      };
    }

    void Promise.all(
      candidates.map(async (recording) => {
        const response = await fetch(`/api/recordings/${recording.id}/master?type=audio`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`Recording request failed (${response.status})`);
        const master = (await response.json()) as {
          raw_url?: string;
          url?: string;
          download_url?: string;
          duration_seconds?: number | null;
        };
        const mediaUrl = master.raw_url || master.url || master.download_url || "";
        let src = "";
        if (mediaUrl.startsWith("/recordings/")) {
          if (!mediaUrl.startsWith(`/recordings/${recording.id}/media/`)) {
            throw new Error("Invalid recording path");
          }
          src = `/api${mediaUrl}`;
        } else if (/^https?:\/\//.test(mediaUrl)) {
          src = mediaUrl;
        }
        if (!src) return null;
        const fileDuration = recording.media_files?.find((f) => f.type === "audio")?.duration_seconds;
        return {
          src,
          duration: master.duration_seconds ?? fileDuration ?? 0,
          ...(recording.session_uid ? { sessionUid: recording.session_uid } : {}),
          ...(recording.audio_start_ms != null ? { audioStartMs: recording.audio_start_ms } : {}),
          ...(recording.created_at ? { createdAt: recording.created_at } : {}),
        } satisfies MeetingAudioFragment;
      }),
    )
      .then((results) => {
        if (controller.signal.aborted) return;
        const resolved = results.filter((f): f is MeetingAudioFragment => f !== null);
        setAudioFragments(resolved);
        if (!resolved.length) setAudioMessage("Recording finalizing…");
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          setAudioMessage(err instanceof Error ? err.message : "Could not load recording");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setAudioLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, [recordingsSignature, canPlayMeetingAudio, resolvedId]);

  return {
    durableLines,
    durableNotes,
    recordings,
    refreshingTranscript,
    loadDurable,
    audioFragments,
    audioLoading,
    audioMessage,
  };
}
