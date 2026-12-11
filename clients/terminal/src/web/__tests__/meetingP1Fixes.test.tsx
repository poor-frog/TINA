import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { computeSpeakerStats } from "../SpeakerTalkTime";
import { buildSmartFilterMatches, buildSmartTopics } from "../meetingSmartFilters";
import { fetchMeetingKnowledgeSnapshot } from "../meetingKnowledgeClient";
import { MeetingFactReviewsCard } from "../MeetingReviewCards";
import { PostMeetingDraft } from "../PostMeetingDraft";
import { MeetingBottomPlayer } from "../MeetingBottomPlayer";
import { MeetingSidePanel } from "../MeetingSidePanel";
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
}));

const SAMPLE_MEETING: MeetingMock = {
  id: "69",
  title: "Q3 Launch Sync",
  when: "Today",
  status: "past",
  live_status: "completed",
  platform: "Google Meet",
  participants: [{ name: "Alice", role: "Host", initials: "AL" }],
  mentioned: [],
  actions: [],
  transcript: [],
  insights: [],
};

describe("Đợt 2 P1 regression suite", () => {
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

  it("P1 #9: computeSpeakerStats groups by speakerId, skips drafts, rejects mixed epoch/relative ms, merges overlaps, and never fakes 145 wpm", () => {
    const lines: TranscriptLine[] = [
      // Draft must be ignored
      { id: "d1", t: "00:01", speaker: "Alice", speakerId: "spk-1", text: "draft words here", completed: false, tsMs: 0, endTsMs: 5000 },
      // Same speakerId whose name resolves from "Speaker" -> "Alice"
      { id: "s1", t: "00:02", speaker: "Speaker", speakerId: "spk-1", text: "one two three four five six seven eight nine ten", completed: true, tsMs: 0, endTsMs: 10_000 },
      // Overlapping segment for same speaker (5s..15s) -> merged total should be 15s, not 20s
      { id: "s2", t: "00:05", speaker: "Alice", speakerId: "spk-1", text: "eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty", completed: true, tsMs: 5_000, endTsMs: 15_000 },
      // Mismatched epoch vs relative timestamp -> must NOT clamp to 10 minutes
      { id: "s3", t: "00:20", speaker: "Bob", speakerId: "spk-2", text: "hello world from bob", completed: true, tsMs: 1000, endTsMs: 1_700_000_005_000 },
    ];

    const stats = computeSpeakerStats(lines);
    expect(stats.speakers).toHaveLength(2);
    const alice = stats.speakers.find((s) => s.speaker === "Alice")!;
    const bob = stats.speakers.find((s) => s.speaker === "Bob")!;

    // Alice: merged 0..15s = 15_000ms (0.25 min), 20 words => 80 wpm
    expect(alice.durationMs).toBe(15_000);
    expect(alice.words).toBe(20);
    expect(alice.wpm).toBe(80);

    // Bob: mismatched timebases -> fell back to estimate for duration (NOT 10 min clamp), and wpm MUST be 0 (not fake 145)
    expect(bob.durationMs).toBeLessThan(10_000);
    expect(bob.wpm).toBe(0);
  });

  it("P1 #10: buildSmartTopics does not collapse chapters on unresolved sibling and Vietnamese filters reject false positives", () => {
    const baseEpoch = 1_750_000_000_000;
    const lines: TranscriptLine[] = [
      { id: "1", t: "00:00", speaker: "An", text: "Chúng tôi có 3 đồng nghiệp và 2 đồng ý với ý thứ hai.", tsMs: baseEpoch, completed: true },
      { id: "2", t: "00:10", speaker: "An", text: "Bước thứ ba là kiểm tra mục thứ tư trong báo cáo.", tsMs: baseEpoch + 10_000, completed: true },
      { id: "3", t: "00:20", speaker: "Bình", text: "Ngân sách 20 triệu đồng, chốt họp thứ hai tuần sau.", tsMs: baseEpoch + 20_000, completed: true },
    ];

    const matches = buildSmartFilterMatches(lines, new Set(), new Set(), true);
    // False positives rejected
    expect(matches.pricing.has(lines[0])).toBe(false);
    expect(matches.dates.has(lines[0])).toBe(false);
    expect(matches.dates.has(lines[1])).toBe(false);
    // Genuine currency and weekday kept
    expect(matches.pricing.has(lines[2])).toBe(true);
    expect(matches.dates.has(lines[2])).toBe(true);

    // Unresolved chapter 2 must NOT collapse chapter 1 to only 1 line, and relative start_ms matches epoch lines
    const topics = buildSmartTopics(lines, [], [
      { title: "Kickoff", summary: "Intro", start_ms: 0 },
      { title: "Missing segment chapter", summary: "Unmatched", segment_id: "does-not-exist" },
      { title: "Budget", summary: "Numbers", start_ms: 20_000 },
    ]);
    expect(Array.from(topics.get("kickoff")?.lines ?? [])).toEqual([lines[0], lines[1]]);
    expect(Array.from(topics.get("budget")?.lines ?? [])).toEqual([lines[2]]);
  });

  it("P1 #11 (MeetingFactReviewsCard): surfaces load error on 500, survives HTML 502 on review, and never approves hidden unsaved drafts", async () => {
    // 1. Initial 500 surfaces alert instead of returning null
    globalThis.fetch = vi.fn(async () => new Response("Internal Error", { status: 500 })) as typeof fetch;
    const failed = render(<MeetingFactReviewsCard meetingId="69" defaultExpanded />);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    failed.unmount();

    // 2. Quick Approve while editor is hidden submits canonical current.text (not hidden draft), and 502 HTML fails gracefully
    const postedBodies: Array<Record<string, unknown>> = [];
    let attempt = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("?facts_only=true")) {
        return new Response(
          JSON.stringify({
            facts: [
              {
                fact: { id: "f-1", type: "action_item", text: "Original canonical task", evidence: [] },
                fingerprint: "fp-1",
                stale: false,
                review: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/facts/review") && init?.method === "POST") {
        attempt++;
        postedBodies.push(JSON.parse(String(init.body)));
        if (attempt === 1) {
          return new Response("<html>502 Bad Gateway</html>", { status: 502 });
        }
        return new Response(JSON.stringify({ revision: 1, text: "Original canonical task", status: "approved" }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    render(<MeetingFactReviewsCard meetingId="69" defaultExpanded />);
    expect(await screen.findByText("Original canonical task")).toBeTruthy();

    // Open editor, type an unsaved draft, then hide editor without saving
    fireEvent.click(screen.getByRole("button", { name: /Edit & source/i }));
    fireEvent.change(screen.getByLabelText("Edit extracted item"), { target: { value: "Hidden unsaved draft" } });
    fireEvent.click(screen.getByRole("button", { name: /Hide editor/i }));

    // Quick Approve hits 502 HTML first -> clean error message (not SyntaxError) and sends canonical text
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(postedBodies).toHaveLength(1));
    expect(postedBodies[0].text).toBe("Original canonical task");
    expect(await screen.findByText("Could not save review.")).toBeTruthy();
    expect(screen.queryByText(/Unexpected token/i)).toBeNull();
  });

  it("P1 #11 (PostMeetingDraft): resets state on meetingId change and skips missing source_ids in copy()", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/post-meeting-draft/69") {
        return new Response(
          JSON.stringify({
            workspaces: [{ slug: "ws1", name: "WS 1" }],
            job: {
              id: "j-69",
              status: "completed",
              workspace: "ws1",
              path: "notes/a.md",
              answer: {
                claims: [{ text: "Ship on Friday", source_ids: ["s1", "missing-id"] }],
                sources: [{ id: "s1", kind: "transcript", quote: "We ship Friday." }],
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("/api/post-meeting-draft/69?workspace=")) {
        return new Response(JSON.stringify({ documents: ["notes/a.md"] }), { status: 200 });
      }
      if (url === "/api/post-meeting-draft/70") {
        return new Response("Not found", { status: 404 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const { rerender } = render(<PostMeetingDraft meetingId="69" />);
    expect(await screen.findByText(/Ship on Friday/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Copy/i }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenCalledWith("- Ship on Friday [1]");
    expect(writeText.mock.calls[0][0]).not.toContain("[0]");

    // Switching meetingId to 70 (404) must reset and hide old meeting 69's draft immediately
    rerender(<PostMeetingDraft meetingId="70" />);
    await waitFor(() => expect(screen.queryByText(/Ship on Friday/)).toBeNull());
  });

  it("P1 #12: broken ?answer= does not wipe knowledge snapshot and Smart Search Cited Q&A excludes draft lines", async () => {
    const missingHex = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/workspace/meeting-knowledge/69") {
        return new Response(
          JSON.stringify({
            documents: [{ path: "notes/plan.md", title: "Launch Plan" }],
            segment_count: 3,
            facts: [],
            answers: [],
          }),
          { status: 200 },
        );
      }
      if (url === `/api/workspace/meeting-knowledge/69/answers/${missingHex}`) {
        return new Response(JSON.stringify({ detail: "Answer not found" }), { status: 404 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const snapshot = await fetchMeetingKnowledgeSnapshot("69", { linkedAnswerId: missingHex });
    expect(snapshot.documents).toEqual([{ path: "notes/plan.md", title: "Launch Plan" }]);
    expect(snapshot.linkedAnswerError).toBe("Answer not found");

    // Smart Search Cited Q&A must only send confirmed segments (excluding completed: false drafts)
    const confirmedLine: TranscriptLine = {
      id: "seg-confirmed",
      revision: 2,
      t: "00:05",
      speaker: "Alice",
      text: "Confirmed decision text",
      completed: true,
      tsMs: 5000,
    };
    const draftLine: TranscriptLine = {
      id: "seg-draft",
      revision: 0,
      t: "00:10",
      speaker: "Alice",
      text: "Interim draft text",
      completed: false,
      tsMs: 10000,
    };
    const postedPayloads: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/workspace/meeting-knowledge/69/ask" && init?.method === "POST") {
        postedPayloads.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            id: "cccccccccccccccccccccccccccccccc",
            question: "Summary",
            claims: [],
            sources: [],
            stale: false,
            coverage: { bounded: false, selected: 1, available: 1 },
            saved_path: null,
          }),
          { status: 200 },
        );
      }
      if (url === "/api/workspace/meeting-knowledge/69") {
        return new Response(JSON.stringify({ documents: [], segment_count: 1, facts: [], answers: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    render(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETING}
        meetings={[SAMPLE_MEETING]}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => undefined}
        lines={[confirmedLine, draftLine]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        smartFilter={{
          label: "Questions",
          lines: new Set([confirmedLine, draftLine]),
          onClear: () => undefined,
        }}
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    const askFilteredBtn = screen.getByRole("button", { name: "Summarize Questions with Ask Tina" });
    fireEvent.click(askFilteredBtn);
    await waitFor(() => expect(postedPayloads).toHaveLength(1));
    const sentSegments = postedPayloads[0].transcript_segments as Array<{ segment_id: string }>;
    expect(sentSegments.map((s) => s.segment_id)).toEqual(["seg-confirmed"]);
  });

  it("P1 #3 & Audio polish: scrollToSegment scrolls transcript row without audio and MeetingBottomPlayer persists speed/mute and formats >1h", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    const lineA: TranscriptLine = {
      id: "seg-target",
      t: "00:15",
      speaker: "Alice",
      text: "Jump right here!",
      completed: true,
      tsMs: 15_000,
    };

    render(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETING}
        meetings={[SAMPLE_MEETING]}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => undefined}
        lines={[lineA]}
        processedNotes={[]}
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
        scrollToSegment={{ segmentId: "seg-target", seq: 1 }}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    cleanup();

    // MeetingBottomPlayer formats 3900s as 1:05:00 and persists speed/mute across remounts
    const firstPlayer = render(
      <MeetingBottomPlayer
        fragments={[{ src: "/api/recordings/1/media/a.mp3", duration: 3900 }]}
        audioLoading={false}
        audioMessage=""
        isLive={false}
        fallbackDurationSec={3900}
        copiedTranscript={false}
        onCopyTranscript={() => undefined}
      />,
    );
    expect(screen.getByText(/1:05:00/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Playback speed 1x" }));
    fireEvent.click(screen.getByRole("button", { name: "Mute recording" }));
    expect(window.localStorage.getItem("tina.web.audioPlayer.speed")).toBe("1.25");
    expect(window.localStorage.getItem("tina.web.audioPlayer.muted")).toBe("true");
    firstPlayer.unmount();

    render(
      <MeetingBottomPlayer
        fragments={[{ src: "/api/recordings/1/media/a.mp3", duration: 3900 }]}
        audioLoading={false}
        audioMessage=""
        isLive={false}
        fallbackDurationSec={3900}
        copiedTranscript={false}
        onCopyTranscript={() => undefined}
      />,
    );
    expect(await screen.findByRole("button", { name: "Playback speed 1.25x" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unmute recording" })).toBeTruthy();
  });
});
