/** Unit and integration tests for Phương án 1:
 *  - `buildMeetingOutlineChapters` filters out raw sentence-level `copilot-notes` (empty/generic/speaker
 *    chapters), groups real topic chapters, merges Live Assist milestones, and sorts chronologically.
 *  - `MeetingDetailView` hides empty `Chapters & Outline` and surfaces `Key Decisions` with clickable
 *    audio-timestamp jump directly on the `Notes` tab. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { buildMeetingOutlineChapters, MeetingDetailView } from "../MeetingDetailView";
import type { MeetingMock } from "../../surfaces/meetingModel";

vi.mock("../../surfaces/liveMeetings", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetings")>("../../surfaces/liveMeetings");
  return {
    ...actual,
    fetchDurableTranscript: vi.fn().mockResolvedValue({
      lines: [
        { id: "seg-1", t: "00:05", speaker: "Quang Thanh", text: "Bắt đầu họp.", tsMs: 5_000 },
        { id: "seg-42", t: "01:35", speaker: "Linh", text: "Chốt dùng AWS S3 cho staging.", tsMs: 95_000 },
      ],
      notes: [
        { id: "n1", speaker: "Quang Thanh", chapter: "", text: "I don't have a picture.", t: 248 },
        { id: "n2", speaker: "Quang Thanh", chapter: "Live Transcript", text: "No.", t: 270 },
        { id: "n3", speaker: "Quang Thanh", chapter: "Quang Thanh", text: "Ờ.", t: 126 },
      ],
      recordings: [],
    }),
    fetchMeetingById: vi.fn(),
    refreshMeetings: vi.fn().mockResolvedValue(undefined),
    seedLiveMeetingFromResponse: vi.fn(),
  };
});

vi.mock("../../surfaces/meetingLive", () => ({
  useMeetingLive: () => ({
    transcript: [],
    retractedIds: [],
    connected: false,
    ended: false,
  }),
}));

vi.mock("../../canvas/MeetingTranslation", () => ({
  useMeetingTranslation: () => ({
    snapshot: null,
    error: "",
    retry: vi.fn(),
  }),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  sessionHistory: vi.fn().mockResolvedValue({ turns: [] }),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn().mockResolvedValue([]),
  saveWorkspaceDocument: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: vi.fn(),
}));

const SAMPLE_MEETING: MeetingMock = {
  id: "69",
  native_id: "iyw-pyvz-zer",
  title: "Sprint 14 Review",
  title_custom: "Sprint 14 Review",
  when: "Dec 1 · 05:45 PM",
  status: "past",
  live_status: "completed",
  platform: "Google Meet",
  participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
  attendees: [],
  mentioned: [],
  actions: [],
  transcript: [],
  insights: [],
};

describe("buildMeetingOutlineChapters — filtering, grouping & chronological sort", () => {
  it("drops raw transcript notes with empty, generic, or speaker-mirrored chapter titles", () => {
    const result = buildMeetingOutlineChapters({
      durableNotes: [
        { id: "1", speaker: "Quang Thanh", chapter: "", text: "I don't have a picture.", t: 248 },
        { id: "2", speaker: "Quang Thanh", chapter: "Live Transcript", text: "No.", t: 270 },
        { id: "3", speaker: "Quang Thanh", chapter: "Discussion", text: "Ờ.", t: 126 },
        { id: "4", speaker: "Quang Thanh", chapter: "Quang Thanh", text: "Thành phố.", t: 123 },
        { id: "5", speaker: "Linh", chapter: "Real Topic", text: "Withdrawn note", t: 60, withdrawn: true },
      ],
      liveAssistItems: [],
      firstTsMs: 0,
    });
    expect(result).toEqual([]);
  });

  it("groups authentic topic chapters, merges Live Assist agenda/conclusions, skips cancelled items, and sorts chronologically", () => {
    const result = buildMeetingOutlineChapters({
      durableNotes: [
        // Deliberately out of order: 04:30 before 02:03
        {
          id: "n-late",
          speaker: "Minh",
          chapter: "Deployment Plan",
          text: "Ship to staging Friday.",
          t: 270,
          evidence: [{ segment_id: "seg-late" }],
        },
        {
          id: "n-early-2",
          speaker: "Linh",
          chapter: "Budget & Pricing",
          text: "Keep monthly spend under $500.",
          t: 150,
          evidence: [{ segment_id: "seg-early-2" }],
        },
        {
          id: "n-early-1",
          speaker: "Quang Thanh",
          chapter: "Budget & Pricing",
          text: "Reviewed AWS S3 costs.",
          t: 123,
          evidence: [{ segment_id: "seg-early-1" }],
        },
      ],
      liveAssistItems: [
        {
          id: "la-1",
          type: "agenda",
          status: "active",
          text: "Kickoff & goals",
          evidence: [{ segment_id: "seg-0", start_ms: 15_000 }],
        },
        {
          id: "la-2",
          type: "conclusion",
          status: "confirmed",
          text: "Approved Tavily as primary search.",
          evidence: [{ segment_id: "seg-mid", start_ms: 200_000 }],
        },
        {
          id: "la-cancelled",
          type: "conclusion",
          status: "cancelled",
          text: "Old cancelled decision",
          evidence: [{ segment_id: "seg-x", start_ms: 50_000 }],
        },
      ],
      firstTsMs: 0,
    });

    expect(result).toEqual([
      {
        id: "la-1",
        time: "00:15",
        seconds: 15,
        title: "Topic",
        summary: "Kickoff & goals",
        segmentId: "seg-0",
      },
      {
        id: "n-early-1",
        time: "02:03",
        seconds: 123,
        title: "Budget & Pricing",
        summary: "Reviewed AWS S3 costs. Keep monthly spend under $500.",
        segmentId: "seg-early-1",
      },
      {
        id: "la-2",
        time: "03:20",
        seconds: 200,
        title: "Decision",
        summary: "Approved Tavily as primary search.",
        segmentId: "seg-mid",
      },
      {
        id: "n-late",
        time: "04:30",
        seconds: 270,
        title: "Deployment Plan",
        summary: "Ship to staging Friday.",
        segmentId: "seg-late",
      },
    ]);
  });

  it("hydrates server-grounded post-meeting AI topic chapters chronologically and filters generic titles", () => {
    const result = buildMeetingOutlineChapters({
      durableNotes: [
        { id: "raw-1", speaker: "Quang Thanh", chapter: "Live Transcript", text: "Hello", t: 10 },
      ],
      aiChapters: [
        {
          title: "Product Demo Assignment",
          summary: "Lan owns recording the product demo video by Saturday.",
          start_ms: 215_000,
          segment_id: "seg-88",
        },
        {
          title: "Live Transcript",
          summary: "Should be dropped as a generic label.",
          start_ms: 10_000,
          segment_id: "seg-2",
        },
        {
          title: "Market Price Check",
          summary: "Team reviewed current Bitcoin and gold prices before opening the sprint.",
          start_ms: 15_000,
          segment_id: "seg-4",
        },
      ],
      firstTsMs: 0,
    });

    expect(result).toEqual([
      {
        id: "ai-ch-2-seg-4",
        time: "00:15",
        seconds: 15,
        title: "Market Price Check",
        summary: "Team reviewed current Bitcoin and gold prices before opening the sprint.",
        segmentId: "seg-4",
      },
      {
        id: "ai-ch-0-seg-88",
        time: "03:35",
        seconds: 215,
        title: "Product Demo Assignment",
        summary: "Lan owns recording the product demo video by Saturday.",
        segmentId: "seg-88",
      },
    ]);
  });
});

describe("MeetingDetailView Notes tab — hides raw-transcript Chapters & surfaces Key Decisions", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.history.replaceState({}, "", "/meetings/69");
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("hides Chapters & Outline when durableNotes lack real chapters and renders Key Decisions with timestamp jump on Notes tab", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/transcripts/by-id/69/memory") {
        return new Response(
          JSON.stringify({
            facts: [
              {
                id: "dec-1",
                type: "decision",
                text: "Chốt dùng AWS S3 cho staging",
                evidence: [
                  {
                    segment_id: "seg-42",
                    speaker_name: "Linh",
                    start_ms: 95_000,
                    quote: "Chốt dùng AWS S3 cho staging.",
                  },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/post-meeting-draft/")) {
        return new Response("{}", { status: 404 });
      }
      if (url.includes("/voice-drafts")) {
        return new Response(JSON.stringify({ drafts: [] }), { status: 200 });
      }
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 2, facts: [] }), { status: 200 });
      }
      if (url.includes("/voice-assistant")) {
        return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      }
      if (url.includes("/state")) {
        return new Response(JSON.stringify({ configured: false, enabled: false, items: [] }), { status: 200 });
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

    // Key Decisions must appear directly on the Notes tab with speaker and 01:35 jump button
    const decisionsSection = await screen.findByRole("region", { name: "Key decisions" });
    expect(decisionsSection.textContent).toContain("Chốt dùng AWS S3 cho staging");
    expect(decisionsSection.textContent).toContain("@Linh");
    const jumpBtn = within(decisionsSection).getByRole("button", { name: /Jump to decision at 01:35/i });

    // Raw transcript notes MUST NOT render a 46-line Chapters & Outline section
    expect(screen.queryByRole("region", { name: "Chapters and outline" })).toBeNull();
    expect(screen.queryByText("I don't have a picture.")).toBeNull();

    // Clicking the timestamp button jumps the right panel to Transcript tab
    fireEvent.click(jumpBtn);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Transcript/i }).getAttribute("aria-selected")).toBe("true");
    });
  });

  it("renders persisted post-meeting AI chapters inside Chapters & Outline with chronological clocks and click-to-jump", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/transcripts/by-id/69/memory") {
        return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      }
      if (url.includes("/api/post-meeting-draft/")) {
        return new Response("{}", { status: 404 });
      }
      if (url.includes("/voice-drafts")) {
        return new Response(JSON.stringify({ drafts: [] }), { status: 200 });
      }
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 2, facts: [] }), { status: 200 });
      }
      if (url.includes("/voice-assistant")) {
        return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      }
      if (url.includes("/state")) {
        return new Response(JSON.stringify({ configured: false, enabled: false, items: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const meetingWithChapters: MeetingMock = {
      ...SAMPLE_MEETING,
      chapters: [
        {
          title: "AWS S3 Storage Decision",
          summary: "Linh confirmed using AWS S3 for staging recordings.",
          start_ms: 95_000,
          segment_id: "seg-42",
        },
        {
          title: "Meeting Kickoff",
          summary: "Quang Thanh opened the sprint review and set goals.",
          start_ms: 5_000,
          segment_id: "seg-1",
        },
      ],
    };

    render(
      <MeetingDetailView
        meetingId="69"
        meetings={[meetingWithChapters]}
        listLoaded
        wsConnected
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const chaptersSection = await screen.findByRole("region", { name: "Chapters and outline" });
    expect(chaptersSection.textContent).toContain("Meeting Kickoff");
    expect(chaptersSection.textContent).toContain("AWS S3 Storage Decision");
    const buttons = within(chaptersSection).getAllByRole("button");
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(["00:05", "01:35"]);

    fireEvent.click(buttons[1]);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Transcript/i }).getAttribute("aria-selected")).toBe("true");
    });
  });

  it("renders persisted post-meeting recap decisions and structured action items (owner, due, timestamp jump) without Live Assist", async () => {
    const { parseMeetingActionItems, parseMeetingDecisions } = await import("../../surfaces/liveMeetings");
    expect(parseMeetingDecisions([
      { text: "Chốt dùng AWS S3 cho staging.", owner: "Linh", start_ms: 95_000, segment_id: "seg-42" },
      { text: "Chốt dùng AWS S3 cho staging.", owner: "Linh", start_ms: 95_000, segment_id: "seg-42" },
      { text: "   " },
    ])).toEqual([
      { text: "Chốt dùng AWS S3 cho staging.", owner: "Linh", start_ms: 95_000, segment_id: "seg-42" },
    ]);
    expect(parseMeetingActionItems([
      { text: "Cập nhật bộ lọc Prompt Injection", owner: "Minh", due: "Thứ Sáu", start_ms: 95_000, segment_id: "seg-42" },
      { text: "" },
    ])).toEqual([
      { text: "Cập nhật bộ lọc Prompt Injection", owner: "Minh", due: "Thứ Sáu", start_ms: 95_000, segment_id: "seg-42" },
    ]);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/transcripts/by-id/69/memory") {
        return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      }
      if (url.includes("/api/post-meeting-draft/")) {
        return new Response("{}", { status: 404 });
      }
      if (url.includes("/voice-drafts")) {
        return new Response(JSON.stringify({ drafts: [] }), { status: 200 });
      }
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 2, facts: [] }), { status: 200 });
      }
      if (url.includes("/voice-assistant")) {
        return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      }
      if (url.includes("/state")) {
        return new Response(JSON.stringify({ configured: false, enabled: false, items: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const meetingWithRecapData: MeetingMock = {
      ...SAMPLE_MEETING,
      decisions: [
        {
          text: "Chốt dùng AWS S3 cho staging.",
          owner: "Linh",
          start_ms: 95_000,
          segment_id: "seg-42",
        },
      ],
      action_items: [
        {
          text: "Cập nhật bộ lọc Prompt Injection",
          owner: "Minh",
          due: "Thứ Sáu",
          start_ms: 95_000,
          segment_id: "seg-42",
        },
      ],
    };

    render(
      <MeetingDetailView
        meetingId="69"
        meetings={[meetingWithRecapData]}
        listLoaded
        wsConnected
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const decisionsSection = await screen.findByRole("region", { name: "Key decisions" });
    expect(decisionsSection.textContent).toContain("Chốt dùng AWS S3 cho staging.");
    expect(decisionsSection.textContent).toContain("@Linh");
    expect(within(decisionsSection).getByRole("button", { name: /Jump to decision at 01:35/i })).toBeTruthy();

    const actionsSection = await screen.findByRole("region", { name: "Action items" });
    expect(actionsSection.textContent).toContain("Cập nhật bộ lọc Prompt Injection");
    expect(actionsSection.textContent).toContain("@Minh");
    expect(actionsSection.textContent).toContain("Thứ Sáu");
    const actionJump = within(actionsSection).getByRole("button", { name: /Jump to action item at 01:35/i });
    fireEvent.click(actionJump);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Transcript/i }).getAttribute("aria-selected")).toBe("true");
    });
  });

  it("enriches duplicate memory action items with recap owner/due and avoids 00:00 flash for epoch start_ms before transcript loads", async () => {
    const liveMod = await import("../../surfaces/liveMeetings");
    vi.mocked(liveMod.fetchDurableTranscript).mockResolvedValueOnce({
      lines: [],
      notes: [],
      recordings: [],
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/transcripts/by-id/69/memory") {
        return new Response(
          JSON.stringify({
            facts: [
              {
                id: "f-1",
                type: "action_item",
                text: "Cập nhật bộ lọc Prompt Injection",
                evidence: [{ segment_id: "seg-42", speaker_name: "Host Speaker", start_ms: 1764500095000 }],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/post-meeting-draft/")) return new Response("{}", { status: 404 });
      if (url.includes("/voice-drafts")) return new Response(JSON.stringify({ drafts: [] }), { status: 200 });
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 0, facts: [] }), { status: 200 });
      }
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("/state")) return new Response(JSON.stringify({ configured: false, enabled: false, items: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const meetingWithOverlap: MeetingMock = {
      ...SAMPLE_MEETING,
      action_items: [
        {
          text: "Cập nhật bộ lọc Prompt Injection",
          owner: "Minh",
          due: "Thứ Sáu",
          start_ms: 1764500095000,
          segment_id: "seg-42",
        },
      ],
    };

    render(
      <MeetingDetailView
        meetingId="69"
        meetings={[meetingWithOverlap]}
        listLoaded
        wsConnected
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const actionsSection = await screen.findByRole("region", { name: "Action items" });
    await waitFor(() => {
      expect(actionsSection.textContent).toContain("@Minh");
      expect(actionsSection.textContent).toContain("Thứ Sáu");
    });
    // Single deduplicated row (enriched with explicit recap owner + due), showing "Jump" instead of misleading "00:00".
    expect(within(actionsSection).getAllByText("Cập nhật bộ lọc Prompt Injection")).toHaveLength(1);
    const jumpBtn = within(actionsSection).getByRole("button", { name: /Jump to action item at transcript/i });
    expect(jumpBtn.textContent?.trim()).toBe("Jump");
  });

  it("renders inline summary citation timestamps and Open Questions section (open first, with answered subline & jump)", async () => {
    const { parseMeetingQuestions, parseMeetingSummaryClaims } = await import("../../surfaces/liveMeetings");
    expect(parseMeetingSummaryClaims([
      { title: "Hạ tầng", text: "Chốt dùng AWS S3 cho staging.", start_ms: 95_000, segment_id: "seg-42" },
      { text: "   " },
    ])).toEqual([
      { title: "Hạ tầng", text: "Chốt dùng AWS S3 cho staging.", start_ms: 95_000, segment_id: "seg-42" },
    ]);
    expect(parseMeetingQuestions([
      { text: "Dùng vùng AWS nào?", status: "answered", answer_summary: "Chốt us-east-1.", start_ms: 5_000, segment_id: "seg-1" },
      { text: "Ai duyệt ngân sách quý tới?", status: "open", start_ms: 95_000, segment_id: "seg-42" },
    ])).toEqual([
      { text: "Dùng vùng AWS nào?", status: "answered", answer_summary: "Chốt us-east-1.", start_ms: 5_000, segment_id: "seg-1" },
      { text: "Ai duyệt ngân sách quý tới?", status: "open", start_ms: 95_000, segment_id: "seg-42" },
    ]);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/transcripts/by-id/69/memory") return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/api/post-meeting-draft/")) return new Response("{}", { status: 404 });
      if (url.includes("/voice-drafts")) return new Response(JSON.stringify({ drafts: [] }), { status: 200 });
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 2, facts: [] }), { status: 200 });
      }
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("/state")) return new Response(JSON.stringify({ configured: false, enabled: false, items: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const meetingWithSummaryAndQuestions: MeetingMock = {
      ...SAMPLE_MEETING,
      summary: "- **Hạ tầng:** Chốt dùng AWS S3 cho staging.\n- **Ghi chú tự sửa:** Nội dung người dùng tự thêm.",
      summary_claims: [
        { title: "Hạ tầng", text: "Chốt dùng AWS S3 cho staging.", start_ms: 95_000, segment_id: "seg-42" },
      ],
      questions: [
        { text: "Dùng vùng AWS nào?", status: "answered", answer_summary: "Chốt us-east-1.", start_ms: 5_000, segment_id: "seg-1" },
        { text: "Ai duyệt ngân sách quý tới?", status: "open", start_ms: 95_000, segment_id: "seg-42" },
      ],
    };

    render(
      <MeetingDetailView
        meetingId="69"
        meetings={[meetingWithSummaryAndQuestions]}
        listLoaded
        wsConnected
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const summarySection = await screen.findByRole("region", { name: "AI Executive Summary" });
    // Matched AI claim gets clickable citation chip [01:35]; unmatched user-edited bullet gets no stale chip.
    const citeButtons = within(summarySection).getAllByRole("button", { name: /Jump to source at/i });
    expect(citeButtons).toHaveLength(1);
    expect(citeButtons[0].textContent?.trim()).toBe("01:35");

    const questionsSection = await screen.findByRole("region", { name: "Open questions" });
    expect(questionsSection.textContent).toContain("1 open");
    expect(questionsSection.textContent).toContain("Chốt us-east-1.");
    // Open question must appear BEFORE answered question.
    const qText = questionsSection.textContent ?? "";
    expect(qText.indexOf("Ai duyệt ngân sách quý tới?")).toBeLessThan(qText.indexOf("Dùng vùng AWS nào?"));

    fireEvent.click(citeButtons[0]);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: /Transcript/i }).getAttribute("aria-selected")).toBe("true");
    });
  });

  it("matches summary citations for >400-char claims via 180-char prefix and handles inline bold markdown", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/transcripts/by-id/69/memory") return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/api/post-meeting-draft/")) return new Response("{}", { status: 404 });
      if (url.includes("/voice-drafts")) return new Response(JSON.stringify({ drafts: [] }), { status: 200 });
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 2, facts: [] }), { status: 200 });
      }
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("/state")) return new Response(JSON.stringify({ configured: false, enabled: false, items: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const longClaim =
      "Nhóm thống nhất chuyển toàn bộ bản ghi staging sang AWS S3 để giảm chi phí vận hành và tăng tốc độ tìm kiếm ngữ nghĩa trên nhiều cuộc họp liên tiếp " +
      "cùng với kế hoạch rà soát lại hạn mức bộ nhớ và thời gian lưu trữ dài hạn cho toàn bộ workspace trước đợt phát hành quý sau với đầy đủ kiểm thử hồi quy tự động và cảnh báo quá tải.";
    const boldLeadingClaim = "**AWS S3** được chọn thay cho ổ đĩa cục bộ cho toàn bộ môi trường staging.";

    const meetingWithLongClaims: MeetingMock = {
      ...SAMPLE_MEETING,
      summary: `- **Lưu trữ:** ${longClaim}\n- ${boldLeadingClaim}`,
      summary_claims: [
        { title: "Lưu trữ", text: longClaim.slice(0, 180), start_ms: 95_000, segment_id: "seg-42" },
        { text: boldLeadingClaim, start_ms: 5_000, segment_id: "seg-1" },
      ],
    };

    render(
      <MeetingDetailView
        meetingId="69"
        meetings={[meetingWithLongClaims]}
        listLoaded
        wsConnected
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const summarySection = await screen.findByRole("region", { name: "AI Executive Summary" });
    const citeButtons = within(summarySection).getAllByRole("button", { name: /Jump to source at/i });
    expect(citeButtons.map((b) => b.textContent?.trim())).toEqual(["01:35", "00:05"]);
  });

  it("transitions cleanly from resolving (empty list) to resolved meeting without violating React hook order", async () => {
    const liveMod = await import("../../surfaces/liveMeetings");
    vi.mocked(liveMod.fetchMeetingById).mockImplementationOnce(() => new Promise(() => undefined));

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/transcripts/by-id/69/memory") return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/api/post-meeting-draft/")) return new Response("{}", { status: 404 });
      if (url.includes("/voice-drafts")) return new Response(JSON.stringify({ drafts: [] }), { status: 200 });
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 2, facts: [] }), { status: 200 });
      }
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("/state")) return new Response(JSON.stringify({ configured: false, enabled: false, items: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const { rerender } = render(
      <MeetingDetailView
        meetingId="69"
        meetings={[]}
        listLoaded={false}
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );
    expect(screen.getByRole("status").textContent).toContain("Loading meeting");

    rerender(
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
    expect(await screen.findByRole("heading", { name: /Sprint 14 Review/i })).toBeTruthy();
  });

  it("preserves loaded durable transcript when a subsequent refresh fails and requires confirmation before deleting a meeting", async () => {
    const liveMod = await import("../../surfaces/liveMeetings");
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/transcripts/by-id/69/memory") return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/api/post-meeting-draft/")) return new Response("{}", { status: 404 });
      if (url.includes("/voice-drafts")) return new Response(JSON.stringify({ drafts: [] }), { status: 200 });
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 2, facts: [] }), { status: 200 });
      }
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("/state")) return new Response(JSON.stringify({ configured: false, enabled: false, items: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const durableBefore = vi.mocked(liveMod.fetchDurableTranscript).mock.calls.length;
    vi.mocked(liveMod.fetchDurableTranscript)
      .mockResolvedValueOnce({
        lines: [{ id: "seg-keep", t: "00:05", speaker: "Linh", text: "Keep this confirmed line intact.", tsMs: 5000, completed: true }],
        notes: [],
        recordings: [],
      })
      .mockRejectedValueOnce(new Error("Temporary 503"));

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

    fireEvent.click(screen.getByRole("tab", { name: /Transcript/i }));
    expect(await screen.findByText("Keep this confirmed line intact.")).toBeTruthy();

    // Trigger a failing refresh via tina:transcript-corrected; existing transcript must survive.
    window.dispatchEvent(new CustomEvent("tina:transcript-corrected", { detail: { meetingId: "69" } }));
    await waitFor(() => expect(vi.mocked(liveMod.fetchDurableTranscript)).toHaveBeenCalledTimes(durableBefore + 2));
    expect(screen.getByText("Keep this confirmed line intact.")).toBeTruthy();

    // Cancelling delete confirmation must NOT send DELETE /api/meetings/69.
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    try {
      fireEvent.click(screen.getByRole("button", { name: "Meeting options" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Delete meeting/i }));
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalledWith(
        "/api/meetings/69",
        expect.objectContaining({ method: "DELETE" }),
      );
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it("P1 #8: reads canonical resolvedId prefs when opened by native_id and omits removed bookmark/reviewed toggles", async () => {
    window.localStorage.setItem(
      "tina.web.meetingPrefs.69",
      JSON.stringify({
        localTasks: [{ id: "local-1", text: "Verify resolvedId prefs task", done: false, assignee: "JKY" }],
        doneIds: [],
      }),
    );
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/api/workspace/meeting-knowledge/69")) {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 0, facts: [] }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const meetingWithNative: MeetingMock = {
      ...SAMPLE_MEETING,
      native_id: "abc-defg-hij",
    };

    render(
      <MeetingDetailView
        meetingId="abc-defg-hij"
        meetings={[meetingWithNative]}
        listLoaded
        wsConnected
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText("Verify resolvedId prefs task")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /Remove bookmark|Bookmark meeting/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Mark meeting reviewed|Mark meeting not reviewed/i })).toBeNull();
  });
});
