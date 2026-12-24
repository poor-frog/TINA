"use client";
// Lucian UX/UI Prompt #295 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#295
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { WebIcon } from "../Icons";
import { MeetingPlatformIcon } from "../MeetingPlatformIcon";
import { DateTimePicker } from "../../ui-kit/DateTimePicker";
import { LucianLinkInput } from "./LucianLinkInput";
import {
  LucianPaperPlaneButton,
  LucianPaperPlaneSky,
  PAPER_PLANE_FLIGHT_MS,
  canAnimatePaperPlane,
  type PaperPlaneState,
} from "./LucianPaperPlaneButton";
import { LucianLoadingButton } from "./LucianLoadingButton";
import { LucianInlineAlert } from "./LucianInlineAlert";
import { LucianSwitch } from "./LucianFormControls";
import { emitWebToast } from "./webToast";
import { parseMeetingInput, meetingUrlFor, type Platform } from "../../surfaces/meetingId";
import { getJitsiHosts } from "../../surfaces/jitsiHosts";
import { defaultBotName } from "../../surfaces/defaultBotName";
import { readApiFailure } from "../../surfaces/apiClient";
import { presentMeetingActionFailure } from "../../surfaces/meeting";
import { refreshMeetings, seedLiveMeetingFromResponse } from "../../surfaces/liveMeetings";
import { createPlannedMeeting } from "../../surfaces/plannedApi";
import "./lucian-295.css";

export type CaptureModalMode = "live" | "schedule";

const SUPPORTED_PLATFORMS: Array<{ id: Platform; shortLabel: string; label: string }> = [
  { id: "google_meet", shortLabel: "Meet", label: "Google Meet" },
  { id: "zoom", shortLabel: "Zoom", label: "Zoom" },
  { id: "teams", shortLabel: "Teams", label: "Microsoft Teams" },
  { id: "jitsi", shortLabel: "Jitsi", label: "Jitsi Meet" },
  { id: "discord", shortLabel: "Discord", label: "Discord" },
];

const AUTO_JOIN_TIME_FORMAT = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZoneName: "shortOffset",
});

function formatAutoJoinHint(checked: boolean, scheduledAt: string): string {
  if (!checked) return "You can still launch TINA manually from the meeting workspace.";
  const time = new Date(scheduledAt);
  if (Number.isFinite(time.getTime())) {
    return `Scheduled auto-join: ${AUTO_JOIN_TIME_FORMAT.format(time)}.`;
  }
  return "Pick a scheduled time above so TINA knows when to enter.";
}

/**
 * Adaptive Capture Meeting modal (#295) combining:
 * - #295 sliding pill switcher + smooth grid-template-rows conditional fold/unfold
 * - #434 live-validated meeting link input with Paste action, shake on invalid, mint check on valid
 * - #005 paper-plane send button + modal-wide flight loop for dispatching the TINA bot
 * - #438 loading-to-done button for Save meeting plan
 * - #433 stretchy switch for Let TINA join automatically
 * - #072 collapsing inline alert for API/validation errors
 */
export function LucianCaptureModal({
  initialMode = "live",
  meetingsOnly = false,
  onClose,
  onCaptured,
}: {
  initialMode?: CaptureModalMode;
  meetingsOnly?: boolean;
  onClose: () => void;
  onCaptured: (meetingId?: string, opts?: { startBrief?: boolean }) => void;
}) {
  const titleId = useId();
  const modalRef = useRef<HTMLDivElement>(null);
  const planeOriginRef = useRef<HTMLSpanElement>(null);
  const planeTargetRef = useRef<HTMLSpanElement | null>(null);
  const platformPillRefs = useRef<Partial<Record<Platform, HTMLSpanElement | null>>>({});
  const liveRadioRef = useRef<HTMLButtonElement>(null);
  const scheduleRadioRef = useRef<HTMLButtonElement>(null);
  const unmountedRef = useRef(false);
  const editingScheduleRef = useRef(false);
  const backdropMouseDownRef = useRef(false);
  const foldTimerRef = useRef<number | null>(null);
  const settleTimerRef = useRef<number | null>(null);
  const rafRef = useRef<number | null>(null);
  const raf2Ref = useRef<number | null>(null);
  const flightTimersRef = useRef<number[]>([]);

  const [mode, setMode] = useState<CaptureModalMode>(initialMode);
  const [renderSchedule, setRenderSchedule] = useState<boolean>(initialMode === "schedule");
  const [scheduleExpanded, setScheduleExpanded] = useState<boolean>(initialMode === "schedule");
  const [scheduleSettled, setScheduleSettled] = useState<boolean>(initialMode === "schedule");

  const [urlInput, setUrlInput] = useState("");
  const [titleInput, setTitleInput] = useState("");
  const [scheduledAt, setScheduledAt] = useState(() => {
    const nextHour = new Date(Date.now() + 3600_000);
    nextHour.setSeconds(0, 0);
    return nextHour.toISOString();
  });
  const [editingSchedule, setEditingSchedule] = useState(false);
  const [autoJoin, setAutoJoin] = useState(true);
  const [jitsiHosts, setJitsiHosts] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shakeSignal, setShakeSignal] = useState(0);
  const [planeState, setPlaneState] = useState<PaperPlaneState>("idle");
  const [planeLaunchCount, setPlaneLaunchCount] = useState(0);
  const [flightPlatform, setFlightPlatform] = useState<Platform | null>(null);
  const [arrivedPlatform, setArrivedPlatform] = useState<Platform | null>(null);

  const modeLocked = busy || planeState === "fly" || planeState === "done";

  useEffect(() => {
    editingScheduleRef.current = editingSchedule;
  }, [editingSchedule]);

  const clearFoldTimers = useCallback(() => {
    if (foldTimerRef.current !== null) {
      window.clearTimeout(foldTimerRef.current);
      foldTimerRef.current = null;
    }
    if (settleTimerRef.current !== null) {
      window.clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (raf2Ref.current !== null) {
      window.cancelAnimationFrame(raf2Ref.current);
      raf2Ref.current = null;
    }
  }, []);

  const clearFlightTimers = useCallback(() => {
    for (const id of flightTimersRef.current) {
      window.clearTimeout(id);
    }
    flightTimersRef.current = [];
  }, []);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearFoldTimers();
      clearFlightTimers();
    };
  }, [clearFoldTimers, clearFlightTimers]);

  useEffect(() => {
    clearFoldTimers();
    setMode(initialMode);
    setEditingSchedule(false);
    const isSchedule = initialMode === "schedule";
    setRenderSchedule(isSchedule);
    setScheduleExpanded(isSchedule);
    setScheduleSettled(isSchedule);
  }, [initialMode, clearFoldTimers]);

  useEffect(() => {
    let active = true;
    void getJitsiHosts()
      .then((hosts) => {
        if (active) setJitsiHosts(hosts);
      })
      .catch(() => undefined);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (e.defaultPrevented || editingScheduleRef.current) return;
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      active = false;
      window.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const switchMode = useCallback(
    (next: CaptureModalMode) => {
      if (next === mode || modeLocked) return;
      clearFoldTimers();
      setMode(next);
      setError(null);
      const shouldAnimate = canAnimatePaperPlane();
      if (next === "live") {
        setEditingSchedule(false);
        setScheduleSettled(false);
        setScheduleExpanded(false);
        if (!shouldAnimate) {
          setRenderSchedule(false);
        } else {
          foldTimerRef.current = window.setTimeout(() => {
            foldTimerRef.current = null;
            setRenderSchedule(false);
          }, 320);
        }
      } else {
        const alreadyMounted = renderSchedule;
        setRenderSchedule(true);
        if (!shouldAnimate) {
          setScheduleExpanded(true);
          setScheduleSettled(true);
        } else {
          setScheduleSettled(false);
          const expand = () => {
            setScheduleExpanded(true);
            settleTimerRef.current = window.setTimeout(() => {
              settleTimerRef.current = null;
              setScheduleSettled(true);
            }, 360);
          };
          if (alreadyMounted) {
            // Reversing a mid-flight collapse: a single rAF resumes smoothly from current height.
            rafRef.current = window.requestAnimationFrame(() => {
              rafRef.current = null;
              expand();
            });
          } else {
            // Double rAF guarantees the browser paints the 0fr initial frame before transitioning to 1fr.
            rafRef.current = window.requestAnimationFrame(() => {
              rafRef.current = null;
              raf2Ref.current = window.requestAnimationFrame(() => {
                raf2Ref.current = null;
                expand();
              });
            });
          }
        }
      }
    },
    [mode, modeLocked, renderSchedule, clearFoldTimers],
  );

  const handleSegmentKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (modeLocked) return;
    if (e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "End") {
      e.preventDefault();
      switchMode("schedule");
      scheduleRadioRef.current?.focus();
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp" || e.key === "Home") {
      e.preventDefault();
      switchMode("live");
      liveRadioRef.current?.focus();
    }
  };

  const parsed = parseMeetingInput(urlInput, jitsiHosts);

  const submitLive = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (!parsed) {
      setShakeSignal((n) => n + 1);
      setError("Paste a valid Google Meet, Zoom, Microsoft Teams, Jitsi, or Discord link/code.");
      return;
    }

    const animateFlight = canAnimatePaperPlane();
    const startedAt = Date.now();
    clearFlightTimers();
    setBusy(true);
    setError(null);
    setArrivedPlatform(null);
    setFlightPlatform(parsed.platform);
    planeTargetRef.current = platformPillRefs.current[parsed.platform] ?? null;
    setPlaneState("fly");
    if (animateFlight) {
      setPlaneLaunchCount((n) => n + 1);
    }

    try {
      const response = await fetch("/api/bots", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: parsed.platform,
          native_meeting_id: parsed.native_meeting_id,
          meeting_url: meetingUrlFor(parsed, urlInput),
          bot_name: defaultBotName(),
        }),
      });
      if (!response.ok) throw await readApiFailure(response);
      const data = (await response.json().catch(() => ({}))) as {
        id?: number | string;
        meeting_id?: number | string;
      };
      const seededId = seedLiveMeetingFromResponse(data);
      refreshMeetings();
      const targetId =
        seededId ??
        (data.meeting_id != null
          ? String(data.meeting_id)
          : data.id != null
            ? String(data.id)
            : undefined);

      if (unmountedRef.current) return;

      const finishCapture = () => {
        if (unmountedRef.current) return;
        setBusy(false);
        setArrivedPlatform(null);
        emitWebToast("TINA bot is joining the meeting");
        onCaptured(targetId);
      };

      if (!animateFlight) {
        setPlaneState("done");
        finishCapture();
        return;
      }

      const elapsed = Date.now() - startedAt;
      const waitForLoop = Math.max(0, PAPER_PLANE_FLIGHT_MS - elapsed);
      const doneTimer = window.setTimeout(() => {
        if (unmountedRef.current) return;
        setPlaneState("done");
        const closeTimer = window.setTimeout(finishCapture, 380);
        flightTimersRef.current.push(closeTimer);
      }, waitForLoop);
      flightTimersRef.current.push(doneTimer);
    } catch (err) {
      if (unmountedRef.current) return;
      setBusy(false);
      setArrivedPlatform(null);
      setError(presentMeetingActionFailure(err));
      setPlaneState("back");
      const resetTimer = window.setTimeout(() => {
        if (!unmountedRef.current) setPlaneState("idle");
      }, 620);
      flightTimersRef.current.push(resetTimer);
    }
  };

  const scheduleMeeting = async (startBrief: boolean) => {
    if (busy || editingSchedule) return;
    if (!titleInput.trim() && !urlInput.trim()) {
      setError("Provide a meeting title or a meeting link.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const created = await createPlannedMeeting({
        title: titleInput.trim() || null,
        meeting_url: urlInput.trim() || null,
        scheduled_at: scheduledAt || null,
        auto_join: autoJoin,
      });
      if (unmountedRef.current) return;
      refreshMeetings();
      emitWebToast(startBrief ? "Meeting scheduled — starting brief" : "Meeting scheduled");
      onCaptured(created?.id != null ? String(created.id) : undefined, { startBrief });
    } catch (err) {
      if (unmountedRef.current) return;
      setError(presentMeetingActionFailure(err));
    } finally {
      if (!unmountedRef.current) setBusy(false);
    }
  };

  const submitSchedule = async (e: FormEvent) => {
    e.preventDefault();
    await scheduleMeeting(false);
  };

  return (
    <div
      className={`tina-web-backdrop u295-backdrop ${editingSchedule ? "tina-web-backdrop-schedule" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label="Capture meeting"
      onMouseDown={(e) => {
        backdropMouseDownRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = backdropMouseDownRef.current;
        backdropMouseDownRef.current = false;
        if (startedOnBackdrop && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={modalRef}
        className="ux tina-web-modal u295-modal"
        data-testid="lucian-capture-modal"
        data-mode={mode}
        onClick={(e) => e.stopPropagation()}
      >
        <LucianPaperPlaneSky
          stageRef={modalRef}
          originRef={planeOriginRef}
          targetRef={planeTargetRef}
          targetPlatform={flightPlatform}
          launchCount={planeLaunchCount}
          aborted={planeState === "back" || planeState === "idle"}
          onArrive={() => {
            if (!unmountedRef.current && flightPlatform) {
              setArrivedPlatform(flightPlatform);
            }
          }}
        />

        <div className="u295-head">
          <div className="u295-head-left">
            <span className="u295-emblem" aria-hidden="true">
              <WebIcon name="capture" size={18} />
            </span>
            <div className="u295-head-copy">
              <h2>Capture a meeting</h2>
              <p className="u295-sub">Send TINA live or schedule ahead with auto-join</p>
            </div>
          </div>
          <button
            type="button"
            className="tina-web-icon-btn u295-close"
            aria-label="Close"
            onClick={onClose}
          >
            <WebIcon name="close" size={16} />
          </button>
        </div>

        <form className="u295-form" onSubmit={mode === "live" ? submitLive : submitSchedule}>
          <div className="u295-scroll">
            <div className="u295-platforms" aria-label="Supported meeting platforms">
              {SUPPORTED_PLATFORMS.map((platform) => {
                const isActive = parsed?.platform === platform.id;
                const isDim = Boolean(parsed) && !isActive;
                return (
                  <span
                    key={platform.id}
                    ref={(el) => {
                      platformPillRefs.current[platform.id] = el;
                    }}
                    className="u295-plat"
                    data-platform={platform.id}
                    data-active={isActive ? "true" : undefined}
                    data-dim={isDim ? "true" : undefined}
                    data-arrived={arrivedPlatform === platform.id ? "true" : undefined}
                    title={platform.label}
                  >
                    <MeetingPlatformIcon platform={platform.id} size={22} />
                    <span>{platform.shortLabel}</span>
                  </span>
                );
              })}
            </div>

            <div className="u295-sg" role="radiogroup" aria-label="Capture mode">
              <span
                className="u295-pl"
                aria-hidden="true"
                style={{ transform: `translate3d(${mode === "schedule" ? "100%" : "0%"}, 0, 0)` }}
              />
              <button
                ref={liveRadioRef}
                type="button"
                role="radio"
                aria-checked={mode === "live"}
                tabIndex={mode === "live" ? 0 : -1}
                disabled={modeLocked}
                className="u295-tp"
                onClick={() => switchMode("live")}
                onKeyDown={handleSegmentKeyDown}
              >
                <WebIcon name="video" size={13} />
                <span>Join live now</span>
              </button>
              <button
                ref={scheduleRadioRef}
                type="button"
                role="radio"
                aria-checked={mode === "schedule"}
                tabIndex={mode === "schedule" ? 0 : -1}
                disabled={modeLocked}
                className="u295-tp"
                onClick={() => switchMode("schedule")}
                onKeyDown={handleSegmentKeyDown}
              >
                <WebIcon name="calendar" size={13} />
                <span>Plan / Schedule</span>
              </button>
            </div>

            {renderSchedule && (
              <div
                className={`u295-dy u295-dy-top ${scheduleExpanded ? "is-on" : ""} ${scheduleSettled ? "is-settled" : ""}`}
                aria-hidden={!scheduleExpanded}
              >
                <div>
                  <div className="u295-dy-inner u295-dy-inner-top">
                    <div className="u295-field">
                      <label className="u295-lb" htmlFor={titleId}>
                        Meeting title
                      </label>
                      <input
                        id={titleId}
                        className="u295-ip"
                        autoFocus={initialMode === "schedule"}
                        type="text"
                        disabled={busy}
                        value={titleInput}
                        onChange={(e) => {
                          setTitleInput(e.target.value);
                          setError(null);
                        }}
                        placeholder="Weekly Product Review"
                      />
                    </div>
                  </div>
                </div>
              </div>
            )}

            <LucianLinkInput
              label={mode === "live" ? "Meeting link or code" : "Meeting link"}
              optionalBadge={mode === "schedule" ? "Optional" : undefined}
              value={urlInput}
              parsed={parsed}
              autoFocus={initialMode === "live"}
              disabled={busy}
              shakeSignal={shakeSignal}
              placeholder={
                mode === "live"
                  ? "meet.google.com/abc-defg-hij or Zoom / Teams / Jitsi link"
                  : "https://meet.google.com/abc-defg-hij"
              }
              helpText={
                mode === "live"
                  ? "Paste a full URL or bare code (e.g. abc-defg-hij)"
                  : "Add a link now for auto-join, or attach one later in Prep"
              }
              onChange={(nextVal) => {
                setUrlInput(nextVal);
                setError(null);
              }}
            />

            {renderSchedule && (
              <div
                className={`u295-dy u295-dy-bottom ${scheduleExpanded ? "is-on" : ""} ${scheduleSettled || editingSchedule ? "is-settled" : ""}`}
                aria-hidden={!scheduleExpanded}
              >
                <div>
                  <div className="u295-dy-inner u295-dy-inner-bottom u295-dy-stack">
                    <div className="tina-web-field u295-field">
                      <label className="u295-lb" htmlFor="capture-scheduled-time">
                        Scheduled time
                      </label>
                      <DateTimePicker
                        id="capture-scheduled-time"
                        value={scheduledAt}
                        disabled={busy}
                        onChange={setScheduledAt}
                        onClear={() => setScheduledAt("")}
                        onOpenChange={setEditingSchedule}
                      />
                    </div>

                    <div className="u295-autojoin">
                      <LucianSwitch
                        checked={autoJoin}
                        disabled={busy}
                        onChange={(e) => setAutoJoin(e.target.checked)}
                        label="Let TINA join automatically"
                        className="u295-autojoin-row"
                      />
                      <p className="u295-autojoin-desc">
                        {formatAutoJoinHint(autoJoin, scheduledAt)}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>

          {error && (
            <div className="u295-alert-slot">
              <LucianInlineAlert
                tone="danger"
                role="alert"
                message={error}
                onDismiss={() => setError(null)}
              />
            </div>
          )}

          <div className="u295-foot">
            <div className="u295-foot-actions">
              <button
                type="button"
                className="u295-ghost-btn u295-cancel-btn"
                onClick={onClose}
              >
                Cancel
              </button>

              {mode === "live" ? (
                <span key="live-actions" className="u295-mode-actions">
                  <LucianPaperPlaneButton
                    label="Send TINA bot"
                    busyLabel="Sending bot…"
                    doneLabel="Bot dispatched"
                    state={planeState}
                    disabled={busy || !parsed}
                    originRef={planeOriginRef}
                  />
                </span>
              ) : (
                <span key="schedule-actions" className="u295-mode-actions">
                  {!meetingsOnly && (
                    <button
                      type="button"
                      className="u295-ghost-btn"
                      disabled={busy || editingSchedule}
                      onClick={() => void scheduleMeeting(true)}
                    >
                      <WebIcon name="sparkleSmall" size={14} />
                      <span>Save &amp; draft brief</span>
                    </button>
                  )}
                  <LucianLoadingButton
                    type="submit"
                    variant="primary"
                    label="Save meeting plan"
                    busyLabel="Scheduling…"
                    busy={busy}
                    failed={Boolean(error)}
                    disabled={busy || editingSchedule}
                  />
                </span>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
