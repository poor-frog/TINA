// Lucian UX/UI Prompt #401 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#401
// Lucian UX/UI Prompt #109 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#109
"use client";

import { useState, type CSSProperties, type ReactNode } from "react";
import { startGoogleCalendarLink } from "../lib/googleCalendarClient";
import styles from "./calendarWelcome.module.css";
import "./tokens.css";

export const CALENDAR_WELCOME_SETTINGS = "/?nav=settings&settingsWorkspace=personal&settingsSection=calendar";
export const CALENDAR_WELCOME_PENDING_KEY = "tina.calendar-welcome-oauth-pending";
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"] as const;
const HOURS = ["09:00", "10:00", "11:00", "12:00", "13:00", "14:00", "15:00"];
// Each slot is 30 minutes, starting at 09:00.
const SAMPLE_MEETINGS = [
  { day: "Mon", slot: 2, time: "09:30", title: "Team planning", featured: false },
  { day: "Wed", slot: 11, time: "14:00", title: "Project review", featured: true },
  { day: "Fri", slot: 3, time: "10:00", title: "Weekly wrap-up", featured: false },
] as const;

export function CalendarWelcome({
  googleIcon,
  initialError,
  callbackPath = CALENDAR_WELCOME_SETTINGS,
  onSkip,
}: {
  googleIcon: ReactNode;
  initialError: boolean;
  callbackPath?: string;
  onSkip: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError ? "Google Calendar wasn’t connected. Try again or skip for now." : "");

  const connect = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      try {
        sessionStorage.setItem(CALENDAR_WELCOME_PENDING_KEY, String(Date.now()));
      } catch { /* sessionStorage unavailable — query/cookie return path still works */ }
      await startGoogleCalendarLink(new URL(callbackPath, window.location.origin).href);
    } catch {
      try { sessionStorage.removeItem(CALENDAR_WELCOME_PENDING_KEY); } catch { /* noop */ }
      setError("Couldn’t open Google Calendar. Try again or skip for now.");
      setBusy(false);
    }
  };

  return (
    <main className={`tina-landing ${styles.screen}`}>
      <div className={styles.grain} aria-hidden="true" />
      <div className={styles.shell}>
        <header className={styles.topBar}>
          <div className={styles.brand}>
            <span className={styles.wordmarkBadge}>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src="/tina-logo.svg" width={20} height={20} alt="" />
            </span>
            <span className={styles.wordmarkName}>TINA</span>
          </div>
          <ol className={styles.stepTrack} aria-label="Setup steps">
            <li className={`${styles.stepPill} ${styles.stepPillActive}`} aria-current="step">
              <span>01</span>
              <span>Calendar</span>
            </li>
            <li className={styles.stepPill}>
              <span>02</span>
              <span>Extension</span>
            </li>
          </ol>
        </header>

        <div className={styles.layout}>
          <section className={styles.intro} aria-labelledby="calendar-welcome-title">
            <div className={styles.kicker}>
              <span className={styles.kickerDot} aria-hidden="true" />
              <span>STEP 01 · CALENDAR SYNC</span>
            </div>
            <h1 id="calendar-welcome-title">
              Connect your <span className={styles.titleSerif}>work</span>{" "}
              <span className={styles.titleAccent}>calendar</span>
            </h1>
            <p className={styles.summary}>See your upcoming meetings in TINA.</p>

            <ul className={styles.permissions}>
              <li>Calendar access is read-only.</li>
              <li>You choose which calendars to sync.</li>
            </ul>

            <div className={styles.actions}>
              <button
                type="button"
                className={styles.googleButton}
                disabled={busy}
                aria-busy={busy}
                onClick={connect}
              >
                <span className={styles.googleIcon} aria-hidden="true">
                  <span className={styles.googleMark}>{googleIcon}</span>
                  {busy && (
                    <svg className={styles.spinner} viewBox="0 0 20 20">
                      <circle cx="10" cy="10" r="8" stroke="var(--google-red, #ea4335)" />
                      <circle cx="10" cy="10" r="8" stroke="var(--google-blue, #4285f4)" strokeDashoffset="-12.57" />
                      <circle cx="10" cy="10" r="8" stroke="var(--google-yellow, #fbbc05)" strokeDashoffset="-25.13" />
                      <circle cx="10" cy="10" r="8" stroke="var(--google-green, #34a853)" strokeDashoffset="-37.7" />
                    </svg>
                  )}
                </span>
                {busy ? "Opening Google…" : "Connect Google Calendar"}
              </button>
              <button type="button" className={styles.skip} onClick={onSkip} disabled={busy}>
                Skip for now
              </button>
            </div>
            {error && <p className={styles.error} role="alert">{error}</p>}
          </section>

          <figure className={styles.preview}>
            <div className={styles.previewChrome}>
              <span className={styles.chromeDots} aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <figcaption>Sample week</figcaption>
              <span className={styles.chromeTag} aria-hidden="true">READ-ONLY</span>
            </div>
            <div className={styles.previewBody}>
              <div className={styles.week}>
                <div className={styles.weekdays} aria-hidden="true">
                  {WEEKDAYS.map(day => <span key={day}>{day}</span>)}
                </div>
                <div className={styles.hours} aria-hidden="true">
                  {HOURS.map(hour => <span key={hour}>{hour}</span>)}
                </div>
                <ol className={styles.events} role="list">
                  {SAMPLE_MEETINGS.map(({ day, slot, time, title, featured }) => (
                    <li
                      key={day}
                      className={featured ? styles.featuredEvent : undefined}
                      style={{ "--event-day": WEEKDAYS.indexOf(day) + 1, "--event-slot": slot } as CSSProperties}
                    >
                      <span className={styles.day}>{day}</span>
                      <time dateTime={time}>{time}</time>
                      <strong>{title}</strong>
                    </li>
                  ))}
                </ol>
              </div>
            </div>
          </figure>
        </div>
      </div>
    </main>
  );
}
