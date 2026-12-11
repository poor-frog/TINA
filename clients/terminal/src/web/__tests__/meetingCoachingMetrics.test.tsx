/** Unit and integration tests for real deterministic Speaker Coaching Metrics (4 groups):
 *  1. Longest Monologue (<= 8s merge, > 8s or speaker-switch break) + click-to-jump
 *  2. Questions Asked per speaker (ignoring trivial interjections + merging recap questionSegmentIds)
 *  3. Bilingual VI + EN Filler Words (Unicode boundaries, zero false positives on "I like this" / "Được à?")
 *  4. True Conversation Turns, Avg Turn Length & Cross-Speaker Overlaps + AI Coaching skill prompt grounding */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

const mockFetchDurableTranscript = vi.fn();
const mockReadAllLiveMeetingState = vi.fn();
const mockStreamChatTurn = vi.fn();

vi.mock("../../surfaces/liveMeetings", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetings")>("../../surfaces/liveMeetings");
  return {
    ...actual,
    refreshMeetings: vi.fn(),
    fetchMeetingById: vi.fn(async () => null),
    fetchDurableTranscript: (...args: unknown[]) => mockFetchDurableTranscript(...args),
    seedLiveMeetingFromResponse: vi.fn(),
  };
});

vi.mock("../../surfaces/liveMeetingStateApi", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetingStateApi")>(
    "../../surfaces/liveMeetingStateApi",
  );
  return {
    ...actual,
    readAllLiveMeetingState: (...args: unknown[]) => mockReadAllLiveMeetingState(...args),
    mutateLiveMeetingState: vi.fn(),
  };
});

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn(async () => []),
  readWorkspaceFile: vi.fn(async () => ""),
  readWorkspaceDocument: vi.fn(async () => ({ content: "", sha256: "a".repeat(64), writable: true })),
  saveWorkspaceDocument: vi.fn(async () => ({ sha256: "b".repeat(64), commit: null, commit_error: null })),
  deleteWorkspaceDocument: vi.fn(async () => undefined),
  readWorkspaces: vi.fn(async () => []),
}));

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/meetingLive", () => ({
  useMeetingLive: () => ({ transcript: [], ended: false, connected: false }),
}));

vi.mock("../../canvas/MeetingTranslation", () => ({
  useMeetingTranslation: () => ({ snapshot: null, error: null, retry: vi.fn() }),
}));

import { computeSpeakerStats, extractFillerCounts } from "../SpeakerTalkTime";
import { MeetingDetailView } from "../MeetingDetailView";
import type { MeetingMock, TranscriptLine } from "../../surfaces/meetingModel";

describe("Speaker Coaching Metrics — Pure Computation (4 groups)", () => {
  it("computes merged Longest Monologue, true Conversation Turns, Questions Asked, Fillers, and Cross-Speaker Overlaps", () => {
    const lines: TranscriptLine[] = [
      // Quang speaks 2 contiguous segments (gap 2s <= 8s) -> 1 merged monologue of 65s starting at seg-mono-1 (00:10)
      {
        id: "seg-mono-1",
        t: "00:10",
        speaker: "Quang",
        text: "Ummm, kiểu như chúng ta cần rà soát lại lịch release. Bạn nghĩ sao về lịch deploy thứ Sáu?",
        tsMs: 10_000,
        endTsMs: 45_000,
        completed: true,
      },
      {
        id: "seg-mono-2",
        t: "00:47",
        speaker: "Quang",
        text: "Nói chung là phần backup đã chạy ổn. Ok? Hả?",
        tsMs: 47_000,
        endTsMs: 77_000,
        completed: true,
      },
      // Lan interrupts Quang at 74s (3s overlap >= 400ms) -> 1 cross-speaker overlap initiated by Lan
      {
        id: "seg-lan-1",
        t: "01:14",
        speaker: "Lan",
        text: "Actually, I like this rollout plan and we should check Light Mode contrast too.",
        tsMs: 74_000,
        endTsMs: 94_000,
        completed: true,
      },
      // Same speaker Lan after > 8s silence gap (105s - 94s = 11s) -> starts a new turn; un-punctuated recap question
      {
        id: "seg-lan-2",
        t: "01:45",
        speaker: "Lan",
        text: "Được à? Ừ đúng rồi, cần xác nhận hạn chót của bản vá này",
        tsMs: 105_000,
        endTsMs: 120_000,
        completed: true,
      },
      // Unconfirmed draft must be ignored completely
      {
        id: "seg-draft",
        t: "02:05",
        speaker: "Quang",
        text: "um um um um draft?",
        tsMs: 125_000,
        endTsMs: 185_000,
        completed: false,
      },
    ];

    const stats = computeSpeakerStats(lines, {
      questionSegmentIds: new Set(["seg-lan-2"]),
    });

    expect(stats.speakers).toHaveLength(2);
    const quang = stats.speakers.find((s) => s.speaker === "Quang")!;
    const lan = stats.speakers.find((s) => s.speaker === "Lan")!;

    // Group 1: Longest Monologue & true Conversation Turns
    expect(quang.conversationTurns).toBe(1);
    expect(quang.longestMonologue).toMatchObject({
      speaker: "Quang",
      durationMs: 65_000,
      segmentId: "seg-mono-1",
      time: "00:10",
    });
    expect(lan.conversationTurns).toBe(2);
    expect(lan.longestMonologue).toMatchObject({
      speaker: "Lan",
      durationMs: 20_000,
      segmentId: "seg-lan-1",
      time: "01:14",
    });
    expect(stats.longestMonologue?.segmentId).toBe("seg-mono-1");
    expect(stats.totalConversationTurns).toBe(3);

    // Group 2: Questions Asked (ignores "Ok?", "Hả?", "Được à?" while counting real & recap-tagged questions)
    expect(quang.questionsAsked).toBe(1);
    expect(lan.questionsAsked).toBe(1);
    expect(stats.totalQuestionsAsked).toBe(2);

    // Group 3: Bilingual Fillers (detects ummm->um, kiểu như, nói chung là, actually; ignores "I like this", "Được à?", "Ừ")
    expect(quang.fillerCount).toBe(3);
    expect(quang.topFillers.map((f) => f.term)).toEqual(expect.arrayContaining(["um", "kiểu như", "nói chung là"]));
    expect(lan.fillerCount).toBe(1);
    expect(lan.topFillers).toEqual([{ term: "actually", count: 1 }]);
    expect(stats.totalFillerCount).toBe(4);

    // Group 4: Cross-Speaker Overlaps
    expect(stats.hasMeasuredOverlaps).toBe(true);
    expect(stats.overlapCount).toBe(1);
    expect(lan.overlapsInitiated).toBe(1);
    expect(quang.overlapsInitiated).toBe(0);
  });

  it("extractFillerCounts avoids false positives on normal EN/VI words and detects contextual fillers", () => {
    const clean = extractFillerCounts("I like summer mornings. Được à? Ừ đúng rồi, bơ ngon quá.");
    expect(clean.size).toBe(0);

    const withFillers = extractFillerCounts("Ừmmm, tức là, like, you know we basically need to ship.");
    expect(withFillers.get("ừm")).toBe(1);
    expect(withFillers.get("tức là")).toBe(1);
    expect(withFillers.get("like")).toBe(1);
    expect(withFillers.get("you know")).toBe(1);
    expect(withFillers.get("basically")).toBe(1);
  });

  it("hides overlaps measurement flag on single-speaker meetings", () => {
    const stats = computeSpeakerStats([
      { id: "s1", t: "00:05", speaker: "Solo", text: "Hello team.", tsMs: 5_000, endTsMs: 25_000, completed: true },
    ]);
    expect(stats.hasMeasuredOverlaps).toBe(false);
    expect(stats.overlapCount).toBe(0);
  });
});

describe("Speaker Coaching Metrics — Smart Search UI & AI Skill Integration", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockReadAllLiveMeetingState.mockReset().mockResolvedValue(null);
    mockStreamChatTurn.mockReset().mockResolvedValue({ aborted: false, terminal: true, sawVisibleOutput: true });
    mockFetchDurableTranscript.mockReset().mockResolvedValue({
      notes: [],
      lines: [
        {
          id: "seg-mono-1",
          t: "00:10",
          speaker: "Quang",
          text: "Ummm, kiểu như chúng ta cần chốt kế hoạch. Bạn nghĩ sao về lịch deploy?",
          tsMs: 10_000,
          endTsMs: 70_000,
          completed: true,
        },
        {
          id: "seg-lan-1",
          t: "01:05",
          speaker: "Lan",
          text: "Actually, mình chốt deploy thứ Sáu nhé.",
          tsMs: 65_000,
          endTsMs: 85_000,
          completed: true,
        },
      ],
    });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/recordings/")) return new Response(JSON.stringify({ recordings: [] }), { status: 200 });
      if (url.includes("/memory")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("/voice-drafts")) return new Response("{}", { status: 404 });
      if (url.includes("facts_only=true")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/discussion-reviews/")) return new Response(JSON.stringify({ report: null }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("renders Coaching Metrics, scopes by selected speaker, jumps on Longest Monologue click, and grounds Coaching AI Skill", async () => {
    const meeting: MeetingMock = {
      id: "60",
      native_id: "bha-zisu-nha",
      title: "Weekly TINA Review",
      title_custom: "Weekly TINA Review",
      when: "Dec 7, 06:40 PM",
      start_time: "2026-12-07T11:40:00.000Z",
      end_time: "2026-12-07T11:45:00.000Z",
      status: "past",
      live_status: "completed",
      platform: "Google Meet",
      shared: false,
      summary: "- **Plan:** Ship Friday.",
      meeting_type: "general",
      docs: [],
      participants: [
        { name: "Quang", role: "Host", initials: "Q" },
        { name: "Lan", role: "Participant", initials: "L" },
      ],
      mentioned: [],
      actions: [],
      transcript: [],
      insights: [],
    };

    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang", firstName: "Quang", email: "q@example.com", image: null }}
        onBack={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Show Smart Search" }));
    const coachingRegion = await screen.findByRole("region", { name: "Speaker coaching metrics" });

    // Meeting-wide coaching stats
    const monoBtn = within(coachingRegion).getByRole("button", {
      name: /Jump to longest monologue by Quang, 1m/i,
    });
    expect(within(coachingRegion).getByText("Overlaps")).toBeTruthy();
    expect(within(coachingRegion).getByLabelText("Top filler words").textContent).toContain("um ×1");

    // Clicking Longest Monologue switches right panel to Transcript
    fireEvent.click(monoBtn);
    expect(screen.getByRole("tab", { name: /Transcript/i }).getAttribute("aria-selected")).toBe("true");

    // Selecting speaker Lan scopes Coaching Metrics to Lan
    const donut = screen.getByTestId("lucian-speaker-donut");
    fireEvent.click(within(donut).getByRole("button", { name: /Lan/i }));
    expect(within(coachingRegion).getByText("Lan")).toBeTruthy();
    expect(
      within(coachingRegion).getByRole("button", { name: /Jump to longest monologue by Lan, 20s/i }),
    ).toBeTruthy();

    // Coaching AI Skill receives measured telemetry in its prompt
    fireEvent.click(screen.getByRole("tab", { name: /AI Skills/i }));
    const runButtons = screen.getAllByRole("button", { name: /^Run skill$/i });
    fireEvent.click(runButtons[3]); // 4th built-in skill = "Coaching and Talk Balance"
    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalled());
    const sentReq = mockStreamChatTurn.mock.calls[0]?.[0] as { prompt: string };
    expect(sentReq.prompt).toContain("Measured transcript telemetry");
    expect(sentReq.prompt).toContain("longest monologue 1m");
    expect(sentReq.prompt).toContain("Total cross-speaker overlaps: 1");
  });
});
