/** Tests for Center Pane UX enhancements (Items 4, 5, 6):
 *  4. Action Items `@Assignee` & `Due date` on Add/Edit, Selection Tooltip `+ Action Item`, Open Questions `Ask Tina` & `→ Task`
 *  5. Active Chapter Sync with audio playback position + dedicated `MeetingPersonalNotes` (separate from AI Recap)
 *  6. Custom AI Skill card with quick preset chips reusing Option 2A fixed session + `/api/chat/reset` */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

const mockRefreshMeetings = vi.fn();
const mockReadAllLiveMeetingState = vi.fn();
const mockListWorkspaceTree = vi.fn();
const mockReadWorkspaceFile = vi.fn();
const mockReadWorkspaceDocument = vi.fn();
const mockSaveWorkspaceDocument = vi.fn();
const mockDeleteWorkspaceDocument = vi.fn();
const mockStreamChatTurn = vi.fn();
const mockPlayerOnPositionRef: {
  current?: (pos: { fragmentIndex: number; secondsInFragment: number; virtualTime: number }) => void;
} = {};

vi.mock("../../surfaces/liveMeetings", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetings")>("../../surfaces/liveMeetings");
  return {
    ...actual,
    refreshMeetings: () => mockRefreshMeetings(),
    fetchMeetingById: vi.fn(async () => null),
    fetchDurableTranscript: vi.fn(async () => ({ lines: [], notes: [] })),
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
  listWorkspaceTree: (...args: unknown[]) => mockListWorkspaceTree(...args),
  readWorkspaceFile: (...args: unknown[]) => mockReadWorkspaceFile(...args),
  readWorkspaceDocument: (...args: unknown[]) => mockReadWorkspaceDocument(...args),
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
  deleteWorkspaceDocument: (...args: unknown[]) => mockDeleteWorkspaceDocument(...args),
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

vi.mock("../MeetingBottomPlayer", async () => {
  const actual = await vi.importActual<typeof import("../MeetingBottomPlayer")>("../MeetingBottomPlayer");
  return {
    ...actual,
    MeetingBottomPlayer: (props: {
      onPositionChange?: (pos: { fragmentIndex: number; secondsInFragment: number; virtualTime: number }) => void;
    }) => {
      mockPlayerOnPositionRef.current = props.onPositionChange;
      return <div data-testid="mock-bottom-player" />;
    },
  };
});

import { MeetingDetailView } from "../MeetingDetailView";
import { LucianSelectionTooltip } from "../lucian/LucianSelectionTooltip";
import type { MeetingMock } from "../../surfaces/meetingModel";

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
    action_items: [],
    questions: [
      { text: "Need Light Mode QA?", status: "open" },
      { text: "Use Option 2A?", status: "answered", answer_summary: "Yes, fixed session with reset." },
    ],
    chapters: [
      { title: "Kickoff & Context", summary: "Opening context.", start_ms: 10000 },
      { title: "Rollout Strategy", summary: "Floci rollout checklist.", start_ms: 60000 },
    ],
    docs: [],
    participants: [
      { name: "Quang Thanh", role: "Host", initials: "QT" },
      { name: "Lan Nguyen", role: "Participant", initials: "LN" },
    ],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

function stubMeetingFetches(customHandler?: (url: string, init?: RequestInit) => Response | null) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const custom = customHandler?.(url, init);
    if (custom) return custom;
    if (url.includes("/recordings/")) return new Response(JSON.stringify({ recordings: [] }), { status: 200 });
    if (url.includes("/memory")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
    if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
    if (url.includes("/voice-drafts")) return new Response("{}", { status: 404 });
    if (url.includes("facts_only=true")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
    if (url.includes("/discussion-reviews/")) return new Response(JSON.stringify({ report: null }), { status: 200 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }) as typeof fetch;
}

describe("Center Pane UX Polish — Items 4, 5, 6", () => {
  const origFetch = globalThis.fetch;
  const origClipboard = navigator.clipboard;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockPlayerOnPositionRef.current = undefined;
    mockRefreshMeetings.mockReset();
    mockReadAllLiveMeetingState.mockReset().mockResolvedValue(null);
    mockListWorkspaceTree.mockReset().mockResolvedValue([]);
    mockReadWorkspaceFile.mockReset().mockResolvedValue("");
    mockReadWorkspaceDocument.mockReset().mockResolvedValue({
      content: "---\nid: task/meeting-60-demo\ntype: task\ntitle: Demo\nstatus: open\nstate: open\nmeeting_id: 60\n---\n",
      sha256: "a".repeat(64),
      writable: true,
    });
    mockSaveWorkspaceDocument.mockReset().mockResolvedValue({ sha256: "b".repeat(64), commit: null, commit_error: null });
    mockDeleteWorkspaceDocument.mockReset().mockResolvedValue(undefined);
    mockStreamChatTurn.mockReset().mockResolvedValue({ aborted: false, terminal: true, sawVisibleOutput: true });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
  });

  it("Item 4a: Action Items supports @Assignee & Due date on Add and Edit, and Open Questions exposes Ask Tina & -> Task", async () => {
    globalThis.fetch = stubMeetingFetches();
    const savedDocs = new Map<string, string>();
    mockSaveWorkspaceDocument.mockImplementation(async (args: { path: string; content: string }) => {
      savedDocs.set(args.path, args.content);
      return { sha256: "c".repeat(64), commit: null, commit_error: null };
    });
    mockReadWorkspaceDocument.mockImplementation(async (path: string) => ({
      content: savedDocs.get(path) ?? "",
      sha256: "c".repeat(64),
      writable: true,
    }));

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

    // Add task with explicit assignee & due date
    fireEvent.change(screen.getByLabelText("Add new action item"), { target: { value: "Verify Light Mode contrast" } });
    fireEvent.change(screen.getByLabelText("Action item assignee"), { target: { value: "@Lan Nguyen" } });
    fireEvent.change(screen.getByLabelText("Action item due date"), { target: { value: "Next Tuesday" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/i }));

    expect(await screen.findByText("Verify Light Mode contrast")).toBeTruthy();
    expect(screen.getByText("@Lan Nguyen")).toBeTruthy();
    expect(screen.getByText("Next Tuesday")).toBeTruthy();
    const firstSavedContent = Array.from(savedDocs.values())[0] ?? "";
    expect(firstSavedContent).toContain("assignee: Lan Nguyen");
    expect(firstSavedContent).toContain("due: Next Tuesday");

    // Inline Edit updates text, assignee, and clears due date via CAS patch
    fireEvent.click(screen.getByRole("button", { name: "Edit action item: Verify Light Mode contrast" }));
    fireEvent.change(screen.getByLabelText("Edit action item"), { target: { value: "Verify Light Mode & Safari contrast" } });
    fireEvent.change(screen.getByLabelText("Edit assignee"), { target: { value: "Quang Thanh" } });
    fireEvent.change(screen.getByLabelText("Edit due date"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));

    expect(await screen.findByText("Verify Light Mode & Safari contrast")).toBeTruthy();
    const actionItemsSection = screen.getByRole("region", { name: "Action items" });
    expect(within(actionItemsSection).getByText("@Quang Thanh")).toBeTruthy();
    expect(within(actionItemsSection).queryByText("Next Tuesday")).toBeNull();
    const updatedContent = Array.from(savedDocs.values())[0] ?? "";
    expect(updatedContent).toContain("assignee: Quang Thanh");
    expect(updatedContent).not.toContain("due: Next Tuesday");

    // Open Questions: open question has Ask Tina & -> Task; answered question does NOT
    const questionsSection = screen.getByRole("region", { name: "Open questions" });
    expect(within(questionsSection).getByRole("button", { name: "Ask Tina about question: Need Light Mode QA?" })).toBeTruthy();
    expect(within(questionsSection).queryByRole("button", { name: /Use Option 2A/i })).toBeNull();

    fireEvent.click(
      within(questionsSection).getByRole("button", { name: "Turn question into action item: Need Light Mode QA?" }),
    );
    expect(await screen.findByText("Follow up: Need Light Mode QA?")).toBeTruthy();
  });

  it("Item 4b: LucianSelectionTooltip exposes + Action Item button and invokes onCreateTask", () => {
    const onCreateTask = vi.fn();
    const container = document.createElement("div");
    const p = document.createElement("p");
    p.textContent = "Confirm Floci backup retention policy before Friday.";
    container.appendChild(p);
    document.body.appendChild(container);
    const ref = { current: container };

    const origGetSelection = window.getSelection;
    const fakeRect = { left: 100, right: 320, top: 200, bottom: 220, width: 220, height: 20 } as DOMRect;
    window.getSelection = () =>
      ({
        isCollapsed: false,
        rangeCount: 1,
        anchorNode: p.firstChild,
        focusNode: p.firstChild,
        toString: () => "Confirm Floci backup retention policy before Friday.",
        getRangeAt: () => ({
          getClientRects: () => [fakeRect],
          getBoundingClientRect: () => fakeRect,
        }),
        removeAllRanges: vi.fn(),
      }) as unknown as Selection;

    try {
      render(<LucianSelectionTooltip containerRef={ref} onAskQuote={() => undefined} onCreateTask={onCreateTask} />);
      fireEvent.mouseUp(document);
      const taskBtn = screen.getByRole("button", { name: "Add selection as action item" });
      fireEvent.click(taskBtn);
      expect(onCreateTask).toHaveBeenCalledWith("Confirm Floci backup retention policy before Friday.");
    } finally {
      window.getSelection = origGetSelection;
      container.remove();
    }
  });

  it("Item 5 & Item 6: Active Chapter Sync highlights playing chapter, Personal Notes persists to metadata & Markdown export, and Custom Skill uses Option 2A fixed session", async () => {
    const annotateBodies: Array<Record<string, unknown>> = [];
    const resetBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = stubMeetingFetches((url, init) => {
      if (url === "/api/meetings/60/annotate" && init?.method === "POST") {
        annotateBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "/api/chat/reset" && init?.method === "POST") {
        resetBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return null;
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

    mockStreamChatTurn.mockImplementationOnce(async (_req, cb: { onDelta: (t: string) => void; onReply: (t: string) => void }) => {
      cb.onDelta("**Slack Update:** Ready for Friday rollout.");
      cb.onReply("**Slack Update:** Ready for Friday rollout.");
      return { aborted: false, terminal: true, sawVisibleOutput: true };
    });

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

    // Item 5a: Active Chapter Sync reacts to audio position without forcing manual click
    const chaptersSection = screen.getByRole("region", { name: "Chapters and outline" });
    expect(within(chaptersSection).queryByText("Playing")).toBeNull();
    mockPlayerOnPositionRef.current?.({ fragmentIndex: 0, secondsInFragment: 75, virtualTime: 75 });
    await waitFor(() => expect(within(chaptersSection).getByText("Playing")).toBeTruthy());
    const activeChapter = chaptersSection.querySelector('[aria-current="true"]');
    expect(activeChapter?.textContent).toContain("Rollout Strategy");

    // Item 5b: Personal Notes saves to metadata.tina_personal_notes and flows into Export Markdown
    const personalSection = screen.getByRole("region", { name: "Personal notes" });
    fireEvent.click(within(personalSection).getByRole("button", { name: /Add notes/i }));
    fireEvent.change(screen.getByLabelText("Edit personal notes"), {
      target: { value: "Remember to double-check Nginx timeout before Friday." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save notes" }));
    await waitFor(() =>
      expect(annotateBodies).toContainEqual({
        metadata: { tina_personal_notes: "Remember to double-check Nginx timeout before Friday." },
      }),
    );
    expect(within(personalSection).getByText(/Remember to double-check Nginx timeout/i)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy full notes (Markdown)" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(String(writeText.mock.calls[0]?.[0] ?? "")).toContain(
      "## Personal Notes\n\nRemember to double-check Nginx timeout before Friday.",
    );

    // Item 6: Custom Skill preset chip populates prompt and runs with Option 2A fixed session `skill-60-custom-skill`
    fireEvent.click(screen.getByRole("tab", { name: /AI Skills/i }));
    const customCard = screen.getByRole("article", { name: "Custom AI skill" });
    fireEvent.click(within(customCard).getByRole("button", { name: "Slack Update" }));
    const promptArea = within(customCard).getByLabelText("Custom skill prompt") as HTMLTextAreaElement;
    expect(promptArea.value).toContain("Slack channel update");

    fireEvent.click(within(customCard).getByRole("button", { name: "Run custom skill" }));
    await waitFor(() => expect(resetBodies).toContainEqual({ session: "skill-60-custom-skill" }));
    expect(mockStreamChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        session: "skill-60-custom-skill",
        prompt: expect.stringContaining("Slack channel update"),
      }),
      expect.anything(),
      expect.anything(),
    );
    expect(await within(customCard).findByText(/Ready for Friday rollout/i)).toBeTruthy();
    expect(within(customCard).getByRole("button", { name: "Save to Wiki" })).toBeTruthy();
  });

  it("Item 5b: hides empty Personal Notes completely on shared/read-only meetings", () => {
    globalThis.fetch = stubMeetingFetches();
    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[makeMeeting({ shared: true, personal_notes: undefined })]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onBack={() => undefined}
      />,
    );
    expect(screen.queryByRole("region", { name: "Personal notes" })).toBeNull();
  });
});
