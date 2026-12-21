"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { CalendarDays, ChevronDown, Clock, Settings2, Sparkles, Timer } from "lucide-react";
import { presentError } from "../surfaces/apiClient";
import { ROUTINES_CHANGED_EVENT, createWorkspaceRoutine } from "../surfaces/routinesApi";
import { LucianRadioCards } from "./lucian/LucianRadioCards";
import { emitWebToast } from "./lucian/webToast";
import styles from "./automationSentence.module.css";

function routineTimeZone(value: string): string {
  // Some browsers return this legacy alias, which the staging API rejects.
  return value === "Asia/Saigon" ? "Asia/Ho_Chi_Minh" : value;
}

interface ActionPreset {
  id: string;
  label: string;
  name: string;
  prompt: string;
}

const ACTION_PRESETS: ReadonlyArray<ActionPreset> = [
  {
    id: "meetings-tasks",
    label: "summarize meetings & overdue tasks",
    name: "Weekly meetings & tasks brief",
    prompt: "Summarize key decisions from recent meetings and list my overdue or high-priority open tasks with deadlines.",
  },
  {
    id: "morning-brief",
    label: "prepare a daily morning briefing",
    name: "Daily morning briefing",
    prompt: "Prepare a concise morning briefing covering today's upcoming meetings, open tasks due soon, and top follow-ups.",
  },
  {
    id: "action-audit",
    label: "audit open action items & owners",
    name: "Open action items check",
    prompt: "Review all open action items across recent meetings, flag stalled owners, and suggest next follow-up messages.",
  },
  {
    id: "workspace-digest",
    label: "compile a weekly workspace digest",
    name: "Weekly workspace digest",
    prompt: "Compile a weekly digest of updated Knowledge pages, completed tasks, and decisions made across my workspace.",
  },
];

const COMMON_TIMEZONES = [
  "Asia/Ho_Chi_Minh",
  "Asia/Singapore",
  "Asia/Tokyo",
  "UTC",
  "America/New_York",
  "America/Los_Angeles",
  "Europe/London",
];

function resolvePreviewCron(schedule: string, dailyTime: string, customCron: string): string {
  if (!schedule) return "";
  if (schedule === "custom") return customCron.trim();
  if (schedule === "daily") {
    const match = /^(\d{1,2}):(\d{2})$/.exec(dailyTime.trim());
    if (!match) return "";
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return "";
    }
    return `${minute} ${hour} * * *`;
  }
  return schedule;
}

export function RoutineCreateDialog({ request = "", onClose, onSaved }: {
  request?: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const mountedRef = useRef(true);
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("");
  const [dailyTime, setDailyTime] = useState("");
  const [customCron, setCustomCron] = useState("");
  const [timezone, setTimezone] = useState(() => routineTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"));
  const [prompt, setPrompt] = useState(request);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    mountedRef.current = true;
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => {
      mountedRef.current = false;
      if (element?.open) element.close();
    };
  }, []);

  const cadenceValue = useMemo(() => {
    if (!schedule) return "";
    if (schedule === "custom") {
      const trimmed = customCron.trim();
      if (trimmed === "0 9 * * 1" || trimmed === "0 17 * * 5") return trimmed;
      return "custom";
    }
    return schedule;
  }, [customCron, schedule]);

  const matchedPresetId = useMemo(() => {
    const clean = prompt.trim();
    const found = ACTION_PRESETS.find((p) => p.prompt === clean);
    return found?.id ?? "";
  }, [prompt]);

  const timezoneOptions = useMemo(() => {
    const norm = routineTimeZone(timezone.trim() || "UTC");
    return COMMON_TIMEZONES.includes(norm) ? COMMON_TIMEZONES : [norm, ...COMMON_TIMEZONES];
  }, [timezone]);

  const previewCron = resolvePreviewCron(schedule, dailyTime, customCron);

  const handleCadenceChange = (next: string) => {
    setError("");
    if (!next) {
      setSchedule("");
      return;
    }
    if (next === "0 9 * * 1" || next === "0 17 * * 5") {
      setSchedule("custom");
      setCustomCron(next);
      return;
    }
    if (next === "daily") {
      setSchedule("daily");
      if (!dailyTime) setDailyTime("09:00");
      return;
    }
    setSchedule(next);
  };

  const handleActionPresetChange = (presetId: string) => {
    const preset = ACTION_PRESETS.find((p) => p.id === presetId);
    if (!preset) return;
    setPrompt(preset.prompt);
    if (!name.trim() || ACTION_PRESETS.some((p) => p.name === name.trim())) {
      setName(preset.name);
    }
  };

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !name.trim() || !schedule || !timezone.trim() || !prompt.trim()) return;
    let cron = schedule;
    if (schedule === "custom") cron = customCron.trim();
    if (schedule === "daily") {
      if (!dailyTime) return;
      const match = /^(\d{1,2}):(\d{2})$/.exec(dailyTime.trim());
      const hour = match ? Number(match[1]) : Number.NaN;
      const minute = match ? Number(match[2]) : Number.NaN;
      if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
        setError("Enter a valid time of day (HH:MM).");
        return;
      }
      cron = `${minute} ${hour} * * *`;
    }
    if (!cron) return;
    setSaving(true);
    setError("");
    try {
      const result = await createWorkspaceRoutine({
        name: name.trim(), cron: cron.trim(), timezone: routineTimeZone(timezone.trim()), prompt: prompt.trim(),
      });
      if (!result.id || !result.path) throw new Error("This server does not support saving workspace routines.");
      if (!mountedRef.current) return;
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(ROUTINES_CHANGED_EVENT));
      }
      emitWebToast(result.scheduled
        ? "Routine saved and scheduled."
        : { message: "Routine saved. Check Next run in Routines to confirm scheduling.", tone: "info" });
      onSaved();
    } catch (err) {
      if (!mountedRef.current) return;
      setError(presentError(err).headline);
      setSaving(false);
    }
  }

  const customPromptPreview = prompt.trim()
    ? prompt.trim().length > 34
      ? `${prompt.trim().slice(0, 33)}…`
      : prompt.trim()
    : "choose a workflow";

  return (
    <dialog ref={dialog} className="tina-web-modal tina-web-meeting-workspace-dialog"
      aria-labelledby="create-routine-title"
      onCancel={(event) => { event.preventDefault(); if (!saving) onClose(); }}>
      <form onSubmit={(event) => void submit(event)}>
        <div className="tina-web-modal-head"><h2 id="create-routine-title">Create routine</h2></div>
        <div className="tina-web-modal-body">
          <section className={styles.card} data-testid="automation-sentence" aria-label="Automation sentence">
            <span className={styles.eyebrow}>
              <Sparkles size={12} strokeWidth={1.9} aria-hidden="true" />
              <span>Automation sentence</span>
            </span>
            <p className={styles.sentence}>
              <span>Every</span>
              <span className={styles.pillWrap}>
                <select
                  aria-label="Automation cadence"
                  className={`${styles.pillSelect} ${!cadenceValue ? styles.pillSelectMuted : ""}`}
                  value={cadenceValue}
                  disabled={saving}
                  onChange={(e) => handleCadenceChange(e.target.value)}
                >
                  <option value="">choose a schedule</option>
                  <option value="0 9 * * 1">Monday at 09:00</option>
                  <option value="daily">day</option>
                  <option value="0 * * * *">hour</option>
                  <option value="*/5 * * * *">5 minutes</option>
                  <option value="0 17 * * 5">Friday at 17:00</option>
                  <option value="custom">custom cron</option>
                </select>
                <span className={styles.pillChevron} aria-hidden="true">
                  <ChevronDown size={13} strokeWidth={2} />
                </span>
              </span>
              {schedule === "daily" && (
                <>
                  <span>at</span>
                  <span className={styles.pillWrap}>
                    <input
                      type="time"
                      aria-label="Automation time"
                      className={styles.pillTime}
                      value={dailyTime}
                      disabled={saving}
                      onChange={(e) => setDailyTime(e.target.value)}
                    />
                  </span>
                </>
              )}
              <span>, Tina will</span>
              <span className={styles.pillWrap}>
                <select
                  aria-label="Automation action"
                  className={`${styles.pillSelect} ${!prompt.trim() ? styles.pillSelectMuted : ""}`}
                  value={matchedPresetId}
                  disabled={saving}
                  onChange={(e) => handleActionPresetChange(e.target.value)}
                >
                  <option value="">{customPromptPreview}</option>
                  {ACTION_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
                <span className={styles.pillChevron} aria-hidden="true">
                  <ChevronDown size={13} strokeWidth={2} />
                </span>
              </span>
              <span>in</span>
              <span className={styles.pillWrap}>
                <select
                  aria-label="Automation timezone"
                  className={styles.pillSelect}
                  value={routineTimeZone(timezone.trim() || "UTC")}
                  disabled={saving}
                  onChange={(e) => setTimezone(e.target.value)}
                >
                  {timezoneOptions.map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
                <span className={styles.pillChevron} aria-hidden="true">
                  <ChevronDown size={13} strokeWidth={2} />
                </span>
              </span>
              <span>.</span>
            </p>
            <div className={styles.summaryRow}>
              <span>Runs in your active private workspace</span>
              {previewCron && <code className={styles.cronChip}>{previewCron}</code>}
            </div>
          </section>

          <label className="tina-web-field">Routine name
            <input required maxLength={120} value={name} disabled={saving} onChange={(event) => setName(event.target.value)} />
          </label>
          <div className="tina-web-field">
            <span>Schedule</span>
            <LucianRadioCards ariaLabel="Schedule" required value={schedule || null} disabled={saving}
              onChange={setSchedule} options={[
                { value: "*/5 * * * *", label: "Every 5 minutes", icon: <Timer /> },
                { value: "0 * * * *", label: "Every hour", icon: <Clock /> },
                { value: "daily", label: "Daily at a set time", icon: <CalendarDays /> },
                { value: "custom", label: "Custom cron", icon: <Settings2 /> },
              ]} />
          </div>
          {schedule === "daily" && (
            <label className="tina-web-field">Time of day
              <input type="time" required value={dailyTime} disabled={saving} onChange={(event) => setDailyTime(event.target.value)} />
            </label>
          )}
          {schedule === "custom" && (
            <label className="tina-web-field">Cron schedule
              <input required placeholder="*/5 * * * *" value={customCron} disabled={saving} onChange={(event) => setCustomCron(event.target.value)} />
            </label>
          )}
          <label className="tina-web-field">IANA time zone
            <input required value={timezone} disabled={saving} onChange={(event) => setTimezone(event.target.value)} />
          </label>
          <label className="tina-web-field">Task instructions
            <textarea required rows={4} maxLength={50000} value={prompt} disabled={saving}
              onChange={(event) => setPrompt(event.target.value)} />
          </label>
          {error && <p role="alert">{error}</p>}
          <div className="tina-web-modal-actions">
            <button className="tina-web-btn-ghost" type="button" onClick={onClose} disabled={saving}>Cancel</button>
            <button className="tina-web-btn-primary" type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save and enable"}
            </button>
          </div>
        </div>
      </form>
    </dialog>
  );
}
