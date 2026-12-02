/** Integration & unit tests for Mức B:
 *  - Integrated Ask Tina source-cited Wiki Q&A (`Trích nguồn` toggle, `/cite`, `@Meeting` up to 4,
 *    linked-doc filtering, citation audio dialog, Save-to-Wiki, `?answer=` deep link, no header toggle)
 *  - Left-column native review cards (`MeetingVoiceDraftsCard` & `MeetingFactReviewsCard`). */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within, act } from "@testing-library/react";
import { compileSlashPrompt, filterSlashCommands } from "../lucian/LucianSlashPicker";
import type { MeetingMock } from "../../surfaces/meetingModel";

const mockStreamChatTurn = vi.fn();
const mockListWorkspaceTree = vi.fn();
const mockOpenEntity = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: (...args: unknown[]) => mockListWorkspaceTree(...args),
  saveWorkspaceDocument: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  sessionHistory: vi.fn().mockResolvedValue({ turns: [] }),
}));

vi.mock("../../ui-kit/docLinks", () => ({
  invalidateDocLinkCaches: vi.fn(),
  useOpenEntity: () => mockOpenEntity,
}));

import { MeetingSidePanel } from "../MeetingSidePanel";
import { MeetingFactReviewsCard, MeetingVoiceDraftsCard } from "../MeetingReviewCards";

function makeMeeting(id: string, title: string): MeetingMock {
  return {
    id,
    native_id: `native-${id}`,
    title,
    title_custom: title,
    when: "Today · 10:00",
    status: "past",
    live_status: "completed",
    platform: "Google Meet",
    participants: [{ name: "Linh", role: "PM", initials: "LN" }],
    attendees: [],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
  };
}

const SAMPLE_MEETINGS: MeetingMock[] = [
  makeMeeting("69", "Sprint 14 Review"),
  makeMeeting("70", "Backend Architecture"),
  makeMeeting("71", "Q4 Budget Sync"),
  makeMeeting("72", "Mobile Design Sync"),
  makeMeeting("73", "Security Audit"),
  makeMeeting("74", "Infra Planning"),
];

const ANSWER_HEX = "b".repeat(32);

function sampleAnswer(overrides: Record<string, unknown> = {}) {
  return {
    id: ANSWER_HEX,
    question: "Ai phụ trách deploy staging?",
    claims: [
      {
        text: "Linh phụ trách deploy staging trước thứ 6.",
        source_ids: ["src-1", "src-2"],
      },
    ],
    sources: [
      {
        id: "src-1",
        kind: "transcript",
        quote: "Linh sẽ lo deploy bản staging trước thứ 6 tuần này.",
        meeting_id: 69,
        segment_id: "seg-42",
        revision: 2,
        speaker_name: "Linh",
        start_ms: 95_000,
        audio_available: true,
      },
      {
        id: "src-2",
        kind: "document",
        quote: "Release owner: Linh",
        path: "wiki/release-plan.md",
      },
    ],
    stale: false,
    saved_path: null,
    coverage: { selected: 2, available: 5, bounded: true },
    ...overrides,
  };
}

describe("Integrated Ask Tina cited Q&A and left-column review cards", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    mockStreamChatTurn.mockReset();
    mockListWorkspaceTree.mockReset().mockResolvedValue(["notes/unlinked.md", "wiki/release-plan.md"]);
    mockOpenEntity.mockReset();
    window.history.replaceState({}, "", "/meetings/69");
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    window.history.replaceState({}, "", "/");
  });

  it("exposes /cite only for meeting-scoped composers and compiles bare vs prompted /cite", () => {
    expect(filterSlashCommands("cite").some((c) => c.id === "cite")).toBe(false);
    expect(filterSlashCommands("cite", ["recap", "cite"]).map((c) => c.id)).toEqual(["cite"]);
    expect(compileSlashPrompt("/cite", { tz: "Asia/Ho_Chi_Minh" })).toEqual({
      kind: "instant",
      commandId: "cite",
    });
    expect(compileSlashPrompt("/cite Ai chốt deadline?", { tz: "Asia/Ho_Chi_Minh" })).toEqual({
      kind: "prompt",
      wirePrompt: "Ai chốt deadline?",
      displayPrompt: "/cite Ai chốt deadline?",
      research: false,
      cite: true,
    });
  });

  it("removes Wiki citations header button, runs /cite with @Meeting + linked-doc filtering, opens audio dialog, jumps to transcript, and saves to Wiki", async () => {
    let savedAnswer = sampleAnswer();
    const askBodies: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/workspace/meeting-knowledge/69") {
        return new Response(
          JSON.stringify({
            documents: [{ path: "wiki/release-plan.md", title: "Release Plan" }],
            answers: [],
            segment_count: 10,
            facts: [],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/workspace/meeting-knowledge/69/ask" && init?.method === "POST") {
        askBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(savedAnswer), { status: 200 });
      }
      if (url === `/api/workspace/meeting-knowledge/69/answers/${ANSWER_HEX}`) {
        return new Response(JSON.stringify(savedAnswer), { status: 200 });
      }
      if (url === `/api/workspace/meeting-knowledge/69/answers/${ANSWER_HEX}/apply` && init?.method === "POST") {
        savedAnswer = sampleAnswer({ saved_path: `wiki/meetings/69/${ANSWER_HEX}.md` });
        return new Response(JSON.stringify({ path: savedAnswer.saved_path }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    });
    globalThis.fetch = fetchMock as typeof fetch;

    const onSideTabChange = vi.fn();
    const onSegmentClick = vi.fn();

    render(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETINGS[0]}
        meetings={SAMPLE_MEETINGS}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={onSideTabChange}
        lines={[{ id: "seg-42", t: "01:35", speaker: "Linh", text: "Linh sẽ lo deploy bản staging." }]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        questionsOnly={false}
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearQuestions={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set(["seg-42"])}
        activeSegmentId={null}
        onSegmentClick={onSegmentClick}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    // Header must NOT contain the old redundant "Wiki citations" button
    expect(screen.queryByRole("button", { name: "Wiki citations" })).toBeNull();

    // Toggle Trích nguồn pill inside composer toolbar
    const citeBtn = screen.getByRole("button", { name: /Trích nguồn/i });
    fireEvent.click(citeBtn);
    expect(citeBtn.getAttribute("aria-pressed")).toBe("true");

    // Linked doc quick-toggle chip appears in the scope bar
    const linkedChip = await screen.findByRole("button", { name: /Release Plan/i });
    fireEvent.click(linkedChip);
    expect(linkedChip.getAttribute("aria-pressed")).toBe("true");

    // Mention another meeting (`@Backend Architecture`) and an unlinked doc (`@Unlinked`)
    const textarea = screen.getByRole("combobox", { name: /Ask Tina about this meeting/i }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@Back", selectionStart: 5 } });
    await screen.findByTestId("lucian-mention-popover");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(textarea.value).toContain("@Backend Architecture");

    const nextDraft = `${textarea.value}@unlinked`;
    fireEvent.change(textarea, { target: { value: nextDraft, selectionStart: nextDraft.length } });
    await screen.findByTestId("lucian-mention-popover");
    fireEvent.keyDown(textarea, { key: "Enter" });

    const finalPrompt = `${textarea.value}Ai phụ trách deploy staging?`;
    fireEvent.change(textarea, { target: { value: finalPrompt, selectionStart: finalPrompt.length } });
    fireEvent.submit(textarea.closest("form")!);

    // Must call `/ask` with numeric extra meeting_ids and ONLY linked documents (unlinked doc filtered out!)
    await waitFor(() => expect(askBodies).toHaveLength(1));
    expect(askBodies[0]).toEqual({
      question: expect.stringContaining("Ai phụ trách deploy staging?"),
      documents: ["wiki/release-plan.md"],
      meeting_ids: [70],
    });
    expect(mockStreamChatTurn).not.toHaveBeenCalled();

    // Cited answer renders natively as a Tina chat bubble with clickable citation chips
    const card = await screen.findByTestId("cited-answer-card");
    expect(card.textContent).toContain("Linh phụ trách deploy staging trước thứ 6.");
    expect(card.textContent).toContain("Đã đối chiếu 2/5 đoạn phù hợp");

    // Clicking transcript citation chip re-verifies freshness and opens source dialog with audio & transcript jump
    fireEvent.click(within(card).getByRole("button", { name: /Linh · 1:35/ }));
    const dialog = await screen.findByRole("dialog", { name: "Nguồn trích dẫn" });
    expect(dialog.textContent).toContain("Linh sẽ lo deploy bản staging trước thứ 6 tuần này.");
    const audio = dialog.querySelector("audio");
    expect(audio?.getAttribute("src")).toBe("/api/transcripts/by-id/69/segments/seg-42/audio");

    fireEvent.click(within(dialog).getByRole("button", { name: /Nhảy tới transcript/i }));
    expect(onSideTabChange).toHaveBeenCalledWith("transcript");
    expect(onSegmentClick).toHaveBeenCalledWith("seg-42");

    // Save to Wiki flow with explicit confirmation -> transitions to "Mở trang Wiki"
    fireEvent.click(within(card).getByRole("button", { name: /Lưu vào Wiki/i }));
    const confirmRegion = await screen.findByRole("region", { name: "Duyệt bản nháp Wiki" });
    fireEvent.click(within(confirmRegion).getByRole("button", { name: "Xác nhận lưu vào Wiki" }));

    const openWikiBtn = await within(card).findByRole("button", { name: /Mở trang Wiki/i });
    fireEvent.click(openWikiBtn);
    expect(mockOpenEntity).toHaveBeenCalledWith({ path: `wiki/meetings/69/${ANSWER_HEX}.md` });
  });

  it("caps cross-meeting @Meeting mentions to 4 in Cite mode", async () => {
    const askBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/workspace/meeting-knowledge/69") {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 5, facts: [] }), { status: 200 });
      }
      if (url === "/api/workspace/meeting-knowledge/69/ask" && init?.method === "POST") {
        askBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(sampleAnswer()), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    render(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETINGS[0]}
        meetings={SAMPLE_MEETINGS}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={() => undefined}
        lines={[]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        questionsOnly={false}
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearQuestions={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    const textarea = screen.getByRole("combobox", { name: /Ask Tina about this meeting/i }) as HTMLTextAreaElement;
    // Pick 5 different other meetings via `@`
    for (const query of ["@Back", "@Q4", "@Mobile", "@Secur", "@Infra"]) {
      const prefix = textarea.value ? `${textarea.value} ` : "/cite ";
      const next = `${prefix}${query}`;
      fireEvent.change(textarea, { target: { value: next, selectionStart: next.length } });
      await screen.findByTestId("lucian-mention-popover");
      fireEvent.keyDown(textarea, { key: "Enter" });
    }
    fireEvent.submit(textarea.closest("form")!);

    await waitFor(() => expect(askBodies).toHaveLength(1));
    expect((askBodies[0].meeting_ids as number[])).toEqual([70, 71, 72, 73]);
  });

  it("loads ?answer= deep link directly inside Ask Tina and marks stale on tina:transcript-corrected", async () => {
    let staleFlag = false;
    window.history.replaceState({}, "", `/meetings/69?answer=${ANSWER_HEX}`);
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/workspace/meeting-knowledge/69") {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 5, facts: [] }), { status: 200 });
      }
      if (url === `/api/workspace/meeting-knowledge/69/answers/${ANSWER_HEX}`) {
        return new Response(JSON.stringify(sampleAnswer({ stale: staleFlag })), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    render(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETINGS[0]}
        meetings={SAMPLE_MEETINGS}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={() => undefined}
        lines={[]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        questionsOnly={false}
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearQuestions={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    const card = await screen.findByTestId("cited-answer-card");
    expect(card.textContent).toContain("Nguồn đã xác thực");

    staleFlag = true;
    window.dispatchEvent(new CustomEvent("tina:transcript-corrected", { detail: { meetingId: 69 } }));
    await waitFor(() => {
      expect(card.textContent).toContain("Nguồn đã thay đổi");
    });
  });

  it("MeetingVoiceDraftsCard auto-hides when empty and approves pending voice tasks with tina:tasks-changed", async () => {
    let drafts = [
      {
        id: "vd-1",
        kind: "task" as const,
        title: "Chốt báo giá AWS",
        details: "Linh gửi bảng so sánh trước 5h chiều",
        status: "pending" as "pending" | "approved" | "discarded",
        revision: 1,
        path: null as string | null,
      },
    ];
    const tasksChanged = vi.fn();
    window.addEventListener("tina:tasks-changed", tasksChanged);

    // First verify auto-hide on empty drafts
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ drafts: [] }), { status: 200 })) as typeof fetch;
    const emptyRender = render(<MeetingVoiceDraftsCard meetingId="69" />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(emptyRender.container.innerHTML).toBe("");
    emptyRender.unmount();

    // Now render with 1 pending draft and approve it
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/voice-drafts") && !init?.method) {
        return new Response(JSON.stringify({ drafts }), { status: 200 });
      }
      if (url.endsWith("/voice-drafts/vd-1/review") && init?.method === "POST") {
        drafts = [{ ...drafts[0], status: "approved", revision: 2, path: "kg/entities/task/aws.md" }];
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    render(<MeetingVoiceDraftsCard meetingId="69" />);
    expect(await screen.findByText("Voice assistant drafts")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(tasksChanged).toHaveBeenCalledTimes(1));

    const openBtn = await screen.findByRole("button", { name: /Open note/i });
    fireEvent.click(openBtn);
    expect(mockOpenEntity).toHaveBeenCalledWith({ path: "kg/entities/task/aws.md" });

    window.removeEventListener("tina:tasks-changed", tasksChanged);
  });

  it("MeetingFactReviewsCard auto-hides when empty, supports inline edit + evidence seek + 1-click approve, and refreshes memoryFacts", async () => {
    let facts = [
      {
        fact: {
          id: "f-1",
          type: "action_item",
          text: "Gửi tài liệu kiến trúc cho team",
          evidence: [
            {
              segment_id: "seg-9",
              quote: "Nhớ gửi tài liệu kiến trúc chiều nay nhé.",
              speaker_name: "Minh",
              start_ms: 45_000,
            },
          ],
        },
        fingerprint: "fp-1",
        stale: false,
        review: null as { revision: number; status: string; text: string } | null,
      },
    ];

    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ documents: [], answers: [], segment_count: 1, facts: [] }), { status: 200 }),
    ) as typeof fetch;
    const empty = render(<MeetingFactReviewsCard meetingId="69" defaultExpanded />);
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(empty.container.innerHTML).toBe("");
    empty.unmount();

    const reviewBodies: Array<Record<string, unknown>> = [];
    const requestedUrls: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/workspace/meeting-knowledge/69?facts_only=true") {
        return new Response(JSON.stringify({ facts }), { status: 200 });
      }
      if (url === "/api/workspace/meeting-knowledge/69/facts/review" && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        reviewBodies.push(body);
        facts = [
          {
            ...facts[0],
            review: { revision: 1, status: body.status, text: body.text },
          },
        ];
        return new Response(JSON.stringify({ revision: 1, text: body.text, status: body.status }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const onSeekSegment = vi.fn();
    const onFactReviewed = vi.fn();
    render(
      <MeetingFactReviewsCard
        meetingId="69"
        defaultExpanded
        onSeekSegment={onSeekSegment}
        onFactReviewed={onFactReviewed}
      />,
    );

    expect(await screen.findByText("Gửi tài liệu kiến trúc cho team")).toBeTruthy();
    expect(screen.getByText("1 pending")).toBeTruthy();
    expect(screen.queryByText(/·/)).toBeNull();
    expect(requestedUrls).toContain("/api/workspace/meeting-knowledge/69?facts_only=true");
    expect(requestedUrls).not.toContain("/api/workspace/meeting-knowledge/69");
    fireEvent.click(screen.getByRole("button", { name: /Edit & source/i }));
    expect(screen.getByText("Nhớ gửi tài liệu kiến trúc chiều nay nhé.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Jump to transcript" }));
    expect(onSeekSegment).toHaveBeenCalledWith("seg-9");

    const editor = screen.getByLabelText("Edit extracted item") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "Gửi bản thiết kế kiến trúc v2 cho team" } });
    fireEvent.click(screen.getByRole("button", { name: /Save & approve/i }));

    await waitFor(() => expect(reviewBodies).toHaveLength(1));
    expect(reviewBodies[0]).toEqual({
      fact_id: "f-1",
      expected_fingerprint: "fp-1",
      expected_revision: 0,
      text: "Gửi bản thiết kế kiến trúc v2 cho team",
      status: "approved",
    });
    expect(onFactReviewed).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("Approved")).toBeTruthy();
  });

  it("allows inspecting stale fact evidence without enabling edits", async () => {
    const staleFacts = [
      {
        fact: {
          id: "f-stale",
          type: "decision",
          text: "Chốt lịch release thứ 6",
          evidence: [
            {
              segment_id: "seg-11",
              quote: "Thứ 6 sẽ phát hành bản chính thức.",
              speaker_name: "Linh",
              start_ms: 60_000,
            },
          ],
        },
        fingerprint: "fp-stale",
        stale: true,
        review: null,
      },
    ];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith("?facts_only=true")) {
        return new Response(JSON.stringify({ facts: staleFacts }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const onSeekSegment = vi.fn();
    render(<MeetingFactReviewsCard meetingId="69" defaultExpanded onSeekSegment={onSeekSegment} />);
    expect(await screen.findByText("Chốt lịch release thứ 6")).toBeTruthy();

    const viewSourceBtn = screen.getByRole("button", { name: /View source/i }) as HTMLButtonElement;
    expect(viewSourceBtn.disabled).toBe(false);
    fireEvent.click(viewSourceBtn);

    expect(screen.getByText("Thứ 6 sẽ phát hành bản chính thức.")).toBeTruthy();
    expect((screen.getByLabelText("Edit extracted item") as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /Save & approve/i }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Jump to transcript" }));
    expect(onSeekSegment).toHaveBeenCalledWith("seg-11");
  });

  it("polls post-phase pending Voice Drafts and auto-syncs untouched revisions without false conflict", async () => {
    vi.useFakeTimers();
    try {
      let callCount = 0;
      globalThis.fetch = vi.fn(async () => {
        callCount += 1;
        const draft =
          callCount === 1
            ? {
                id: "vd-poll",
                kind: "task",
                title: "Bản đầu tiên",
                details: "Chi tiết v1",
                status: "pending",
                revision: 1,
                path: null,
              }
            : {
                id: "vd-poll",
                kind: "task",
                title: "Bản cập nhật từ server",
                details: "Chi tiết v2",
                status: "pending",
                revision: 2,
                path: null,
              };
        return new Response(JSON.stringify({ drafts: [draft] }), { status: 200 });
      }) as typeof fetch;

      render(<MeetingVoiceDraftsCard meetingId="69" isLive={false} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(50);
      });
      expect(callCount).toBe(1);
      expect((screen.getByLabelText("Voice draft title") as HTMLInputElement).value).toBe("Bản đầu tiên");

      // Advance 5s: post-phase polling MUST fire because initial load had a pending draft
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5100);
      });
      expect(callCount).toBeGreaterThanOrEqual(2);
      // Untouched form auto-syncs cleanly without showing a false conflict banner
      expect((screen.getByLabelText("Voice draft title") as HTMLInputElement).value).toBe(
        "Bản cập nhật từ server",
      );
      expect(screen.queryByText(/This draft changed elsewhere/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears ?answer= on dismiss, preserves cited docs on Retry, keeps Coach Me / /draft on chat, orders @ by mode, and guards >2000-char cited prompts", async () => {
    window.history.replaceState({}, "", `/meetings/69?answer=${ANSWER_HEX}`);
    const askBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/workspace/meeting-knowledge/69") {
        return new Response(
          JSON.stringify({
            documents: [{ path: "wiki/release-plan.md", title: "Release Plan" }],
            answers: [sampleAnswer()],
            segment_count: 5,
            facts: [],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/workspace/meeting-knowledge/69/ask" && init?.method === "POST") {
        askBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify(sampleAnswer()), { status: 200 });
      }
      if (url === `/api/workspace/meeting-knowledge/69/answers/${ANSWER_HEX}`) {
        return new Response(JSON.stringify(sampleAnswer()), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const { rerender } = render(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETINGS[0]}
        meetings={SAMPLE_MEETINGS}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={() => undefined}
        lines={[{ id: "seg-42", t: "01:35", speaker: "Linh", text: "Test line" }]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        questionsOnly={false}
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearQuestions={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    // 1. Pinned ?answer= card retries WITH original cited document path preserved
    const pinnedCard = await screen.findByTestId("cited-answer-card");
    fireEvent.click(within(pinnedCard).getByRole("button", { name: "Hỏi lại với trích dẫn" }));
    await waitFor(() => expect(askBodies).toHaveLength(1));
    expect(askBodies[0].documents).toEqual(["wiki/release-plan.md"]);

    // 2. Dismissing pinned ?answer= removes ?answer= from URL and stays dismissed across tab toggles
    fireEvent.click(within(pinnedCard).getByRole("button", { name: "Đóng thẻ trích dẫn" }));
    expect(window.location.search).toBe("");
    rerender(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETINGS[0]}
        meetings={SAMPLE_MEETINGS}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => undefined}
        lines={[{ id: "seg-42", t: "01:35", speaker: "Linh", text: "Test line" }]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        questionsOnly={false}
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearQuestions={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );
    rerender(
      <MeetingSidePanel
        meetingId="69"
        meeting={SAMPLE_MEETINGS[0]}
        meetings={SAMPLE_MEETINGS}
        firstName="Kỳ"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={() => undefined}
        lines={[{ id: "seg-42", t: "01:35", speaker: "Linh", text: "Test line" }]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => undefined}
        speakerFilter=""
        questionsOnly={false}
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearQuestions={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );
    expect(screen.queryByRole("button", { name: "Đóng thẻ trích dẫn" })).toBeNull();

    // 3. Normal chat `@` prioritizes Today / docs / speakers before older meetings; Cite mode prioritizes linked docs + meetings
    const textarea = screen.getByRole("combobox", { name: /Ask Tina about this meeting/i }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
    const normalOptions = within(await screen.findByTestId("lucian-mention-popover"))
      .getAllByRole("option")
      .map((el) => el.textContent || "");
    expect(normalOptions[0]).not.toContain("Backend Architecture");

    fireEvent.click(screen.getByRole("button", { name: /Trích nguồn/i }));
    fireEvent.change(textarea, { target: { value: "@", selectionStart: 1 } });
    const citedOptions = within(await screen.findByTestId("lucian-mention-popover"))
      .getAllByRole("option")
      .map((el) => el.textContent || "");
    expect(citedOptions[0]).toContain("Release Plan");
    expect(citedOptions[1]).toContain("Backend Architecture");

    // 4. `/draft` while Cite mode is ON still routes to Ask Tina streaming chat (NOT `/ask`!)
    fireEvent.change(textarea, { target: { value: "/draft email follow-up", selectionStart: 21 } });
    fireEvent.submit(textarea.closest("form")!);
    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
    expect(askBodies).toHaveLength(1);

    // 5. >2000-char cited prompt surfaces clean client-side limit error instead of raw 422
    const longPrompt = "a".repeat(2005);
    fireEvent.change(textarea, { target: { value: longPrompt, selectionStart: longPrompt.length } });
    fireEvent.submit(textarea.closest("form")!);
    expect(await screen.findByText(/vượt quá giới hạn 2000 ký tự/i)).toBeTruthy();
    expect(askBodies).toHaveLength(1);
  });
});
