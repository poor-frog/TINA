/** Tests for Smart Search sidebar enhancements (Items 2, 3, 4, 5):
 *  2. AI Recap questions/action_items wired into AI Filters, muted zero-count tiles, Decisions jump scroll
 *  3. Deduplicated Meeting Metrics (Words / Avg pace / Turns), single-speaker compact bar, multi-speaker slice filter + reset across meetings
 *  4. Topic Trackers confirmed-only hits, case-insensitive remove, Escape/Cancel form, single A11y toggle, chapter suggestions
 *  5. Streamlined header Refresh icon button + Close Smart Search panel button */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

const mockRefreshMeetings = vi.fn();
const mockReadAllLiveMeetingState = vi.fn();
const mockFetchDurableTranscript = vi.fn();

vi.mock("../../surfaces/liveMeetings", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetings")>("../../surfaces/liveMeetings");
  return {
    ...actual,
    refreshMeetings: () => mockRefreshMeetings(),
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
  streamChatTurn: vi.fn(async () => ({ aborted: false, terminal: true, sawVisibleOutput: true })),
}));

vi.mock("../../surfaces/meetingLive", () => ({
  useMeetingLive: () => ({ transcript: [], ended: false, connected: false }),
}));

vi.mock("../../canvas/MeetingTranslation", () => ({
  useMeetingTranslation: () => ({ snapshot: null, error: null, retry: vi.fn() }),
}));

import { MeetingDetailView } from "../MeetingDetailView";
import { MeetingSmartSearch } from "../MeetingSmartSearch";
import { LucianSpeakerDonut } from "../lucian/LucianSpeakerDonut";
import type { MeetingMock, TranscriptLine } from "../../surfaces/meetingModel";

function makeMeeting(overrides: Partial<MeetingMock> = {}): MeetingMock {
  return {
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
    summary: "- **Rollout:** Confirmed Floci release checklist.",
    meeting_type: "general",
    decisions: [{ text: "Ship release on Friday", owner: "Quang Thanh" }],
    action_items: [{ text: "Verify Floci health", owner: "Quang Thanh", segment_id: "seg-act" }],
    questions: [{ text: "Need to verify backup window", status: "open", segment_id: "seg-q" }],
    chapters: [
      { title: "Floci Rollout", summary: "Release plan.", start_ms: 10000, segment_id: "seg-act" },
      { title: "Backup Window", summary: "Retention checks.", start_ms: 40000, segment_id: "seg-q" },
    ],
    docs: [],
    participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

function stubIdleFetches() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/recordings/")) return new Response(JSON.stringify({ recordings: [] }), { status: 200 });
    if (url.includes("/memory")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
    if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
    if (url.includes("/voice-drafts")) return new Response("{}", { status: 404 });
    if (url.includes("facts_only=true")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
    if (url.includes("/discussion-reviews/")) return new Response(JSON.stringify({ report: null }), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
}

describe("Smart Search Sidebar Polish — Items 2, 3, 4, 5", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    mockRefreshMeetings.mockReset();
    mockReadAllLiveMeetingState.mockReset().mockResolvedValue(null);
    mockFetchDurableTranscript.mockReset().mockResolvedValue({
      notes: [],
      lines: [
        {
          id: "seg-act",
          t: "00:10",
          speaker: "Quang Thanh",
          text: "We will verify Floci health after rebuild.",
          tsMs: 10_000,
          endTsMs: 40_000,
          completed: true,
        },
        {
          id: "seg-q",
          t: "00:40",
          speaker: "Quang Thanh",
          text: "Need to check the backup window before release.",
          tsMs: 40_000,
          endTsMs: 70_000,
          completed: true,
        },
      ],
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("Items 2, 3 & 5: connects AI Recap questions/actions to AI Filters, deduplicates Meeting Metrics, compacts 1-speaker donut, scrolls to Decisions, and closes rail via header button", async () => {
    globalThis.fetch = stubIdleFetches();
    const scrollIntoViewMock = vi.fn();
    const origScrollIntoView = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoViewMock;

    try {
      render(
        <MeetingDetailView
          meetingId="60"
          meetings={[makeMeeting()]}
          listLoaded
          wsConnected={false}
          meetingsOnly={false}
          canOpenTerminal={false}
          user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
          onBack={() => undefined}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "Show Smart Search" }));
      const sidebar = screen.getByRole("complementary", { name: "Smart Search and Talk time & metrics" });

      // Item 2: AI Recap questions (even without `?`) & action_items populate AI Filters counts
      const filtersRegion = within(sidebar).getByRole("region", { name: "AI filters" });
      expect(await within(filtersRegion).findByRole("button", { name: "Questions, 1 matching segment" })).toBeTruthy();
      expect(within(filtersRegion).getByRole("button", { name: "Tasks, 1 matching segment" })).toBeTruthy();
      const emptyPricing = within(filtersRegion).getByRole("button", { name: "Pricing, 0 matching segments" });
      expect((emptyPricing as HTMLButtonElement).disabled).toBe(true);
      expect(emptyPricing.className).toContain("filterTileEmpty");

      // Item 3a: Meeting Metrics shows Words, Avg pace, Turns without duplicating "Spoken time"
      const metricsRegion = within(sidebar).getByRole("region", { name: "Meeting signals" });
      expect(within(metricsRegion).queryByText("Spoken time")).toBeNull();
      expect(within(metricsRegion).getByText("Words")).toBeTruthy();
      expect(within(metricsRegion).getByText("Avg pace")).toBeTruthy();
      expect(within(metricsRegion).getByText("Turns")).toBeTruthy();

      // Item 3b: Single-speaker donut uses compact bar card (no 176x176 SVG) and toggles speaker filter on click
      const donut = within(sidebar).getByTestId("lucian-speaker-donut");
      expect(donut.className).toContain("u097-single");
      expect(donut.querySelector("svg")).toBeNull();
      const soloBtn = within(donut).getByRole("button");
      expect(soloBtn.getAttribute("aria-pressed")).toBe("false");
      fireEvent.click(soloBtn);
      expect(soloBtn.getAttribute("aria-pressed")).toBe("true");

      // Item 2b: Decisions tile switches to Action Items tab and scrolls to Key Decisions
      fireEvent.click(within(filtersRegion).getByRole("button", { name: /Decisions/i }));
      await waitFor(() => expect(scrollIntoViewMock).toHaveBeenCalled());

      // Item 5 (Option A): Refresh is an icon button, center bar omits duplicate toggle while open, bottom player omits redundant Talk time button, and sidebar header has the sole Hide Smart Search button
      expect(screen.queryByRole("button", { name: "Talk time" })).toBeNull();
      const refreshBtn = within(sidebar).getByRole("button", { name: "Refresh speaker metrics" });
      expect(refreshBtn.querySelector("svg")).not.toBeNull();
      expect(screen.queryByRole("button", { name: "Show Smart Search" })).toBeNull();
      const hideButtons = screen.getAllByRole("button", { name: "Hide Smart Search" });
      expect(hideButtons).toHaveLength(1);
      expect(sidebar.contains(hideButtons[0])).toBe(true);
      fireEvent.click(hideButtons[0]);
      expect(screen.queryByRole("complementary", { name: "Smart Search and Talk time & metrics" })).toBeNull();
      expect(screen.getByRole("button", { name: "Show Smart Search" })).toBeTruthy();
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
    }
  });

  it("Item 3c: multi-speaker LucianSpeakerDonut filters speaker on slice click and preserves exclude checkbox", () => {
    const onSelectSpeaker = vi.fn();
    render(
      <LucianSpeakerDonut
        speakers={[
          { speaker: "Quang", durationMs: 60_000, sharePct: 60, words: 150, wpm: 150, turns: 4, color: "#91d7be" },
          { speaker: "Lan", durationMs: 40_000, sharePct: 40, words: 100, wpm: 150, turns: 3, color: "#3bb29b" },
        ]}
        activeSpeaker=""
        onSelectSpeaker={onSelectSpeaker}
      />,
    );
    const donut = screen.getByTestId("lucian-speaker-donut");
    const slices = donut.querySelectorAll("circle.u097-sg");
    expect(slices).toHaveLength(2);
    fireEvent.click(slices[1]);
    expect(onSelectSpeaker).toHaveBeenCalledWith("Lan");

    const excludeLan = screen.getByRole("checkbox", { name: /Exclude Lan in donut chart/i });
    fireEvent.click(excludeLan);
    expect(excludeLan.getAttribute("aria-checked")).toBe("false");
  });

  it("Item 4: Topic Trackers excludes draft lines, supports Escape/Cancel, case-insensitive remove, single A11y toggle, and chapter suggestions", () => {
    const emptySet = new Set<TranscriptLine>();
    const onSelectTracker = vi.fn();
    window.localStorage.setItem("tina.web.topicTrackers.v1", JSON.stringify(["Floci"]));

    render(
      <MeetingSmartSearch
        id="smart-test"
        meeting={makeMeeting()}
        lines={[
          { id: "c1", t: "00:05", speaker: "Quang", text: "Floci deployment is live.", completed: true },
          { id: "d1", t: "00:10", speaker: "Quang", text: "Draft Floci unconfirmed segment.", completed: false },
        ]}
        liveAssistState={null}
        matches={{
          questions: emptySet,
          tasks: emptySet,
          metrics: emptySet,
          pricing: emptySet,
          dates: emptySet,
          topics: emptySet,
        }}
        hasTranscript
        showPostFilters
        decisionCount={0}
        discussionSignals={null}
        isLive={false}
        refreshing={false}
        activeSpeaker=""
        activeFilter={null}
        topics={new Map()}
        activeTopic=""
        activeTracker="floci"
        onRefresh={vi.fn()}
        onClose={vi.fn()}
        onSelectDecisions={vi.fn()}
        onSelectFilter={vi.fn()}
        onSelectTopic={vi.fn()}
        onSelectSpeaker={vi.fn()}
        onSelectTracker={onSelectTracker}
      />,
    );

    const trackerRegion = screen.getByRole("region", { name: "Topic trackers" });

    // Single WCAG accordion toggle (no duplicate chevron button)
    const toggleButtons = trackerRegion.querySelectorAll("button[aria-expanded]");
    expect(toggleButtons).toHaveLength(1);
    expect(within(trackerRegion).queryByRole("button", { name: /Collapse topic trackers/i })).toBeNull();

    // Confirmed-only hit count: 1 (draft line excluded)
    const flociBtn = within(trackerRegion).getByRole("button", { name: /^Floci\s*1$/i });
    expect(flociBtn.textContent).toContain("1");
    expect(flociBtn.getAttribute("aria-pressed")).toBe("true");

    // Case-insensitive remove clears activeTracker ("floci" vs "Floci")
    fireEvent.click(within(trackerRegion).getByRole("button", { name: "Remove Floci" }));
    expect(onSelectTracker).toHaveBeenCalledWith("");

    // Escape closes Add topic tracker form cleanly
    fireEvent.click(within(trackerRegion).getByRole("button", { name: "Add topic tracker" }));
    const input = within(trackerRegion).getByLabelText("New topic keyword");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(within(trackerRegion).queryByLabelText("New topic keyword")).toBeNull();

    // Chapter suggestions appear and 1-click tracks + filters
    const suggestions = within(trackerRegion).getByRole("group", { name: "Suggested topic trackers" });
    fireEvent.click(within(suggestions).getByRole("button", { name: /Floci Rollout/i }));
    expect(onSelectTracker).toHaveBeenCalledWith("Floci Rollout");
  });
});
