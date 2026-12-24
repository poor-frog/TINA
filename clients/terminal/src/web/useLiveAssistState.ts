"use client";
/** Hook owning Live Assist / Final Meeting State polling, planned-draft sync,
 *  and serial/meeting-guarded state mutations for `MeetingDetailView`. */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  EMPTY_LIVE_ASSIST_DRAFT,
  mergeLiveMeetingState,
  postLiveMeetingStateAction,
  readAllLiveMeetingState,
  readLiveMeetingState,
  readPlannedLiveAssistDraft,
  writePlannedLiveAssistDraft,
  type LiveMeetingStateSnapshot,
  type PlannedLiveAssistDraft,
} from "../surfaces/liveMeetingStateApi";

export function useLiveAssistState({
  meetingId,
  phase,
  onEnabled,
}: {
  meetingId: string;
  phase: "loading" | "prep" | "live" | "post";
  onEnabled?: () => void;
}) {
  const mountedRef = useRef(true);
  const activeIdRef = useRef(meetingId);
  activeIdRef.current = meetingId;
  const prevMeetingIdRef = useRef(meetingId);
  const onEnabledRef = useRef(onEnabled);
  onEnabledRef.current = onEnabled;

  const [state, setState] = useState<LiveMeetingStateSnapshot | null>(null);
  const stateRef = useRef<LiveMeetingStateSnapshot | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusyState] = useState(false);
  const busyRef = useRef(false);
  const requestSerialRef = useRef(0);
  const [syncedAt, setSyncedAt] = useState<number | null>(null);
  const [draft, setDraft] = useState<PlannedLiveAssistDraft>({
    ...EMPTY_LIVE_ASSIST_DRAFT,
    agendaItems: [],
    agendaEdits: [],
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const enabled = Boolean(
    meetingId &&
      ((phase === "live" && state?.enabled) || (phase === "post" && state?.configured)),
  );

  const publish = useCallback(
    (next: LiveMeetingStateSnapshot, mergeHistory = true, refreshed = true) => {
      const published = mergeHistory ? mergeLiveMeetingState(stateRef.current, next) : next;
      stateRef.current = published;
      setState(published);
      if (refreshed) setSyncedAt(Date.now());
    },
    [],
  );

  const setBusy = useCallback((value: boolean) => {
    busyRef.current = value;
    setBusyState(value);
  }, []);

  useEffect(() => {
    const meetingChanged = prevMeetingIdRef.current !== meetingId;
    prevMeetingIdRef.current = meetingId;
    if (meetingChanged || !meetingId) {
      stateRef.current = null;
      busyRef.current = false;
      setBusyState(false);
      setState(null);
      setError("");
      setSyncedAt(null);
    }
    if (!meetingId) {
      setDraft({ ...EMPTY_LIVE_ASSIST_DRAFT, agendaItems: [], agendaEdits: [] });
      return;
    }
    setDraft(readPlannedLiveAssistDraft(meetingId));
    const controller = new AbortController();
    let timer: number | null = null;
    const scheduleNext = (delayMs: number) => {
      if (controller.signal.aborted) return;
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => void refresh(), delayMs);
    };
    const refresh = async () => {
      if (busyRef.current) {
        if (phase === "live") scheduleNext(5000);
        return;
      }
      const ticket = ++requestSerialRef.current;
      try {
        const previous = stateRef.current;
        let next = previous
          ? await readLiveMeetingState(meetingId, controller.signal)
          : await readAllLiveMeetingState(meetingId, controller.signal);
        let reloadHistory = !previous;
        if (
          previous &&
          next.configured &&
          (!previous.configured ||
            previous.archive_count !== next.archive_count ||
            (!previous.source_notice && !!next.source_notice))
        ) {
          next = await readAllLiveMeetingState(meetingId, controller.signal);
          reloadHistory = true;
        }
        if (!controller.signal.aborted && ticket === requestSerialRef.current) {
          publish(next, !reloadHistory);
          setError("");
          const finalizingPost =
            phase === "post" &&
            next.configured &&
            Boolean(next.final) &&
            next.final !== "complete";
          if (phase === "live" || finalizingPost) {
            scheduleNext(5000);
          }
        }
      } catch (reason) {
        if (!controller.signal.aborted && ticket === requestSerialRef.current) {
          if (phase === "live" || stateRef.current?.configured) {
            setError(reason instanceof Error ? reason.message : "Could not load Live Assist state");
          }
          const current = stateRef.current;
          if (
            phase === "live" ||
            (phase === "post" && current?.configured && Boolean(current.final) && current.final !== "complete")
          ) {
            scheduleNext(5000);
          }
        }
      }
    };
    void refresh();
    return () => {
      controller.abort();
      if (timer != null) window.clearTimeout(timer);
      requestSerialRef.current++;
    };
  }, [meetingId, phase, publish]);

  const syncDraft = useCallback(
    async (id: string, initial: LiveMeetingStateSnapshot) => {
      let current = initial;
      let pending = readPlannedLiveAssistDraft(id);
      if (!mountedRef.current || activeIdRef.current !== id) return;
      setDraft(pending);
      const isStillTarget = () => mountedRef.current && activeIdRef.current === id;
      const commit = async (action: string, payload: unknown) => {
        requestSerialRef.current++;
        current = await postLiveMeetingStateAction(id, action, payload);
        if (!isStillTarget()) return false;
        publish(current, true, false);
        return true;
      };
      if (pending.goal !== null) {
        const goal = pending.goal;
        if (!(await commit("edit", { id: "goal", expected_revision: current.goal?.revision || 0, patch: { text: goal } }))) {
          return;
        }
        pending = { ...pending, goal: null };
        writePlannedLiveAssistDraft(id, pending);
        setDraft(pending);
      }
      for (const item of [...pending.agendaItems]) {
        if (!isStillTarget()) return;
        if (!(await commit("add", { type: "agenda", text: item.text, details: {} }))) return;
        pending = { ...pending, agendaItems: pending.agendaItems.filter((candidate) => candidate.id !== item.id) };
        writePlannedLiveAssistDraft(id, pending);
        setDraft(pending);
      }
      for (const item of [...pending.agendaEdits]) {
        if (!isStillTarget()) return;
        const revision = current.items?.find((candidate) => candidate.id === item.id)?.revision ?? item.revision;
        if (!(await commit("edit", { id: item.id, expected_revision: revision, patch: { text: item.text } }))) return;
        pending = { ...pending, agendaEdits: pending.agendaEdits.filter((candidate) => candidate.id !== item.id) };
        writePlannedLiveAssistDraft(id, pending);
        setDraft(pending);
      }
    },
    [publish],
  );

  const enable = useCallback(async () => {
    const id = activeIdRef.current;
    const current = stateRef.current;
    if (!id || !current?.can_configure || current.enabled || busyRef.current) return;
    setBusy(true);
    setError("");
    try {
      requestSerialRef.current++;
      const nextEnabled = await postLiveMeetingStateAction(id, "configure", {
        enabled: true,
        ...(!current.configured ? { timezone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {}),
      });
      if (!mountedRef.current || activeIdRef.current !== id) return;
      publish(nextEnabled, true, false);
      onEnabledRef.current?.();
      await syncDraft(id, nextEnabled);
    } catch (reason) {
      if (mountedRef.current && activeIdRef.current === id) {
        setError(reason instanceof Error ? reason.message : "Could not enable Live Assist");
      }
    } finally {
      if (mountedRef.current && activeIdRef.current === id) {
        setBusy(false);
      }
    }
  }, [publish, setBusy, syncDraft]);

  const retryDraft = useCallback(async () => {
    const id = activeIdRef.current;
    const current = stateRef.current;
    if (!id || !current?.configured || current.readonly || busyRef.current) return;
    setBusy(true);
    setError("");
    try {
      await syncDraft(id, current);
    } catch (reason) {
      if (mountedRef.current && activeIdRef.current === id) {
        setError(reason instanceof Error ? reason.message : "Could not sync planned Live Assist edits");
      }
    } finally {
      if (mountedRef.current && activeIdRef.current === id) {
        setBusy(false);
      }
    }
  }, [setBusy, syncDraft]);

  const runAction = useCallback(
    async (action: string, payload: unknown) => {
      const id = activeIdRef.current;
      if (!id || busyRef.current) return false;
      setBusy(true);
      setError("");
      try {
        requestSerialRef.current++;
        const nextSnapshot = await postLiveMeetingStateAction(id, action, payload);
        if (!mountedRef.current || activeIdRef.current !== id) return false;
        publish(nextSnapshot, true, false);
        const request =
          payload && typeof payload === "object"
            ? (payload as { id?: string; patch?: { status?: string } })
            : {};
        if (action === "edit" && request.id && request.patch?.status === "withdrawn" && stateRef.current) {
          const next = {
            ...stateRef.current,
            items: (stateRef.current.items || []).filter((item) => item.id !== request.id),
          };
          stateRef.current = next;
          setState(next);
        }
        return true;
      } catch (reason) {
        if (mountedRef.current && activeIdRef.current === id) {
          setError(reason instanceof Error ? reason.message : "Could not save Live Assist state");
        }
        return false;
      } finally {
        if (mountedRef.current && activeIdRef.current === id) {
          setBusy(false);
        }
      }
    },
    [publish, setBusy],
  );

  return {
    state,
    enabled,
    error,
    busy,
    syncedAt,
    draft,
    enable,
    retryDraft,
    runAction,
  };
}
