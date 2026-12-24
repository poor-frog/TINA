"use client";
/** MeetingsCalendarView — TINA-native month-view calendar inspired by BoardUI's calm card-tile
 *  calendar ergonomics (wide month switcher with Today chip, Notifications bell for live/24h
 *  upcoming meetings, grouped calendar-feed Inbox popover, gap-spaced rounded day tiles with soft
 *  pill event chips and `+N more` overflow, and a stacked-subcard Event Details popover with
 *  platform badge, meeting code, time/duration, pastel-avatar participants, Join link, and TINA
 *  lifecycle actions). Zero extra dependencies; inherits TINA's Graphite Emerald dark/light tokens. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowRight,
  Bell,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Clock,
  Globe,
  Inbox,
  Rss,
  Sparkles,
  Users,
  X,
} from "lucide-react";
import {
  CALENDAR_CONNECTIONS_CHANGED,
  listCalendarState,
  type CalendarConnection,
  type GoogleCalendarAccount,
} from "../surfaces/plannedApi";
import { meetingPhase, type MeetingMock } from "../surfaces/meetingModel";
import { fetchDurableTranscript } from "../surfaces/liveMeetings";
import { MeetingPlatformIcon, resolvePlatformVisual } from "./MeetingPlatformIcon";
import {
  formatShortDuration,
  meetingDurationMins,
  meetingTimestampMs,
} from "./meetingsFilter";
import styles from "./MeetingsCalendarView.module.css";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MAX_VISIBLE_CHIPS = 3;
const UPCOMING_WINDOW_MS = 24 * 60 * 60 * 1000;
const FEED_TONES = ["blue", "teal", "amber", "rose", "violet", "lime"] as const;
type AvatarTone = (typeof FEED_TONES)[number];

export interface CalendarDayCell {
  key: string;
  date: Date;
  day: number;
  inMonth: boolean;
  isToday: boolean;
}

export function localDayKey(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function startOfMonthDate(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

/** Build a Sunday-start grid of complete weeks covering `monthDate`. */
export function buildMonthGrid(monthDate: Date, today: Date = new Date()): CalendarDayCell[] {
  const year = monthDate.getFullYear();
  const month = monthDate.getMonth();
  const firstOfMonth = new Date(year, month, 1);
  const lastOfMonth = new Date(year, month + 1, 0);
  const startOffset = firstOfMonth.getDay();
  const endOffset = 6 - lastOfMonth.getDay();
  const totalDays = startOffset + lastOfMonth.getDate() + endOffset;
  const todayKey = localDayKey(today);

  const cells: CalendarDayCell[] = [];
  for (let i = 0; i < totalDays; i += 1) {
    const date = new Date(year, month, 1 - startOffset + i);
    const key = localDayKey(date);
    cells.push({
      key,
      date,
      day: date.getDate(),
      inMonth: date.getMonth() === month && date.getFullYear() === year,
      isToday: key === todayKey,
    });
  }
  return cells;
}

export function safeJoinUrl(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

export function extractMeetingCode(m: MeetingMock): string | null {
  const native = m.native_id?.trim();
  if (native && native.length <= 28 && !/^https?:\/\//i.test(native)) return native;
  const url = safeJoinUrl(m.meeting_url);
  if (!url) return null;
  try {
    const parsed = new URL(url);
    const meetCode = /\/([a-z]{3}-[a-z]{4}-[a-z]{3})(?:\/|$)/i.exec(parsed.pathname);
    if (meetCode) return meetCode[1].toLowerCase();
    const last = parsed.pathname.split("/").filter(Boolean).pop();
    if (last && last.length <= 20) return last;
  } catch {
    /* ignore */
  }
  return null;
}

function formatTimeHHMM(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function formatLocalTzLabel(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const absH = Math.floor(Math.abs(offsetMin) / 60);
  const absM = Math.abs(offsetMin) % 60;
  const gmt =
    absM === 0 ? `GMT${sign}${absH}` : `GMT${sign}${absH}:${String(absM).padStart(2, "0")}`;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const city = tz?.includes("/") ? tz.split("/").pop()?.replace(/_/g, " ") : "";
  return city ? `${gmt} ${city}` : gmt;
}

function formatRelativeStart(ms: number, nowMs: number, isLive: boolean): string {
  if (isLive) return "Live now";
  const diffMin = Math.round((ms - nowMs) / 60_000);
  if (diffMin <= 0) return "Starting now";
  if (diffMin < 60) return `in ${diffMin}m`;
  const hrs = Math.floor(diffMin / 60);
  const rem = diffMin % 60;
  if (hrs < 6 && rem > 0) return `in ${hrs}h ${rem}m`;
  if (hrs < 24) return `in ${hrs}h`;
  return formatTimeHHMM(ms);
}

function computePopoverCoords(
  anchorRect: DOMRect,
  popoverW: number,
  popoverH: number,
): { top: number; left: number } {
  const margin = 12;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let left = anchorRect.right + 10;
  if (left + popoverW > vw - margin) {
    left = anchorRect.left - popoverW - 10;
  }
  if (left < margin) {
    left = Math.max(margin, Math.min(vw - popoverW - margin, anchorRect.left));
  }
  let top = anchorRect.top - 8;
  if (top + popoverH > vh - margin) {
    top = Math.max(margin, vh - popoverH - margin);
  }
  if (top < margin) top = margin;
  return { top, left };
}

function toneForKey(key: string): AvatarTone {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return FEED_TONES[Math.abs(hash) % FEED_TONES.length];
}

function personInitial(label: string): string {
  return (label.trim().charAt(0) || "?").toUpperCase();
}

export interface MeetingsCalendarViewProps {
  meetings: MeetingMock[];
  onOpenMeeting: (meetingId: string) => void;
  onAskMeeting?: (meeting: MeetingMock) => void;
  onOpenCalendarSettings?: () => void;
}

interface FeedGroup {
  accountLabel: string;
  items: Array<{ id: string; name: string; tone: AvatarTone }>;
}

export function MeetingsCalendarView({
  meetings,
  onOpenMeeting,
  onAskMeeting,
  onOpenCalendarSettings,
}: MeetingsCalendarViewProps) {
  const today = useMemo(() => new Date(), []);
  const [month, setMonth] = useState<Date>(() => startOfMonthDate(new Date()));
  const [highlightedDay, setHighlightedDay] = useState<string | null>(null);
  const [selectedFeed, setSelectedFeed] = useState<string | null>(null);

  const [alertsOpen, setAlertsOpen] = useState(false);
  const [inboxOpen, setInboxOpen] = useState(false);
  const [calendarAccounts, setCalendarAccounts] = useState<GoogleCalendarAccount[]>([]);
  const [connectedCalendars, setConnectedCalendars] = useState<CalendarConnection[]>([]);

  const [selectedEvent, setSelectedEvent] = useState<{ meeting: MeetingMock; rect: DOMRect } | null>(
    null,
  );
  const [overflowDay, setOverflowDay] = useState<{
    cell: CalendarDayCell;
    items: MeetingMock[];
    rect: DOMRect;
  } | null>(null);
  const [hydratedPeopleTick, setHydratedPeopleTick] = useState(0);
  const [loadingPeopleForId, setLoadingPeopleForId] = useState<string | null>(null);
  const [authProfile, setAuthProfile] = useState<{
    email: string | null;
    name: string | null;
    image: string;
  } | null>(null);
  const [failedAvatars, setFailedAvatars] = useState<Set<string>>(() => new Set());
  const hydratedPeopleRef = useRef<Map<string, { speakers: string[]; hasTinaVoice: boolean }>>(
    new Map(),
  );

  const rootRef = useRef<HTMLDivElement>(null);
  const alertsWrapRef = useRef<HTMLDivElement>(null);
  const inboxWrapRef = useRef<HTMLDivElement>(null);
  const eventPopRef = useRef<HTMLDivElement>(null);
  const overflowPopRef = useRef<HTMLDivElement>(null);
  const highlightTimerRef = useRef<number | null>(null);

  useEffect(() => {
    let alive = true;
    const loadFeeds = () => {
      listCalendarState()
        .then((state) => {
          if (!alive) return;
          setCalendarAccounts(state.google_accounts);
          setConnectedCalendars(state.calendars);
        })
        .catch(() => {
          /* fallback gracefully to meeting calendar_sources */
        });
    };
    loadFeeds();
    window.addEventListener(CALENDAR_CONNECTIONS_CHANGED, loadFeeds);
    fetch("/api/auth/me", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { user?: { email?: string | null; name?: string | null; image?: string | null } } | null) => {
        if (!alive) return;
        const image = body?.user?.image?.trim();
        if (!image) return;
        setAuthProfile({
          email: body?.user?.email?.trim().toLowerCase() || null,
          name: body?.user?.name?.trim().toLowerCase() || null,
          image,
        });
      })
      .catch(() => {
        /* ignore — avatar falls back to initials */
      });
    return () => {
      alive = false;
      window.removeEventListener(CALENDAR_CONNECTIONS_CHANGED, loadFeeds);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!selectedEvent && !overflowDay && !inboxOpen && !alertsOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelectedEvent(null);
        setOverflowDay(null);
        setInboxOpen(false);
        setAlertsOpen(false);
      }
    };
    const onOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (alertsOpen && alertsWrapRef.current && !alertsWrapRef.current.contains(target)) {
        setAlertsOpen(false);
      }
      if (inboxOpen && inboxWrapRef.current && !inboxWrapRef.current.contains(target)) {
        setInboxOpen(false);
      }
      if (
        selectedEvent &&
        eventPopRef.current &&
        !eventPopRef.current.contains(target) &&
        !target.closest("[data-cal-chip]")
      ) {
        setSelectedEvent(null);
      }
      if (
        overflowDay &&
        overflowPopRef.current &&
        !overflowPopRef.current.contains(target) &&
        !target.closest("[data-cal-more]")
      ) {
        setOverflowDay(null);
      }
    };
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (
        (eventPopRef.current && target && eventPopRef.current.contains(target)) ||
        (overflowPopRef.current && target && overflowPopRef.current.contains(target)) ||
        (inboxWrapRef.current && target && inboxWrapRef.current.contains(target)) ||
        (alertsWrapRef.current && target && alertsWrapRef.current.contains(target))
      ) {
        return;
      }
      setSelectedEvent(null);
      setOverflowDay(null);
    };
    const onResize = () => {
      setSelectedEvent(null);
      setOverflowDay(null);
      setAlertsOpen(false);
      setInboxOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onOutside);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onOutside);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [alertsOpen, inboxOpen, overflowDay, selectedEvent]);

  // GET /api/meetings omits transcripts and voice replies; hydrate speakers & TINA presence lazily
  // when the user opens a meeting's Event Details popover (owner-scoped, cached per meeting id).
  useEffect(() => {
    const m = selectedEvent?.meeting;
    if (!m || !/^[1-9]\d*$/.test(m.id)) {
      setLoadingPeopleForId(null);
      return;
    }
    if (hydratedPeopleRef.current.has(m.id)) {
      setLoadingPeopleForId(null);
      return;
    }
    const controller = new AbortController();
    setLoadingPeopleForId(m.id);

    const loadSpeakers = fetchDurableTranscript(m.id, false, controller.signal)
      .then((durable) => {
        const seen = new Set<string>();
        const speakers: string[] = [];
        for (const line of durable.lines) {
          const clean = line.speaker?.trim();
          if (!clean) continue;
          const norm = clean.toLowerCase();
          if (norm === "unknown" || norm === "unknown speaker" || norm === "speaker") continue;
          if (seen.has(norm)) continue;
          seen.add(norm);
          speakers.push(clean);
        }
        return speakers;
      })
      .catch(() => [] as string[]);

    const loadVoicePresence = m.shared
      ? Promise.resolve(false)
      : fetch(`/api/meetings/${encodeURIComponent(m.id)}/voice-assistant`, {
          cache: "no-store",
          signal: controller.signal,
        })
          .then(async (res) => {
            if (!res.ok) return false;
            const body = (await res.json()) as { replies?: unknown[] };
            return Array.isArray(body.replies) && body.replies.length > 0;
          })
          .catch(() => false);

    void Promise.all([loadSpeakers, loadVoicePresence]).then(([speakers, hasTinaVoice]) => {
      if (controller.signal.aborted) return;
      hydratedPeopleRef.current.set(m.id, { speakers, hasTinaVoice });
      setLoadingPeopleForId((cur) => (cur === m.id ? null : cur));
      setHydratedPeopleTick((t) => t + 1);
    });

    return () => {
      controller.abort();
    };
  }, [selectedEvent]);

  const feedGroups = useMemo<FeedGroup[]>(() => {
    const byAccount = new Map<string, Array<{ id: string; name: string; tone: AvatarTone }>>();
    const seenNames = new Set<string>();
    for (const cal of connectedCalendars) {
      const label =
        cal.provider === "google"
          ? cal.google_account_email ||
            calendarAccounts.find((a) => a.id === cal.google_account_id)?.email ||
            "Google Calendar"
          : "Secret ICS feeds";
      const list = byAccount.get(label) ?? [];
      list.push({ id: cal.id, name: cal.name, tone: toneForKey(cal.name) });
      byAccount.set(label, list);
      seenNames.add(cal.name);
    }
    const extra: Array<{ id: string; name: string; tone: AvatarTone }> = [];
    for (const m of meetings) {
      for (const src of m.calendar_sources ?? []) {
        const clean = src.name?.trim();
        if (clean && !seenNames.has(clean)) {
          seenNames.add(clean);
          extra.push({ id: `src:${clean}`, name: clean, tone: toneForKey(clean) });
        }
      }
    }
    if (extra.length > 0) {
      byAccount.set("Meeting feeds", extra);
    }
    return Array.from(byAccount.entries()).map(([accountLabel, items]) => ({
      accountLabel,
      items,
    }));
  }, [calendarAccounts, connectedCalendars, meetings]);

  const visibleMeetings = useMemo(() => {
    if (!selectedFeed) return meetings;
    const lowered = selectedFeed.toLowerCase();
    return meetings.filter((m) =>
      (m.calendar_sources ?? []).some((src) => src.name?.trim().toLowerCase() === lowered),
    );
  }, [meetings, selectedFeed]);

  const upcomingAlerts = useMemo(() => {
    const nowMs = Date.now();
    const list: Array<{ meeting: MeetingMock; ms: number; isLive: boolean }> = [];
    for (const m of visibleMeetings) {
      const phase = meetingPhase(m);
      const ms = meetingTimestampMs(m);
      if (phase === "live") {
        list.push({ meeting: m, ms: ms ?? nowMs, isLive: true });
      } else if (
        phase === "prep" &&
        ms !== null &&
        ms >= nowMs - 5 * 60_000 &&
        ms <= nowMs + UPCOMING_WINDOW_MS
      ) {
        list.push({ meeting: m, ms, isLive: false });
      }
    }
    list.sort((a, b) => {
      if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
      return a.ms - b.ms;
    });
    return list;
  }, [visibleMeetings]);

  const cells = useMemo(() => buildMonthGrid(month, today), [month, today]);

  const meetingsByDay = useMemo(() => {
    const map = new Map<string, MeetingMock[]>();
    for (const m of visibleMeetings) {
      const ms = meetingTimestampMs(m);
      if (ms === null) continue;
      const key = localDayKey(new Date(ms));
      const bucket = map.get(key) ?? [];
      bucket.push(m);
      map.set(key, bucket);
    }
    for (const bucket of map.values()) {
      bucket.sort((a, b) => (meetingTimestampMs(a) ?? 0) - (meetingTimestampMs(b) ?? 0));
    }
    return map;
  }, [visibleMeetings]);

  const monthHeading = useMemo(
    () => new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" }).format(month),
    [month],
  );
  const shortTodayLabel = useMemo(
    () => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(today),
    [today],
  );

  const shiftMonth = useCallback((delta: number) => {
    setSelectedEvent(null);
    setOverflowDay(null);
    setAlertsOpen(false);
    setInboxOpen(false);
    setMonth((cur) => new Date(cur.getFullYear(), cur.getMonth() + delta, 1));
  }, []);

  const jumpToToday = useCallback(() => {
    setSelectedEvent(null);
    setOverflowDay(null);
    setAlertsOpen(false);
    setInboxOpen(false);
    setMonth(startOfMonthDate(today));
    const key = localDayKey(today);
    setHighlightedDay(key);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightedDay((cur) => (cur === key ? null : cur));
      highlightTimerRef.current = null;
    }, 1800);
  }, [today]);

  const openEventDetails = useCallback((meeting: MeetingMock, el: HTMLElement) => {
    setOverflowDay(null);
    setInboxOpen(false);
    setAlertsOpen(false);
    setSelectedEvent({ meeting, rect: el.getBoundingClientRect() });
  }, []);

  const getPortalTarget = () =>
    (rootRef.current?.closest(".tina-web") as HTMLElement | null) ?? document.body;

  const renderEventPopover = () => {
    if (!selectedEvent || typeof document === "undefined") return null;
    const m = selectedEvent.meeting;
    const phase = meetingPhase(m);
    const title = m.title_custom || m.title;
    const startMs = meetingTimestampMs(m);
    const endMs = m.end_time ? Date.parse(m.end_time) : NaN;
    const durMins = meetingDurationMins(m);
    const startStr = startMs !== null ? formatTimeHHMM(startMs) : null;
    const endStr =
      Number.isFinite(endMs) && startMs !== null && endMs > startMs ? formatTimeHHMM(endMs) : null;
    const dateLabel =
      startMs !== null
        ? new Intl.DateTimeFormat(undefined, {
            weekday: "short",
            month: "short",
            day: "numeric",
          }).format(new Date(startMs))
        : m.when;
    const visual = resolvePlatformVisual(m.platform);
    const joinHref = safeJoinUrl(m.meeting_url);
    const meetingCode = extractMeetingCode(m);
    const hydrated = hydratedPeopleTick >= 0 ? hydratedPeopleRef.current.get(m.id) : undefined;
    const isLoadingPeople = loadingPeopleForId === m.id;
    const people = (() => {
      const out: Array<{
        key: string;
        label: string;
        sub: string;
        badge?: string;
        avatarSrc?: string;
        logoSrc?: string;
        toneOverride?: AvatarTone;
      }> = [];
      const seen = new Set<string>();
      const resolveUserAvatar = (label: string, sub: string): string | undefined => {
        if (!authProfile?.image || failedAvatars.has(authProfile.image)) return undefined;
        const lblLow = label.trim().toLowerCase();
        const subLow = sub.trim().toLowerCase();
        if (
          (authProfile.email && (lblLow === authProfile.email || subLow === authProfile.email)) ||
          (authProfile.name && (lblLow === authProfile.name || subLow === authProfile.name))
        ) {
          return authProfile.image;
        }
        return undefined;
      };
      const pushUnique = (
        key: string,
        label: string,
        sub = "",
        opts?: { badge?: string; logoSrc?: string; toneOverride?: AvatarTone },
      ) => {
        const cleanLabel = label.trim();
        if (!cleanLabel) return;
        const norm = (sub || cleanLabel).trim().toLowerCase();
        const labelNorm = cleanLabel.toLowerCase();
        if (seen.has(norm) || seen.has(labelNorm)) return;
        seen.add(norm);
        seen.add(labelNorm);
        out.push({
          key,
          label: cleanLabel,
          sub,
          badge: opts?.badge,
          logoSrc: opts?.logoSrc,
          avatarSrc: opts?.logoSrc ? undefined : resolveUserAvatar(cleanLabel, sub),
          toneOverride: opts?.toneOverride,
        });
      };

      for (const a of m.attendees ?? []) {
        pushUnique(a.email, a.name?.trim() || a.email, a.name ? a.email : "");
      }
      for (const p of m.participants) {
        pushUnique(`${p.name}-${p.role}`, p.name, p.role);
      }
      for (const line of m.transcript ?? []) {
        const clean = line.speaker?.trim();
        if (!clean) continue;
        const norm = clean.toLowerCase();
        if (norm === "unknown" || norm === "unknown speaker" || norm === "speaker") continue;
        pushUnique(`spk-${norm}`, clean);
      }
      for (const speaker of hydrated?.speakers ?? []) {
        pushUnique(`hyd-${speaker.toLowerCase()}`, speaker);
      }
      if (m.voice_agent_enabled || hydrated?.hasTinaVoice) {
        pushUnique("tina-assistant", "TINA", "", {
          badge: "AI",
          logoSrc: "/tina-logo.svg",
          toneOverride: "teal",
        });
      }
      return out;
    })();
    const calendarSource = m.calendar_sources?.find((s) => s.name?.trim())?.name?.trim() || null;
    const coords = computePopoverCoords(selectedEvent.rect, 302, 460);

    return createPortal(
      <div
        ref={eventPopRef}
        className={styles.popoverOverlay}
        style={{ top: coords.top, left: coords.left }}
        role="dialog"
        aria-label="Event details"
        data-testid="calendar-event-popover"
      >
        <div className={styles.popTitleCard}>
          <div className={styles.popTitleBlock}>
            <p className={styles.popTitle}>{title}</p>
            <p className={styles.popDate}>
              {phase === "live" && (
                <span className={styles.popLiveInline}>
                  <span className={styles.liveDot} aria-hidden="true" />
                  <span>Live · </span>
                </span>
              )}
              <span>{dateLabel}</span>
            </p>
          </div>
          <button
            type="button"
            className={styles.popCloseBtn}
            aria-label="Close event details"
            onClick={() => setSelectedEvent(null)}
          >
            <X size={14} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.popRow}>
          <div className={styles.popRowMain}>
            {visual.logoSrc ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={visual.logoSrc}
                width={20}
                height={20}
                alt=""
                decoding="async"
                className={styles.platformLogoBare}
              />
            ) : (
              <MeetingPlatformIcon
                platform={m.platform}
                phase={phase}
                size={20}
                live={phase === "live"}
              />
            )}
            <span className={styles.popRowLabel}>{visual.label}</span>
          </div>
          <div className={styles.popRowMeta}>
            {meetingCode && <span className={styles.codePill}>{meetingCode}</span>}
            {joinHref && (
              <a
                href={joinHref}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.joinBtn}
              >
                Join
              </a>
            )}
          </div>
        </div>

        {startStr && (
          <div className={styles.popRow}>
            <div className={styles.popRowMain}>
              <Clock size={16} strokeWidth={1.7} className={styles.popMutedIcon} aria-hidden="true" />
              <span className={styles.popRowLabel}>
                <span className={styles.tabular}>{startStr}</span>
                {endStr && (
                  <>
                    <ArrowRight
                      size={14}
                      strokeWidth={1.75}
                      className={styles.popMutedIcon}
                      aria-hidden="true"
                    />
                    <span className={styles.tabular}>{endStr}</span>
                  </>
                )}
              </span>
            </div>
            <div className={styles.popRowMeta}>
              {durMins !== null && (
                <span className={styles.codePill}>{formatShortDuration(durMins)}</span>
              )}
              <span className={styles.tzLabel} title={formatLocalTzLabel(new Date(startMs!))}>
                {formatLocalTzLabel(new Date(startMs!))}
              </span>
            </div>
          </div>
        )}

        <div className={styles.popParticipantsCard}>
          <div className={styles.popSectionHead}>
            <div className={styles.popSectionLead}>
              <Globe size={16} strokeWidth={1.7} className={styles.popMutedIcon} aria-hidden="true" />
              <span>Participants</span>
            </div>
            <button
              type="button"
              className={styles.popMiniIconBtn}
              aria-label="Open meeting details"
              title="Open meeting"
              onClick={() => {
                setSelectedEvent(null);
                onOpenMeeting(m.id);
              }}
            >
              <Users size={13} strokeWidth={1.8} aria-hidden="true" />
            </button>
          </div>
          {people.length > 0 ? (
            <ul className={styles.peopleList}>
              {people.slice(0, 5).map((person) => (
                <li key={person.key} className={styles.personRow}>
                  {person.logoSrc ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={person.logoSrc}
                      width={20}
                      height={20}
                      alt=""
                      className={styles.personLogoImg}
                    />
                  ) : person.avatarSrc ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={person.avatarSrc}
                      width={20}
                      height={20}
                      alt=""
                      referrerPolicy="no-referrer"
                      className={styles.personAvatarImg}
                      onError={() => {
                        const bad = person.avatarSrc!;
                        setFailedAvatars((prev) => {
                          if (prev.has(bad)) return prev;
                          const next = new Set(prev);
                          next.add(bad);
                          return next;
                        });
                      }}
                    />
                  ) : (
                    <span
                      className={styles.personAvatar}
                      data-tone={person.toneOverride ?? toneForKey(person.key)}
                      aria-hidden="true"
                    >
                      {personInitial(person.label)}
                    </span>
                  )}
                  <span className={styles.personLabel}>{person.sub || person.label}</span>
                  {person.badge && <span className={styles.personBadge}>{person.badge}</span>}
                </li>
              ))}
              {people.length > 5 && (
                <li className={styles.personMore}>+{people.length - 5} more</li>
              )}
            </ul>
          ) : isLoadingPeople ? (
            <p className={styles.peopleEmpty}>Loading participants…</p>
          ) : (
            <p className={styles.peopleEmpty}>No participants listed yet</p>
          )}
        </div>

        {calendarSource && (
          <div className={styles.popRow}>
            <div className={styles.popRowMain}>
              <CalendarDays
                size={16}
                strokeWidth={1.7}
                className={styles.popMutedIcon}
                aria-hidden="true"
              />
              <span className={styles.popRowLabelMuted}>Calendar</span>
            </div>
            <span className={styles.codePill} title={calendarSource}>
              {calendarSource}
            </span>
          </div>
        )}

        <div className={styles.popActions}>
          <button
            type="button"
            className={styles.popPrimaryAction}
            onClick={() => {
              setSelectedEvent(null);
              onOpenMeeting(m.id);
            }}
          >
            {phase === "live"
              ? "Open live notes"
              : phase === "prep"
                ? "Open brief"
                : "Open recap"}
          </button>
          {onAskMeeting && (
            <button
              type="button"
              className={styles.popSecondaryAction}
              onClick={() => {
                setSelectedEvent(null);
                onAskMeeting(m);
              }}
            >
              <Sparkles size={13} strokeWidth={1.8} aria-hidden="true" />
              <span>{phase === "prep" ? "Prep" : "Ask Tina"}</span>
            </button>
          )}
        </div>
      </div>,
      getPortalTarget(),
    );
  };

  const renderOverflowPopover = () => {
    if (!overflowDay || typeof document === "undefined") return null;
    const coords = computePopoverCoords(overflowDay.rect, 280, 320);
    const label = new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      month: "short",
      day: "numeric",
    }).format(overflowDay.cell.date);
    return createPortal(
      <div
        ref={overflowPopRef}
        className={styles.overflowPopover}
        style={{ top: coords.top, left: coords.left }}
        role="dialog"
        aria-label={`Meetings on ${label}`}
        data-testid="calendar-overflow-popover"
      >
        <div className={styles.overflowHead}>
          <span>{label}</span>
          <button
            type="button"
            className={styles.popCloseInline}
            aria-label="Close day list"
            onClick={() => setOverflowDay(null)}
          >
            <X size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        <div className={styles.overflowList}>
          {overflowDay.items.map((m) => {
            const phase = meetingPhase(m);
            const ms = meetingTimestampMs(m);
            return (
              <button
                key={m.id}
                type="button"
                className={styles.chip}
                data-phase={phase}
                data-cal-chip
                onClick={(e) => openEventDetails(m, e.currentTarget)}
              >
                {phase === "live" && <span className={styles.chipLiveDot} aria-hidden="true" />}
                <span className={styles.chipTitle}>{m.title_custom || m.title}</span>
                {ms !== null && <span className={styles.chipTime}>{formatTimeHHMM(ms)}</span>}
              </button>
            );
          })}
        </div>
      </div>,
      getPortalTarget(),
    );
  };

  const nowMs = Date.now();

  return (
    <div ref={rootRef} className={styles.root} data-testid="meetings-calendar-view">
      <div className={styles.toolbar}>
        <div className={styles.headingGroup}>
          <h2 className={styles.monthTitle}>{monthHeading}</h2>
          {selectedFeed && (
            <button
              type="button"
              className={styles.activeFeedPill}
              onClick={() => setSelectedFeed(null)}
              title="Clear calendar feed filter"
            >
              <span>{selectedFeed}</span>
              <X size={11} strokeWidth={2} aria-hidden="true" />
            </button>
          )}
        </div>

        <div className={styles.controls}>
          <div className={styles.menuWrap} ref={alertsWrapRef}>
            <button
              type="button"
              className={`${styles.iconBtn} ${alertsOpen ? styles.iconBtnActive : ""}`}
              aria-label="Upcoming meetings"
              aria-expanded={alertsOpen}
              aria-haspopup="dialog"
              title="Live & upcoming meetings (next 24h)"
              onClick={() => {
                setSelectedEvent(null);
                setOverflowDay(null);
                setInboxOpen(false);
                setAlertsOpen((v) => !v);
              }}
            >
              <Bell size={17} strokeWidth={1.75} aria-hidden="true" />
              {upcomingAlerts.length > 0 && (
                <span className={styles.notifBadge} aria-hidden="true">
                  {upcomingAlerts.length > 9 ? "9+" : upcomingAlerts.length}
                </span>
              )}
            </button>

            {alertsOpen && (
              <div
                className={styles.alertsMenu}
                role="dialog"
                aria-label="Upcoming meetings menu"
                data-testid="calendar-alerts-popover"
              >
                <div className={styles.alertsHead}>
                  <span className={styles.alertsTitle}>Next 24 hours</span>
                  <span className={styles.alertsCount}>{upcomingAlerts.length}</span>
                </div>
                {upcomingAlerts.length === 0 ? (
                  <p className={styles.inboxEmpty}>No live or upcoming meetings in the next 24h.</p>
                ) : (
                  <div className={styles.alertsList}>
                    {upcomingAlerts.slice(0, 6).map(({ meeting: m, ms, isLive }) => {
                      const joinHref = safeJoinUrl(m.meeting_url);
                      return (
                        <div key={m.id} className={styles.alertRow}>
                          <button
                            type="button"
                            className={styles.alertMain}
                            onClick={() => {
                              setAlertsOpen(false);
                              onOpenMeeting(m.id);
                            }}
                          >
                            <MeetingPlatformIcon
                              platform={m.platform}
                              phase={meetingPhase(m)}
                              size={18}
                              live={isLive}
                            />
                            <span className={styles.alertText}>
                              <span className={styles.alertName}>{m.title_custom || m.title}</span>
                              <span className={isLive ? styles.alertTimeLive : styles.alertTime}>
                                {formatRelativeStart(ms, nowMs, isLive)}
                                {!isLive && ` · ${formatTimeHHMM(ms)}`}
                              </span>
                            </span>
                          </button>
                          {joinHref && (
                            <a
                              href={joinHref}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={styles.alertJoinBtn}
                            >
                              Join
                            </a>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className={styles.menuWrap} ref={inboxWrapRef}>
            <button
              type="button"
              className={`${styles.iconBtn} ${inboxOpen || selectedFeed ? styles.iconBtnActive : ""}`}
              aria-label="Calendar feeds"
              aria-expanded={inboxOpen}
              aria-haspopup="dialog"
              title="Filter by connected calendar feed"
              onClick={() => {
                setSelectedEvent(null);
                setOverflowDay(null);
                setAlertsOpen(false);
                setInboxOpen((v) => !v);
              }}
            >
              <Inbox size={17} strokeWidth={1.75} aria-hidden="true" />
              {selectedFeed && <span className={styles.activeDot} aria-hidden="true" />}
            </button>

            {inboxOpen && (
              <div className={styles.inboxMenu} role="dialog" aria-label="Calendar feeds menu">
                <button
                  type="button"
                  className={`${styles.inboxItem} ${selectedFeed === null ? styles.inboxItemActive : ""}`}
                  onClick={() => {
                    setSelectedFeed(null);
                    setInboxOpen(false);
                  }}
                >
                  <span className={styles.feedBadge} data-tone="teal" aria-hidden="true">
                    <Rss size={11} strokeWidth={2} />
                  </span>
                  <span className={styles.inboxItemLabel}>All calendars</span>
                </button>

                {feedGroups.map((group) => (
                  <div key={group.accountLabel} className={styles.inboxGroup}>
                    <div className={styles.inboxDivider} />
                    <p className={styles.inboxAccount}>{group.accountLabel}</p>
                    {group.items.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`${styles.inboxItem} ${selectedFeed === item.name ? styles.inboxItemActive : ""}`}
                        onClick={() => {
                          setSelectedFeed((cur) => (cur === item.name ? null : item.name));
                          setInboxOpen(false);
                        }}
                      >
                        <span className={styles.feedBadge} data-tone={item.tone} aria-hidden="true">
                          <Rss size={11} strokeWidth={2} />
                        </span>
                        <span className={styles.inboxItemLabel}>{item.name}</span>
                      </button>
                    ))}
                  </div>
                ))}

                {feedGroups.length === 0 && (
                  <p className={styles.inboxEmpty}>No calendar feeds linked yet.</p>
                )}

                {onOpenCalendarSettings && (
                  <>
                    <div className={styles.inboxDivider} />
                    <button
                      type="button"
                      className={styles.inboxFooterBtn}
                      onClick={() => {
                        setInboxOpen(false);
                        onOpenCalendarSettings();
                      }}
                    >
                      Manage calendars
                    </button>
                  </>
                )}
              </div>
            )}
          </div>

          <div className={styles.monthSwitcher} role="group" aria-label="Month navigation">
            <button
              type="button"
              className={styles.switchArrow}
              aria-label="Previous month"
              onClick={() => shiftMonth(-1)}
            >
              <ChevronLeft size={16} strokeWidth={1.9} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={styles.switchCenter}
              title="Jump to today"
              onClick={jumpToToday}
            >
              <span className={styles.todayTag}>{shortTodayLabel}</span>
              <span className={styles.switchLabel}>{monthHeading}</span>
            </button>
            <button
              type="button"
              className={styles.switchArrow}
              aria-label="Next month"
              onClick={() => shiftMonth(1)}
            >
              <ChevronRight size={16} strokeWidth={1.9} aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>

      <div className={styles.surface}>
        <div className={styles.weekdays} role="row">
          {WEEKDAYS.map((day) => (
            <div key={day} className={styles.weekday} role="columnheader">
              {day}
            </div>
          ))}
        </div>

        <div className={styles.grid} role="grid" aria-label={monthHeading}>
          {Array.from({ length: Math.ceil(cells.length / 7) }, (_, weekIdx) => {
            const weekCells = cells.slice(weekIdx * 7, weekIdx * 7 + 7);
            return (
              <div key={weekCells[0]?.key ?? weekIdx} role="row" style={{ display: "contents" }}>
                {weekCells.map((cell) => {
                  const items = meetingsByDay.get(cell.key) ?? [];
                  const visible = items.slice(0, MAX_VISIBLE_CHIPS);
                  const extraCount = Math.max(0, items.length - visible.length);
                  return (
                    <div
                      key={cell.key}
                      role="gridcell"
                      data-day={cell.key}
                      data-in-month={cell.inMonth ? "true" : "false"}
                      data-today={cell.isToday ? "true" : undefined}
                      data-highlighted={highlightedDay === cell.key ? "true" : undefined}
                      className={`${styles.cell} ${cell.inMonth ? "" : styles.cellOut} ${cell.isToday ? styles.cellToday : ""} ${highlightedDay === cell.key ? styles.cellHighlight : ""}`}
                    >
                      <div className={styles.cellHead}>
                        <span className={`${styles.dayNum} ${cell.isToday ? styles.dayNumToday : ""}`}>
                          {cell.day}
                        </span>
                      </div>
                      <div className={styles.cellEvents}>
                        {visible.map((m) => {
                          const phase = meetingPhase(m);
                          const ms = meetingTimestampMs(m);
                          return (
                            <button
                              key={m.id}
                              type="button"
                              data-cal-chip
                              data-phase={phase}
                              className={styles.chip}
                              title={`${m.title_custom || m.title}${ms !== null ? ` · ${formatTimeHHMM(ms)}` : ""}`}
                              onClick={(e) => openEventDetails(m, e.currentTarget)}
                            >
                              {phase === "live" && (
                                <span className={styles.chipLiveDot} aria-hidden="true" />
                              )}
                              <span className={styles.chipTitle}>{m.title_custom || m.title}</span>
                              {ms !== null && (
                                <span className={styles.chipTime}>{formatTimeHHMM(ms)}</span>
                              )}
                            </button>
                          );
                        })}
                        {extraCount > 0 && (
                          <button
                            type="button"
                            data-cal-more
                            className={styles.moreBtn}
                            onClick={(e) => {
                              setSelectedEvent(null);
                              setInboxOpen(false);
                              setAlertsOpen(false);
                              setOverflowDay({
                                cell,
                                items,
                                rect: e.currentTarget.getBoundingClientRect(),
                              });
                            }}
                          >
                            +{extraCount} more
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      </div>

      {renderEventPopover()}
      {renderOverflowPopover()}
    </div>
  );
}
