"use client";
/** RoutineQueuePanel — Upcoming execution queue docked inside RoutinesView.
 *  Sorts enabled routines by next_run ascending with live countdown badges and 1-click pause. */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { WebIcon } from "./Icons";
import { emitWebToast } from "./lucian/webToast";
import { presentError } from "../surfaces/apiClient";
import { listRoutines, setRoutineEnabled, type Routine } from "../surfaces/routinesApi";
import styles from "./RoutineQueuePanel.module.css";

export function formatRelativeCountdown(nextRunSec: number, nowMs: number): string {
  const diffSec = Math.round(nextRunSec - nowMs / 1000);
  if (diffSec <= 45) return "Due now";
  const mins = Math.round(diffSec / 60);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `in ${hours}h ${remMins}m` : `in ${hours}h`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "Tomorrow";
  return `in ${days}d`;
}

function formatScheduledTime(r: Routine): string {
  if (!r.next_run) return "Not scheduled";
  try {
    return new Date(r.next_run * 1000).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: r.timezone || "UTC",
      timeZoneName: "short",
    });
  } catch {
    return new Date(r.next_run * 1000).toLocaleString();
  }
}

export interface RoutineQueuePanelProps {
  revision: number;
  onMutated: () => void;
}

export function RoutineQueuePanel({ revision, onMutated }: RoutineQueuePanelProps) {
  const [routines, setRoutines] = useState<Routine[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [pausingId, setPausingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const pausingRef = useRef(false);
  const bodyId = useId();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const rows = await listRoutines();
      if (!mountedRef.current || seq !== refreshSeqRef.current) return;
      setRoutines(rows);
      setLoaded(true);
    } catch {
      // RoutinesBoard already surfaces load errors loudly; keep queue fail-soft.
    }
  }, []);

  useEffect(() => {
    void refresh();
    const tick = window.setInterval(() => setNowMs(Date.now()), 30_000);
    const onFocus = () => void refresh();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener("focus", onFocus);
    };
  }, [refresh, revision]);

  const upcoming = useMemo(
    () =>
      routines
        .filter((r) => r.enabled && typeof r.next_run === "number" && Number.isFinite(r.next_run))
        .sort((a, b) => (a.next_run ?? 0) - (b.next_run ?? 0)),
    [routines],
  );
  const pausedCount = useMemo(() => routines.filter((r) => !r.enabled).length, [routines]);

  const handlePause = useCallback(
    async (routine: Routine) => {
      if (pausingRef.current || routine.editable === false) return;
      pausingRef.current = true;
      setPausingId(routine.id);
      try {
        await setRoutineEnabled(routine.id, false, routine.expected_sha256);
        emitWebToast({ message: `Paused “${routine.name}”`, tone: "info" });
        await refresh();
        if (mountedRef.current) onMutated();
      } catch (err) {
        emitWebToast({ message: presentError(err).headline, tone: "error" });
      } finally {
        pausingRef.current = false;
        if (mountedRef.current) setPausingId(null);
      }
    },
    [onMutated, refresh],
  );

  if (!loaded || routines.length === 0) return null;
  const hiddenCount = Math.max(0, upcoming.length - 6);

  return (
    <section
      className={styles.panel}
      aria-label="Upcoming routine queue"
      data-testid="routine-queue-panel"
    >
      <button
        type="button"
        className={styles.header}
        aria-expanded={!collapsed}
        aria-controls={bodyId}
        onClick={() => setCollapsed((v) => !v)}
      >
        <span className={styles.headerLeft}>
          <span className={styles.iconWrap} aria-hidden="true">
            <WebIcon name="clock" size={14} />
          </span>
          <span className={styles.title}>Upcoming run queue</span>
          <span className={styles.countPill}>{upcoming.length} scheduled</span>
          {pausedCount > 0 && (
            <span className={styles.mutedPill}>{pausedCount} paused</span>
          )}
        </span>
        <span className={`${styles.chevron} ${!collapsed ? styles.chevronOpen : ""}`} aria-hidden="true">
          <WebIcon name="chevronDown" size={13} />
        </span>
      </button>

      {!collapsed && (
        <div id={bodyId} className={styles.body}>
          {upcoming.length === 0 ? (
            <div className={styles.empty}>All routines are currently paused.</div>
          ) : (
            <>
              <ol className={styles.list}>
                {upcoming.slice(0, 6).map((r, idx) => (
                  <li key={r.id} className={styles.row}>
                    <span className={`${styles.rank} ${idx === 0 ? styles.rankNext : ""}`}>
                      {idx === 0 ? "Next" : `#${idx + 1}`}
                    </span>
                    <span className={styles.copy}>
                      <span className={styles.name}>{r.name}</span>
                      <span className={styles.meta}>
                        <span>{formatScheduledTime(r)}</span>
                        {r.workspace_label && <span>· {r.workspace_label}</span>}
                      </span>
                    </span>
                    <span className={styles.countdown}>
                      {formatRelativeCountdown(r.next_run!, nowMs)}
                    </span>
                    <button
                      type="button"
                      className={styles.pauseBtn}
                      disabled={Boolean(pausingId) || r.editable === false}
                      aria-label={`Pause ${r.name}`}
                      title={
                        r.editable === false
                          ? "Legacy routine cannot be paused from the queue"
                          : "Pause routine"
                      }
                      onClick={() => void handlePause(r)}
                    >
                      <WebIcon name="pause" size={12} />
                      <span>{pausingId === r.id ? "Pausing…" : "Pause"}</span>
                    </button>
                  </li>
                ))}
              </ol>
              {hiddenCount > 0 && (
                <div className={styles.moreNote}>
                  +{hiddenCount} more scheduled in table below
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
