import { describe, it, expect } from "vitest";
import {
  extractMeetingCarryover,
  formatCarryoverBriefContext,
  normalizeSeriesTitle,
  recapActionItemId,
} from "../meetingCarryover";
import type { MeetingMock } from "../meetingModel";

function mkMeeting(overrides: Partial<MeetingMock> = {}): MeetingMock {
  return {
    id: "100",
    title: "Weekly TINA Sync",
    title_custom: "Weekly TINA Sync",
    when: "Dec 7 · 10:00 AM",
    status: "past",
    live_status: "completed",
    platform: "Google Meet",
    participants: [],
    attendees: [],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

describe("meetingCarryover — series matching and carry-over extraction", () => {
  it("normalizes recurring series titles while preserving person/client tags and rejecting generic labels", () => {
    expect(normalizeSeriesTitle("Sprint 14 Review")).toBe("sprint review");
    expect(normalizeSeriesTitle("Sprint 15 Review")).toBe("sprint review");
    expect(normalizeSeriesTitle("Week 2 Review")).toBe("");
    expect(normalizeSeriesTitle("Weekly Eng Sync (Dec 7)")).toBe("weekly eng sync");
    expect(normalizeSeriesTitle("Weekly Eng Sync [2026-12-07]")).toBe("weekly eng sync");
    expect(normalizeSeriesTitle("Weekly Eng Sync #12")).toBe("weekly eng sync");
    expect(normalizeSeriesTitle("Họp sản phẩm Tuần 5")).toBe("họp sản phẩm");
    expect(normalizeSeriesTitle("1-on-1 (Alice)")).toBe("1 on 1 alice");
    expect(normalizeSeriesTitle("1-on-1 (Bob)")).toBe("1 on 1 bob");
    expect(normalizeSeriesTitle("1-1 (Alice)")).toBe("1 1 alice");
    expect(normalizeSeriesTitle("API 2.1 Review")).toBe("api 2 1 review");
    expect(normalizeSeriesTitle("Weekly Eng Sync 12/07")).toBe("weekly eng sync");
    expect(normalizeSeriesTitle("Client Sync [Acme]")).toBe("client sync acme");
    expect(normalizeSeriesTitle("Client Sync [Globex]")).toBe("client sync globex");
    expect(normalizeSeriesTitle("Untitled meeting")).toBe("");
    expect(normalizeSeriesTitle("1-on-1")).toBe("");
    expect(normalizeSeriesTitle("Google Meet · abc-defg-hij")).toBe("");
    expect(normalizeSeriesTitle("Teams · 19:meeting_abc123@thread.v2")).toBe("");
    expect(normalizeSeriesTitle("Microsoft Teams · 9340446274818")).toBe("");
    expect(normalizeSeriesTitle("Teams: Onboarding")).toBe("teams onboarding");
    expect(normalizeSeriesTitle("Teams - Planning")).toBe("teams planning");
  });

  it("ignores future scheduled/idle/failed occurrences on recurring calendar links so past completed carry-over survives", () => {
    const upcomingTomorrow = mkMeeting({
      id: "201",
      status: "past",
      live_status: "scheduled",
      native_id: "rec-meet-123",
      scheduled_at: "2026-12-08T10:00:00Z",
      title: "Weekly Eng Sync",
      title_custom: "Weekly Eng Sync",
    });
    const futureWeeks = [202, 203, 204].map((num, idx) =>
      mkMeeting({
        id: String(num),
        status: "past",
        live_status: "scheduled",
        native_id: "rec-meet-123",
        scheduled_at: `2026-12-${15 + idx * 7}T10:00:00Z`,
        title: "Weekly Eng Sync",
        title_custom: "Weekly Eng Sync",
      }),
    );
    const failedRun = mkMeeting({
      id: "199",
      status: "past",
      live_status: "failed",
      native_id: "rec-meet-123",
      end_time: "2026-12-05T10:05:00Z",
      title: "Weekly Eng Sync",
      title_custom: "Weekly Eng Sync",
    });
    const lastWeekCompleted = mkMeeting({
      id: "150",
      status: "past",
      live_status: "completed",
      native_id: "rec-meet-123",
      end_time: "2026-12-01T10:30:00Z",
      title: "Weekly Eng Sync",
      title_custom: "Weekly Eng Sync",
      action_items: [{ text: "Chốt benchmark latency trước release", owner: "Huy", segment_id: "seg-9" }],
    });

    const result = extractMeetingCarryover(
      upcomingTomorrow,
      [upcomingTomorrow, ...futureWeeks, failedRun, lastWeekCompleted],
      () => [],
    );
    expect(result).not.toBeNull();
    expect(result!.sourceMeetingId).toBe("150");
    expect(result!.matchReason).toBe("same-link");
    expect(result!.openActions).toHaveLength(1);
  });

  it("never cross-carries between different 1-on-1s, different clients, or disjoint attendee rosters", () => {
    const bobOneOnOne = mkMeeting({
      id: "401",
      live_status: "scheduled",
      title: "1-on-1 (Bob)",
      title_custom: "1-on-1 (Bob)",
    });
    const aliceOneOnOne = mkMeeting({
      id: "400",
      live_status: "completed",
      title: "1-on-1 (Alice)",
      title_custom: "1-on-1 (Alice)",
      action_items: [{ text: "Private coaching follow-up with Alice" }],
    });
    expect(extractMeetingCarryover(bobOneOnOne, [bobOneOnOne, aliceOneOnOne], () => [])).toBeNull();

    const globexCall = mkMeeting({
      id: "403",
      live_status: "scheduled",
      title: "Client Sync [Globex]",
      title_custom: "Client Sync [Globex]",
    });
    const acmeCall = mkMeeting({
      id: "402",
      live_status: "completed",
      title: "Client Sync [Acme]",
      title_custom: "Client Sync [Acme]",
      questions: [{ text: "Acme pricing discount approved?", status: "open" }],
    });
    expect(extractMeetingCarryover(globexCall, [globexCall, acmeCall], () => [])).toBeNull();

    const teamBPlanning = mkMeeting({
      id: "405",
      live_status: "scheduled",
      title: "Product Roadmap Sync #4",
      title_custom: "Product Roadmap Sync #4",
      attendees: [{ email: "bob@globex.test" }],
    });
    const teamAPlanning = mkMeeting({
      id: "404",
      live_status: "completed",
      title: "Product Roadmap Sync #3",
      title_custom: "Product Roadmap Sync #3",
      attendees: [{ email: "alice@acme.test" }],
      action_items: [{ text: "Ship Team A confidential feature" }],
    });
    expect(extractMeetingCarryover(teamBPlanning, [teamBPlanning, teamAPlanning], () => [])).toBeNull();
  });

  it("matches by recurring link first, filters done actions & answered questions, and formats brief context", () => {
    const upcoming = mkMeeting({
      id: "200",
      status: "past",
      live_status: "scheduled",
      native_id: "abc-defg-hij",
      title: "Weekly TINA Sync #15",
      title_custom: "Weekly TINA Sync #15",
    });
    const prevLink = mkMeeting({
      id: "150",
      native_id: "abc-defg-hij",
      title: "Weekly TINA Sync #14",
      title_custom: "Weekly TINA Sync #14",
      end_time: "2026-12-01T10:30:00Z",
      action_items: [
        { text: "Gửi bản dựng staging cho QA", owner: "Minh", due: "Thứ Sáu", segment_id: "seg-1" },
        { text: "Đã làm xong việc này", owner: "Linh", segment_id: "seg-2" },
      ],
      questions: [
        { text: "Ai duyệt ngân sách quý sau?", status: "open", segment_id: "seg-3" },
        { text: "Dùng vùng nào?", status: "answered", answer_summary: "us-east-1", segment_id: "seg-4" },
      ],
    });
    const doneId = recapActionItemId(prevLink.action_items![1], 1);

    const result = extractMeetingCarryover(upcoming, [upcoming, prevLink], (mid) => (mid === "150" ? [doneId] : []));
    expect(result).not.toBeNull();
    expect(result!.matchReason).toBe("same-link");
    expect(result!.sourceMeetingId).toBe("150");
    expect(result!.openActions).toEqual([
      { text: "Gửi bản dựng staging cho QA", owner: "Minh", due: "Thứ Sáu", segment_id: "seg-1" },
    ]);
    expect(result!.openQuestions).toEqual([
      { text: "Ai duyệt ngân sách quý sau?", status: "open", segment_id: "seg-3" },
    ]);
    expect(result!.agendaSuggestions).toEqual([
      "Follow up: Gửi bản dựng staging cho QA (@Minh · Thứ Sáu)",
      "Resolve open question: Ai duyệt ngân sách quý sau?",
    ]);
    const ctx = formatCarryoverBriefContext(result!);
    expect(ctx).toContain("Gửi bản dựng staging cho QA (@Minh, Thứ Sáu)");
    expect(ctx).toContain("Ai duyệt ngân sách quý sau?");
  });

  it("falls back to attendee + workspace overlap when links and titles differ", () => {
    const upcoming = mkMeeting({
      id: "300",
      live_status: "scheduled",
      title: "Q1 Roadmap Follow-up",
      title_custom: "Q1 Roadmap Follow-up",
      workspace_id: "ws-eng",
      attendees: [{ email: "linh@acme.test" }],
    });
    const prevByAttendees = mkMeeting({
      id: "290",
      title: "Architecture Deep Dive",
      title_custom: "Architecture Deep Dive",
      workspace_id: "ws-eng",
      attendees: [{ email: "linh@acme.test" }],
      questions: [{ text: "Cần nâng cấp Valkey lên 8.1 không?", status: "open" }],
    });
    const result = extractMeetingCarryover(upcoming, [upcoming, prevByAttendees], () => []);
    expect(result?.matchReason).toBe("same-attendees");
    expect(result?.openQuestions).toHaveLength(1);
  });

  it("enforces privacy boundaries: blocks private-to-shared leak, excludes self-email, and guards reusable links with disjoint attendees", () => {
    // 1. Private meeting must NEVER leak into a shared workspace meeting, even with 2 overlapping internal attendees.
    const sharedClientCall = mkMeeting({
      id: "501",
      live_status: "scheduled",
      title: "Acme Pricing Discussion",
      title_custom: "Acme Pricing Discussion",
      workspace_id: "acme-deal",
      attendees: [
        { email: "me@company.test" },
        { email: "boss@company.test" },
        { email: "buyer@acme.test" },
      ],
    });
    const privateHiringDebrief = mkMeeting({
      id: "500",
      live_status: "completed",
      title: "Hiring Debrief",
      title_custom: "Hiring Debrief",
      attendees: [
        { email: "me@company.test" },
        { email: "boss@company.test" },
      ],
      action_items: [{ text: "Send confidential compensation band" }],
    });
    expect(
      extractMeetingCarryover(sharedClientCall, [sharedClientCall, privateHiringDebrief], {
        getDoneIds: () => [],
        currentUserEmail: "me@company.test",
      }),
    ).toBeNull();

    // 2. Self-email alone must NOT match unrelated meetings in the same workspace.
    const wsCallB = mkMeeting({
      id: "503",
      live_status: "scheduled",
      title: "Design Critique",
      title_custom: "Design Critique",
      workspace_id: "ws-eng",
      attendees: [{ email: "me@company.test" }, { email: "designer@company.test" }],
    });
    const wsCallA = mkMeeting({
      id: "502",
      live_status: "completed",
      title: "Infra Postmortem",
      title_custom: "Infra Postmortem",
      workspace_id: "ws-eng",
      attendees: [{ email: "me@company.test" }, { email: "sre@company.test" }],
      action_items: [{ text: "Rotate Valkey certs" }],
    });
    expect(
      extractMeetingCarryover(wsCallB, [wsCallB, wsCallA], {
        getDoneIds: () => [],
        currentUserEmail: "me@company.test",
      }),
    ).toBeNull();

    // 3. Reused personal room link (same native_id) with disjoint external attendees must NOT leak across clients.
    const pmiClientB = mkMeeting({
      id: "505",
      live_status: "scheduled",
      native_id: "personal-room-777",
      title: "Demo with Globex",
      title_custom: "Demo with Globex",
      attendees: [{ email: "me@company.test" }, { email: "cto@globex.test" }],
    });
    const pmiClientA = mkMeeting({
      id: "504",
      live_status: "completed",
      native_id: "personal-room-777",
      title: "Demo with Acme",
      title_custom: "Demo with Acme",
      attendees: [{ email: "me@company.test" }, { email: "vp@acme.test" }],
      action_items: [{ text: "Send Acme custom discount sheet" }],
    });
    expect(
      extractMeetingCarryover(pmiClientB, [pmiClientB, pmiClientA], {
        getDoneIds: () => [],
        currentUserEmail: "me@company.test",
      }),
    ).toBeNull();
  });
});
