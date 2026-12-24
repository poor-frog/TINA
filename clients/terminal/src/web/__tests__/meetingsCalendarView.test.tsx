import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  MeetingsCalendarView,
  buildMonthGrid,
  extractMeetingCode,
  localDayKey,
  safeJoinUrl,
} from "../MeetingsCalendarView";
import { MeetingsView } from "../MeetingsView";
import type { MeetingMock } from "../../surfaces/meetingModel";

const mockListCalendarState = vi.fn(async () => ({
  calendars: [
    {
      id: "g-1",
      provider: "google",
      name: "Primary Work",
      google_account_id: "acc-1",
      google_calendar_id: "owner@example.test",
      google_account_email: "owner@example.test",
      ics_url_set: false,
      ics_url_masked: null,
      auto_join: false,
      bot_name: "TINA",
      enabled: true,
    },
    {
      id: "g-2",
      provider: "google",
      name: "PC1615",
      google_account_id: "acc-1",
      google_calendar_id: "pc1615@group.calendar.google.com",
      google_account_email: "owner@example.test",
      ics_url_set: false,
      ics_url_masked: null,
      auto_join: false,
      bot_name: "TINA",
      enabled: true,
    },
  ],
  google_accounts: [{ id: "acc-1", email: "owner@example.test", calendars: [] }],
}));

vi.mock("../../surfaces/plannedApi", () => ({
  CALENDAR_CONNECTIONS_CHANGED: "tina:calendar-connections-changed",
  listCalendarState: () => mockListCalendarState(),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listSharedMemberships: vi.fn(async () => []),
  readAttachedWorkspaces: vi.fn(async () => null),
  mintInvite: vi.fn(),
  mintTranscriptShare: vi.fn(),
}));

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.clearAllMocks();
});

function makeMeeting(overrides: Partial<MeetingMock> = {}): MeetingMock {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 15, 11, 30, 0);
  const end = new Date(now.getFullYear(), now.getMonth(), 15, 12, 15, 0);
  return {
    id: "m-1",
    title: "Stand-up",
    when: start.toISOString(),
    status: "live",
    live_status: "scheduled",
    scheduled_at: start.toISOString(),
    start_time: start.toISOString(),
    end_time: end.toISOString(),
    native_id: "wol-yxef-aim",
    meeting_url: "https://meet.google.com/wol-yxef-aim",
    platform: "google_meet",
    calendar_sources: [{ name: "Primary Work" }],
    attendees: [
      { email: "hi@mertcan.works", name: "Mertcan" },
      { email: "stevenrule@gmail.com" },
    ],
    participants: [],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

describe("MeetingsCalendarView helpers", () => {
  it("builds full Sunday-start weeks and safely validates join URLs & codes", () => {
    const aug2026 = buildMonthGrid(new Date(2026, 7, 1), new Date(2026, 7, 5));
    expect(aug2026.length % 7).toBe(0);
    expect(aug2026[0].date.getDay()).toBe(0);
    expect(aug2026[aug2026.length - 1].date.getDay()).toBe(6);
    expect(aug2026.find((c) => c.key === "2026-08-05")?.isToday).toBe(true);
    expect(aug2026.find((c) => c.key === "2026-07-26")?.inMonth).toBe(false);

    expect(safeJoinUrl("https://meet.google.com/abc-defg-hij")).toBe("https://meet.google.com/abc-defg-hij");
    expect(safeJoinUrl("javascript:alert(1)")).toBeNull();
    expect(extractMeetingCode(makeMeeting({ native_id: undefined, meeting_url: "https://meet.google.com/abc-defg-hij" }))).toBe("abc-defg-hij");
  });
});

describe("MeetingsCalendarView component", () => {
  it("renders event chips, collapses >3 events into +N more, and opens anchored Event Details popover", async () => {
    const now = new Date();
    const dayKey = localDayKey(new Date(now.getFullYear(), now.getMonth(), 15));
    const dayMeetings = [
      makeMeeting({ id: "m-1", title: "Stand-up", calendar_sources: [{ name: "Primary Work" }] }),
      makeMeeting({ id: "m-2", title: "Design Sync", calendar_sources: [{ name: "PC1615" }] }),
      makeMeeting({ id: "m-3", title: "Hiring Loop", calendar_sources: [{ name: "Primary Work" }] }),
      makeMeeting({ id: "m-4", title: "Retrospective", live_status: "completed", status: "past", calendar_sources: [{ name: "Primary Work" }] }),
    ];

    const onOpenMeeting = vi.fn();
    const onAskMeeting = vi.fn();
    const onOpenCalendarSettings = vi.fn();
    render(
      <MeetingsCalendarView
        meetings={dayMeetings}
        onOpenMeeting={onOpenMeeting}
        onAskMeeting={onAskMeeting}
        onOpenCalendarSettings={onOpenCalendarSettings}
      />,
    );

    // ARIA grid uses explicit row wrappers of 7 gridcells
    const grid = screen.getByRole("grid");
    const gridRows = within(grid).getAllByRole("row");
    expect(gridRows.length).toBeGreaterThanOrEqual(4);
    for (const row of gridRows) {
      expect(within(row).getAllByRole("gridcell")).toHaveLength(7);
    }

    const cell = document.querySelector(`[data-day="${dayKey}"]`) as HTMLElement;
    expect(cell).toBeTruthy();
    expect(within(cell).getByText("Stand-up")).toBeTruthy();
    expect(within(cell).getByText("Design Sync")).toBeTruthy();
    expect(within(cell).getByText("Hiring Loop")).toBeTruthy();
    expect(within(cell).queryByText("Retrospective")).toBeNull();

    // Overflow popover reveals the 4th event
    fireEvent.click(within(cell).getByRole("button", { name: "+1 more" }));
    const overflow = await screen.findByTestId("calendar-overflow-popover");
    expect(within(overflow).getByText("Retrospective")).toBeTruthy();

    // Clicking Stand-up opens Event Details popover with code, Join link, attendees, and Open brief / Prep
    fireEvent.click(within(cell).getByText("Stand-up"));
    const pop = await screen.findByTestId("calendar-event-popover");
    expect(pop.textContent).toContain("Google Meet");
    expect(pop.textContent).toContain("wol-yxef-aim");
    expect(pop.textContent).toContain("45m");
    expect(pop.textContent).toContain("hi@mertcan.works");
    expect(within(pop).getByRole("link", { name: "Join" }).getAttribute("href")).toBe("https://meet.google.com/wol-yxef-aim");
    fireEvent.click(within(pop).getByRole("button", { name: "Open brief" }));
    expect(onOpenMeeting).toHaveBeenCalledWith("m-1");

    // Inbox feeds menu filters by PC1615, refreshes on CALENDAR_CONNECTIONS_CHANGED, and exposes Manage calendars
    const callsBefore = mockListCalendarState.mock.calls.length;
    window.dispatchEvent(new Event("tina:calendar-connections-changed"));
    await waitFor(() => expect(mockListCalendarState.mock.calls.length).toBeGreaterThan(callsBefore));

    fireEvent.click(screen.getByRole("button", { name: "Calendar feeds" }));
    const menu = await screen.findByRole("dialog", { name: "Calendar feeds menu" });
    expect(within(menu).getByText("owner@example.test")).toBeTruthy();
    expect(within(menu).getByRole("button", { name: "Manage calendars" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("button", { name: "PC1615" }));
    await waitFor(() => {
      expect(within(cell).queryByText("Stand-up")).toBeNull();
      expect(within(cell).getByText("Design Sync")).toBeTruthy();
    });

    // External resize closes an open event popover instead of leaving it detached
    fireEvent.click(within(cell).getByText("Design Sync"));
    expect(await screen.findByTestId("calendar-event-popover")).toBeTruthy();
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(screen.queryByTestId("calendar-event-popover")).toBeNull());

    // Month switcher steps forward/back
    const prevLabel = document.querySelector("[data-in-month='true']")?.getAttribute("data-day");
    fireEvent.click(screen.getByRole("button", { name: "Next month" }));
    const nextLabel = document.querySelector("[data-in-month='true']")?.getAttribute("data-day");
    expect(nextLabel).not.toBe(prevLabel);
  });

  it("shows live and upcoming (24h) meetings in the Bell notifications dropdown", async () => {
    const soonStart = new Date(Date.now() + 30 * 60_000);
    const soonEnd = new Date(soonStart.getTime() + 45 * 60_000);
    const soonMeeting = makeMeeting({
      id: "m-soon",
      title: "Product Review",
      status: "live",
      live_status: "scheduled",
      scheduled_at: soonStart.toISOString(),
      start_time: soonStart.toISOString(),
      end_time: soonEnd.toISOString(),
      meeting_url: "https://meet.google.com/aaa-bbbb-ccc",
    });
    const onOpenMeeting = vi.fn();

    render(
      <MeetingsCalendarView
        meetings={[soonMeeting]}
        onOpenMeeting={onOpenMeeting}
      />,
    );

    const bellBtn = screen.getByRole("button", { name: "Upcoming meetings" });
    expect(bellBtn.textContent).toContain("1");
    fireEvent.click(bellBtn);
    const alerts = await screen.findByTestId("calendar-alerts-popover");
    expect(within(alerts).getByText("Product Review")).toBeTruthy();
    expect(within(alerts).getByRole("link", { name: "Join" }).getAttribute("href")).toBe(
      "https://meet.google.com/aaa-bbbb-ccc",
    );
    fireEvent.click(within(alerts).getByRole("button", { name: /Product Review/ }));
    expect(onOpenMeeting).toHaveBeenCalledWith("m-soon");
    await waitFor(() => expect(screen.queryByTestId("calendar-alerts-popover")).toBeNull());
  });

  it("portals event and overflow popovers inside .tina-web so CSS tokens stay scoped", async () => {
    const now = new Date();
    const dayKey = localDayKey(new Date(now.getFullYear(), now.getMonth(), 15));
    const dayMeetings = [
      makeMeeting({ id: "m-1", title: "Stand-up" }),
      makeMeeting({ id: "m-2", title: "Design Sync" }),
      makeMeeting({ id: "m-3", title: "Hiring Loop" }),
      makeMeeting({ id: "m-4", title: "Retrospective" }),
    ];

    render(
      <div className="tina-web" data-testid="tina-web-host">
        <MeetingsCalendarView meetings={dayMeetings} onOpenMeeting={vi.fn()} />
      </div>,
    );

    const host = screen.getByTestId("tina-web-host");
    const cell = document.querySelector(`[data-day="${dayKey}"]`) as HTMLElement;
    fireEvent.click(within(cell).getByRole("button", { name: "+1 more" }));
    const overflow = await screen.findByTestId("calendar-overflow-popover");
    expect(host.contains(overflow)).toBe(true);

    fireEvent.click(within(cell).getByText("Stand-up"));
    const pop = await screen.findByTestId("calendar-event-popover");
    expect(host.contains(pop)).toBe(true);
  });

  it("always renders Participants card using transcript speakers or an honest empty state", async () => {
    const now = new Date();
    const dayKey = localDayKey(new Date(now.getFullYear(), now.getMonth(), 15));
    const withSpeakers = makeMeeting({
      id: "m-spk",
      title: "Weekly Review",
      attendees: [],
      participants: [],
      transcript: [
        { t: "00:01", speaker: "Quang Thanh", text: "Hello" },
        { t: "00:05", speaker: "unknown", text: "Noise" },
        { t: "00:09", speaker: "Quang Thanh", text: "Again" },
      ],
    });
    const emptyMeeting = makeMeeting({
      id: "m-empty",
      title: "Solo Note",
      attendees: [],
      participants: [],
      transcript: [],
    });

    render(
      <MeetingsCalendarView
        meetings={[withSpeakers, emptyMeeting]}
        onOpenMeeting={vi.fn()}
      />,
    );

    const cell = document.querySelector(`[data-day="${dayKey}"]`) as HTMLElement;
    fireEvent.click(within(cell).getByText("Weekly Review"));
    let pop = await screen.findByTestId("calendar-event-popover");
    expect(within(pop).getByText("Participants")).toBeTruthy();
    expect(within(pop).getByText("Quang Thanh")).toBeTruthy();
    expect(within(pop).queryByText("unknown")).toBeNull();
    expect(within(pop).getByText("Primary Work")).toBeTruthy();

    fireEvent.click(within(cell).getByText("Solo Note"));
    pop = await screen.findByTestId("calendar-event-popover");
    expect(within(pop).getByText("Participants")).toBeTruthy();
    expect(within(pop).getByText("No participants listed yet")).toBeTruthy();
  });

  it("hydrates speakers and TINA AI participant lazily for recorded meetings", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/api/auth/me")) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            user: {
              name: "Quang Thanh",
              email: "owner@example.test",
              image: "https://lh3.googleusercontent.com/a/quang-photo",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/transcripts/by-id/60")) {
        return new Response(
          JSON.stringify({
            segments: [
              { segment_id: "s1", speaker: "Quang Thanh", text: "Hello", start: 0, end: 2 },
              { segment_id: "s2", speaker: "unknown", text: "...", start: 2, end: 3 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/meetings/60/voice-assistant")) {
        return new Response(
          JSON.stringify({ replies: [{ request_id: "r1", text: "Ready." }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("{}", { status: 404 });
    });

    try {
      const now = new Date();
      const dayKey = localDayKey(new Date(now.getFullYear(), now.getMonth(), 15));
      const recorded = makeMeeting({
        id: "60",
        title: "Weekly TINA Review",
        attendees: [],
        participants: [],
        transcript: [],
        voice_agent_enabled: true,
      });

      render(<MeetingsCalendarView meetings={[recorded]} onOpenMeeting={vi.fn()} />);

      const cell = document.querySelector(`[data-day="${dayKey}"]`) as HTMLElement;
      fireEvent.click(within(cell).getByText("Weekly TINA Review"));
      const pop = await screen.findByTestId("calendar-event-popover");
      expect(await within(pop).findByText("Quang Thanh")).toBeTruthy();
      expect(within(pop).getByText("TINA")).toBeTruthy();
      expect(within(pop).getByText("AI")).toBeTruthy();
      expect(within(pop).queryByText("unknown")).toBeNull();
      await waitFor(() => {
        const imgs = Array.from(pop.querySelectorAll("img")).map((el) => el.getAttribute("src"));
        expect(imgs).toContain("https://lh3.googleusercontent.com/a/quang-photo");
        expect(imgs).toContain("/tina-logo.svg");
      });
      const calledUrls = fetchSpy.mock.calls.map(([arg]) => String(arg));
      expect(calledUrls.some((u) => u.includes("/api/transcripts/by-id/60"))).toBe(true);
      expect(calledUrls.some((u) => u.includes("/api/meetings/60/voice-assistant"))).toBe(true);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("toggles between List and Calendar views inside MeetingsView", async () => {
    render(
      <MeetingsView
        meetings={[makeMeeting()]}
        userName="Quang"
        wsConnected={true}
        onOpenMeeting={vi.fn()}
        onOpenCapture={vi.fn()}
      />,
    );

    const calBtn = screen.getByRole("button", { name: "Calendar view" });
    expect(calBtn.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(calBtn);
    expect(calBtn.getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findByTestId("meetings-calendar-view")).toBeTruthy();
    expect(window.localStorage.getItem("tina-meetings-view-mode")).toBe("calendar");
  });
});
