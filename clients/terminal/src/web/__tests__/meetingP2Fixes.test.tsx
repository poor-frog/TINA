import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MeetingExecutiveSummary } from "../MeetingExecutiveSummary";
import { MeetingSmartSearch } from "../MeetingSmartSearch";
import { MeetingSidePanel } from "../MeetingSidePanel";
import { MeetingDetailView } from "../MeetingDetailView";
import type { MeetingMock, TranscriptLine } from "../../surfaces/meetingModel";

const { mockStreamChatTurn, mockSessionHistory, mockListWorkspaceTree } = vi.hoisted(() => ({
  mockStreamChatTurn: vi.fn(),
  mockSessionHistory: vi.fn(),
  mockListWorkspaceTree: vi.fn(),
}));

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: mockStreamChatTurn,
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  sessionHistory: mockSessionHistory,
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: mockListWorkspaceTree,
  readWorkspaceFile: vi.fn().mockResolvedValue(null),
  readWorkspaceDocument: vi.fn().mockResolvedValue({ content: "", sha256: "a".repeat(64), writable: true }),
  saveWorkspaceDocument: vi.fn().mockResolvedValue({ sha256: "b".repeat(64), commit: null, commit_error: null }),
  deleteWorkspaceDocument: vi.fn().mockResolvedValue({ deleted: "" }),
}));

vi.mock("../../surfaces/liveMeetings", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetings")>("../../surfaces/liveMeetings");
  return {
    ...actual,
    fetchDurableTranscript: vi.fn().mockResolvedValue({ lines: [], notes: [], recordings: [] }),
    useMeetingLive: vi.fn().mockReturnValue({ transcript: [], connected: false, ended: false, retractedIds: new Set() }),
    refreshMeetings: vi.fn(),
  };
});

vi.mock("../../canvas/MeetingTranslation", () => ({
  useMeetingTranslation: vi.fn().mockReturnValue({ snapshot: null, error: "", retry: vi.fn() }),
}));

vi.mock("../../surfaces/liveMeetingStateApi", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetingStateApi")>("../../surfaces/liveMeetingStateApi");
  return {
    ...actual,
    readAllLiveMeetingState: vi.fn().mockResolvedValue(null),
  };
});

const SAMPLE_MEETING: MeetingMock = {
  id: "69",
  title: "Weekly Product Sync",
  when: "Today",
  status: "past",
  live_status: "completed",
  platform: "Google Meet",
  summary: "Initial server summary.",
  participants: [{ name: "Alice", role: "Host", initials: "AL" }],
  mentioned: [],
  actions: [],
  action_items: [{ text: "Send Q4 rollout plan", owner: "Alice", segment_id: "seg-1" }],
  transcript: [],
  insights: [],
};

describe("P2 polish & A11y regression suite", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/meetings/69");
    mockSessionHistory.mockResolvedValue({ turns: [] });
    mockListWorkspaceTree.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("MeetingExecutiveSummary aborts in-flight /annotate save when switching meetings", async () => {
    let observedSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>(() => undefined);
    }) as typeof fetch;

    const onSummarySaved = vi.fn();
    const { rerender } = render(
      <MeetingExecutiveSummary
        meetingId="69"
        meetingTitle="Meeting 69"
        summaryText="Old summary"
        phase="post"
        isLive={false}
        meetingsOnly={false}
        canEdit
        processingBusy={false}
        onGenerateAiNotes={vi.fn()}
        onAskRewrite={vi.fn()}
        onSummarySaved={onSummarySaved}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Edit AI Executive Summary"), { target: { value: "Edited summary" } });
    fireEvent.click(screen.getByRole("button", { name: /Save summary|Save/i }));

    await waitFor(() => expect(observedSignal).toBeDefined());
    expect(observedSignal!.aborted).toBe(false);

    rerender(
      <MeetingExecutiveSummary
        meetingId="70"
        meetingTitle="Meeting 70"
        summaryText="Other summary"
        phase="post"
        isLive={false}
        meetingsOnly={false}
        canEdit
        processingBusy={false}
        onGenerateAiNotes={vi.fn()}
        onAskRewrite={vi.fn()}
        onSummarySaved={onSummarySaved}
      />,
    );

    expect(observedSignal!.aborted).toBe(true);
    expect(onSummarySaved).not.toHaveBeenCalled();
  });

  it("MeetingSmartSearch truncates auto-topics at word boundaries and highlights active tracker", () => {
    const emptySet = new Set<TranscriptLine>();
    render(
      <MeetingSmartSearch
        id="smart-1"
        meeting={SAMPLE_MEETING}
        lines={[{ id: "s1", t: "00:05", speaker: "Alice", text: "Confirm customer launch requirements", completed: true }]}
        liveAssistState={{
          configured: true,
          enabled: true,
          readonly: false,
          can_configure: true,
          revision: 1,
          items: [
            {
              id: "ag-1",
              type: "agenda",
              text: "Confirm customer launch requirements checklist",
              status: "pending",
              revision: 1,
              human: false,
              provisional: false,
              stale: false,
              evidence: [],
            },
          ],
          summaries: { current: "", meeting: "" },
        }}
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
        activeTracker="Confirm customer launch"
        onRefresh={vi.fn()}
        onSelectDecisions={vi.fn()}
        onSelectFilter={vi.fn()}
        onSelectTopic={vi.fn()}
        onSelectSpeaker={vi.fn()}
        onSelectTracker={vi.fn()}
      />,
    );

    // Must break on word boundary ("Confirm customer launch"), NOT mid-word ("Confirm customer launch requirements".slice(0,36) -> "Confirm customer launch requirements" vs "Confirm customer launch requirement")
    const trackerBtn = screen.getByRole("button", { name: /Confirm customer launch/i });
    expect(trackerBtn.textContent).not.toContain("requirem");
    expect(trackerBtn.getAttribute("aria-pressed")).toBe("true");
    expect(trackerBtn.parentElement?.className).toContain("trackerChipRowActive");
  });

  it("MeetingSidePanel keeps composer focusable via readOnly during streaming and formats relative processed-note offsets cleanly", async () => {
    let resolveTurn!: (val: { reply: string }) => void;
    mockStreamChatTurn.mockImplementationOnce(() => new Promise((resolve) => { resolveTurn = resolve; }));
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ documents: [], segment_count: 0, facts: [], answers: [] }), { status: 200 }),
    ) as typeof fetch;

    const { rerender } = render(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETING}
        meetings={[SAMPLE_MEETING]}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={() => undefined}
        lines={[]}
        processedNotes={[{ id: "n1", speaker: "Alice", text: "Key recap point", t: 125 }]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    const textarea = screen.getByLabelText("Ask Tina about this meeting") as HTMLTextAreaElement;
    textarea.focus();
    fireEvent.change(textarea, { target: { value: "Summarize decisions" } });
    fireEvent.click(screen.getByRole("button", { name: "Send question" }));

    await waitFor(() => expect(textarea.readOnly).toBe(true));
    expect(textarea.disabled).toBe(false);
    expect(textarea.getAttribute("aria-busy")).toBe("true");
    resolveTurn({ reply: "All set." });
    await waitFor(() => expect(textarea.readOnly).toBe(false));

    // Switch to Transcript (empty raw lines fall back to processedNotes automatically with no Original ASR toggle)
    // and confirm relative offset `t: 125` renders "02:05" (not UTC+7 07:02:05).
    rerender(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETING}
        meetings={[SAMPLE_MEETING]}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => undefined}
        lines={[]}
        processedNotes={[{ id: "n1", speaker: "Alice", text: "Key recap point", t: 125 }]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: /Original ASR|Processed view/i })).toBeNull();
    expect(await screen.findByText("02:05")).toBeTruthy();
  });

  it("MeetingDetailView writes recap-act-* alias into doneIds for deduplicated memoryFacts tasks and closes Rename modal on Escape", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/transcripts/by-id/69/memory")) {
        return new Response(
          JSON.stringify({
            facts: [{ id: "fact-9", type: "action_item", text: "Send Q4 rollout plan" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 0, facts: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    render(
      <MeetingDetailView
        meetingId="69"
        meetings={[SAMPLE_MEETING]}
        listLoaded
        wsConnected
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    // Wait for memoryFacts to merge with m.action_items[0] ("Send Q4 rollout plan")
    expect(await screen.findByText("Send Q4 rollout plan")).toBeTruthy();
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining("/memory"), expect.anything()));

    fireEvent.click(screen.getByRole("button", { name: /^Mark done/i }));
    await waitFor(() => {
      const stored = JSON.parse(window.localStorage.getItem("tina.web.meetingPrefs.69") || "{}") as { doneIds?: string[] };
      expect(stored.doneIds).toContain("mem-fact-9");
      expect(stored.doneIds).toContain("recap-act-seg-1-0");
    });

    // Open Rename modal and press Escape -> modal closes cleanly
    fireEvent.click(screen.getByRole("button", { name: "Meeting options" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Rename meeting/i }));
    expect(screen.getByRole("dialog", { name: "Rename meeting" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Rename meeting" })).toBeNull());
  });
});
