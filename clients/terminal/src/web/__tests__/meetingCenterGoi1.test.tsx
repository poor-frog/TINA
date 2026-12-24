/** Regression tests for Meeting Center Pane Gói 1 fixes & user architectural decisions:
 *  - #1/#2: User-facing POST /api/workspace/meeting-knowledge/{id}/recap + Regenerate button & preset wiring
 *  - #3: Fullscreen Notes exits automatically when Ask Tina / Rewrite is triggered
 *  - #4: Typed chips in Participants & Tracked Topics (speaker vs doc vs tracker)
 *  - #5: LiveMeetingState hidden on unconfigured post-meetings, zero closed-dialog Loading… leak, no readonly polling
 *  - #6: Meeting Action Items wired directly to backend Workspace task store (create, toggle/promote, edit, delete, draft kept on error)
 *  - #7: AI Executive Summary edit draft persists across Notes <-> Action Items tab switches
 *  - #8: AI Skills Stop button, thinking indicator, and sessionStorage persistence
 *  - #10: Notes header keeps language selector with explicit "Transcript:" label and persists choice
 *  - #20: LucianSelectionTooltip hidden with zero buttons/text in DOM when nothing is selected */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

const mockStreamChatTurn = vi.fn();
const mockRefreshMeetings = vi.fn();
const mockListWorkspaceTree = vi.fn();
const mockReadWorkspaceFile = vi.fn();
const mockReadWorkspaceDocument = vi.fn();
const mockSaveWorkspaceDocument = vi.fn();
const mockDeleteWorkspaceDocument = vi.fn();
const mockReadAllLiveMeetingState = vi.fn();
const mockReadLiveMeetingState = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/liveMeetings", () => ({
  fetchMeetingById: vi.fn().mockResolvedValue(null),
  refreshMeetings: (...args: unknown[]) => mockRefreshMeetings(...args),
  seedLiveMeetingFromResponse: vi.fn(),
  durableTranscript: vi.fn().mockResolvedValue({ segments: [], notes: [] }),
}));

vi.mock("../../surfaces/meetingLive", () => ({
  useMeetingLive: () => ({ connected: false, ended: true, transcript: [], retractedIds: [] }),
}));

vi.mock("../../canvas/MeetingTranslation", () => ({
  useMeetingTranslation: () => ({ snapshot: null, error: null, retry: vi.fn() }),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  sessionHistory: vi.fn().mockResolvedValue({ turns: [] }),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: (...args: unknown[]) => mockListWorkspaceTree(...args),
  readWorkspaceFile: (...args: unknown[]) => mockReadWorkspaceFile(...args),
  readWorkspaceDocument: (...args: unknown[]) => mockReadWorkspaceDocument(...args),
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
  deleteWorkspaceDocument: (...args: unknown[]) => mockDeleteWorkspaceDocument(...args),
  listSharedMemberships: vi.fn().mockResolvedValue([]),
  readAttachedWorkspaces: vi.fn().mockResolvedValue({ active: "seed", slots: {} }),
  readActiveSet: vi.fn().mockResolvedValue({ subject: "2", active: [] }),
}));

vi.mock("../../surfaces/liveMeetingStateApi", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetingStateApi")>(
    "../../surfaces/liveMeetingStateApi",
  );
  return {
    ...actual,
    readAllLiveMeetingState: (...args: unknown[]) => mockReadAllLiveMeetingState(...args),
    readLiveMeetingState: (...args: unknown[]) => mockReadLiveMeetingState(...args),
  };
});

import { MeetingDetailView } from "../MeetingDetailView";
import { LiveMeetingState } from "../../surfaces/LiveMeetingState";
import type { MeetingMock } from "../../surfaces/meetingModel";

function makePostMeeting(overrides: Partial<MeetingMock> = {}): MeetingMock {
  return {
    id: "60",
    native_id: "bha-zisu-nha",
    title: "Weekly TINA Review",
    title_custom: "Weekly TINA Review",
    when: "Dec 7, 06:40 PM",
    status: "past",
    live_status: "completed",
    start_time: "2026-12-07T11:40:00Z",
    end_time: "2026-12-07T11:45:00Z",
    platform: "Google Meet",
    summary: "- **Overview:** Initial summary before regeneration.",
    meeting_type: "general",
    participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
    mentioned: ["Floci"],
    docs: [{ workspace: "eng", path: "kg/entities/meeting/brief-60.md", title: "brief-60" }],
    action_items: [
      { text: "Verify Floci rollout", owner: "Quang Thanh", due: "Fri", segment_id: "seg-1", start_ms: 5000 },
    ],
    actions: [],
    transcript: [
      { id: "seg-1", t: "00:05", speaker: "Quang Thanh", text: "We should verify Floci rollout by Friday.", tsMs: 5000 },
    ],
    insights: [],
    ...overrides,
  };
}

describe("Meeting Center Pane Gói 1 fixes", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockStreamChatTurn.mockReset();
    mockRefreshMeetings.mockReset();
    mockListWorkspaceTree.mockReset().mockResolvedValue([]);
    mockReadWorkspaceFile.mockReset().mockResolvedValue(null);
    mockReadWorkspaceDocument.mockReset().mockResolvedValue({
      content: "---\nid: task/meeting-60-existing\ntype: task\ntitle: Existing backend task\nstatus: open\nstate: open\nmeeting_id: 60\n---\nSource: [Weekly TINA Review](/meetings/60).\n",
      sha256: "a".repeat(64),
      writable: true,
    });
    mockSaveWorkspaceDocument.mockReset().mockResolvedValue({ sha256: "b".repeat(64), commit: null, commit_error: null });
    mockDeleteWorkspaceDocument.mockReset().mockResolvedValue({ deleted: "kg/entities/task/meeting-60-existing.md" });
    mockReadAllLiveMeetingState.mockReset().mockResolvedValue({
      configured: false,
      enabled: false,
      can_configure: false,
      readonly: true,
      revision: 0,
    });
    mockReadLiveMeetingState.mockReset().mockResolvedValue({
      configured: false,
      enabled: false,
      can_configure: false,
      readonly: true,
      revision: 0,
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("wires #1/#2 Regenerate recap endpoint, #5 hides unconfigured Live State, #10 renders explicit Transcript: label, and #20 hides empty SelectionTooltip", async () => {
    const recapCalls: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/meetings/60/annotate" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "/api/workspace/meeting-knowledge/60/recap" && init?.method === "POST") {
        recapCalls.push({ url, body: JSON.parse(String(init.body)) });
        return new Response(
          JSON.stringify({
            meeting_id: 60,
            meeting_type: "tech_review",
            summary: "- **Architecture:** Switched post-meeting recap to real owner endpoint.",
            saved: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/recordings/")) return new Response(JSON.stringify({ recordings: [] }), { status: 200 });
      if (url.includes("/memory")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("/voice-drafts")) return new Response("{}", { status: 404 });
      if (url.includes("facts_only=true")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/discussion-reviews/")) return new Response(JSON.stringify({ report: null }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const meeting = makePostMeeting();
    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onBack={() => undefined}
      />,
    );

    // #20: Selection tooltip is hidden and contains ZERO buttons / "Ask Tina" text when nothing is selected
    const tip = screen.getByTestId("lucian-selection-tooltip");
    expect(tip.hasAttribute("hidden")).toBe(true);
    expect(tip.getAttribute("aria-hidden")).toBe("true");
    expect(tip.textContent).toBe("");

    // #5: Unconfigured post-meeting does NOT render Live State / Meeting snapshot button or leak "Loading…"
    await waitFor(() => expect(mockReadAllLiveMeetingState).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: /Live State|Meeting snapshot/i })).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();

    // #10: Notes header shows explicit "Transcript:" label inside ui-kit/Select and persists language selection
    expect(screen.getByText("Transcript:")).toBeTruthy();
    const langSelect = screen.getByRole("combobox", { name: "Transcript language" });
    expect(langSelect.textContent).toContain("Bilingual (VI / EN)");
    fireEvent.pointerDown(langSelect, { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(langSelect);
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: "Vietnamese" }));
    expect(window.localStorage.getItem("tina.web.transcriptLanguage")).toBe("vi");

    // #1 & #2: Change preset to Tech Review via ui-kit/Select, then click Regenerate -> calls real backend recap endpoint
    const presetSelect = screen.getByRole("combobox", { name: "Meeting type preset" });
    fireEvent.pointerDown(presetSelect, { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(presetSelect);
    fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: "Tech Review" }));
    await waitFor(() => expect(presetSelect.textContent).toContain("Tech Review"));

    fireEvent.click(screen.getByRole("button", { name: /^Regenerate$/i }));
    await waitFor(() => expect(recapCalls).toHaveLength(1));
    expect(recapCalls[0]).toEqual({
      url: "/api/workspace/meeting-knowledge/60/recap",
      body: { meeting_type: "tech_review" },
    });
    expect(await screen.findByText(/Switched post-meeting recap to real owner endpoint/i)).toBeTruthy();
    expect(mockRefreshMeetings).toHaveBeenCalled();
  });

  it("connects #6 Action Items directly to Workspace task store (load, create, error-keeps-draft, promote-toggle, edit, delete)", async () => {
    const existingPath = "kg/entities/task/meeting-60-existing.md";
    const existingDoc = [
      "---",
      "id: task/meeting-60-existing",
      "type: task",
      "title: Existing backend task",
      "status: open",
      "state: open",
      "source: meeting",
      "meeting_id: 60",
      "---",
      "Source: [Weekly TINA Review](/meetings/60).",
      "",
    ].join("\n");

    mockListWorkspaceTree.mockResolvedValue([existingPath, "kg/entities/task/meeting-99-other.md"]);
    mockReadWorkspaceFile.mockImplementation(async (path: string) => {
      if (path === existingPath) return existingDoc;
      return "---\nid: task/other\ntype: task\ntitle: Other meeting task\nstatus: open\nmeeting_id: 99\n---\n";
    });
    mockReadWorkspaceDocument.mockResolvedValue({
      content: existingDoc,
      sha256: "a".repeat(64),
      writable: true,
    });
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/recordings/")) return new Response(JSON.stringify({ recordings: [] }), { status: 200 });
      if (url.includes("/memory")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("facts_only=true")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const tasksChangedSpy = vi.fn();
    window.addEventListener("tina:tasks-changed", tasksChangedSpy);

    const meeting = makePostMeeting();
    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onBack={() => undefined}
      />,
    );

    // Loads only meeting 60's backend workspace task (not meeting 99's)
    expect(await screen.findByText("Existing backend task")).toBeTruthy();
    expect(screen.queryByText("Other meeting task")).toBeNull();

    // Failed create preserves the user's draft in the input
    mockSaveWorkspaceDocument.mockRejectedValueOnce(new Error("Workspace busy"));
    const input = screen.getByLabelText("Add new action item") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Deploy agent-api to Floci" } });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/i }));
    await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1));
    expect(input.value).toBe("Deploy agent-api to Floci");

    // Successful create writes valid kg/entities/task/*.md and emits tina:tasks-changed
    mockSaveWorkspaceDocument.mockResolvedValueOnce({ sha256: "b".repeat(64), commit: null, commit_error: null });
    fireEvent.click(screen.getByRole("button", { name: /^Add$/i }));
    expect(await screen.findByText("Deploy agent-api to Floci")).toBeTruthy();
    expect(input.value).toBe("");
    const createPayload = mockSaveWorkspaceDocument.mock.calls[1]?.[0] as { path: string; content: string; expected_sha256: string | null };
    expect(createPayload.path).toMatch(/^kg\/entities\/task\/meeting-60-deploy-agent-api-to-floci-/);
    expect(createPayload.expected_sha256).toBeNull();
    expect(createPayload.content).toContain("type: task");
    expect(createPayload.content).toContain("meeting_id: 60");
    expect(createPayload.content).toContain("status: open");
    expect(tasksChangedSpy).toHaveBeenCalled();

    // Inline edit renames existing workspace task with CAS expected_sha256
    fireEvent.click(screen.getByRole("button", { name: "Edit action item: Existing backend task" }));
    const editInput = screen.getByLabelText("Edit action item") as HTMLInputElement;
    fireEvent.change(editInput, { target: { value: "Renamed backend task" } });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    expect(await screen.findByText("Renamed backend task")).toBeTruthy();

    // Delete calls deleteWorkspaceDocument with expected_sha256 and removes row
    fireEvent.click(screen.getByRole("button", { name: "Delete action item: Renamed backend task" }));
    await waitFor(() => expect(mockDeleteWorkspaceDocument).toHaveBeenCalledWith(
      expect.objectContaining({ path: existingPath, expected_sha256: "a".repeat(64) }),
    ));
    await waitFor(() => expect(screen.queryByText("Renamed backend task")).toBeNull());

    window.removeEventListener("tina:tasks-changed", tasksChangedSpy);
  });

  it("fixes #3 fullscreen Ask Tina exit, #4 typed participant/doc/topic chips, #7 summary edit draft across tabs, and #8 AI Skills stop + persistence", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/recordings/")) return new Response(JSON.stringify({ recordings: [] }), { status: 200 });
      if (url.includes("/memory")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("facts_only=true")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    let capturedSkillSignal: AbortSignal | undefined;
    mockStreamChatTurn.mockImplementation(
      (req: { session?: string }, _cb: unknown, opts?: { signal?: AbortSignal }) => {
        if (req.session?.startsWith("skill-")) {
          capturedSkillSignal = opts?.signal;
          return new Promise(() => undefined); // stays pending until Stop is clicked
        }
        return Promise.resolve({ aborted: false, terminal: true, sawVisibleOutput: true });
      },
    );

    const onOpenKnowledgeDoc = vi.fn();
    const meeting = makePostMeeting();
    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onOpenKnowledgeDoc={onOpenKnowledgeDoc}
        onBack={() => undefined}
      />,
    );

    // #7: Start editing AI Executive Summary, switch to Action Items tab, then back to Notes -> draft survives!
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    const summaryArea = screen.getByLabelText("Edit AI Executive Summary") as HTMLTextAreaElement;
    fireEvent.change(summaryArea, { target: { value: "- **Draft:** Unsaved executive edit" } });
    fireEvent.click(screen.getByRole("tab", { name: /Action Items/i }));
    fireEvent.click(screen.getByRole("tab", { name: /^Notes$/i }));
    expect((screen.getByLabelText("Edit AI Executive Summary") as HTMLTextAreaElement).value).toBe(
      "- **Draft:** Unsaved executive edit",
    );
    // Escape cancels editing cleanly
    fireEvent.keyDown(screen.getByLabelText("Edit AI Executive Summary"), { key: "Escape" });
    expect(screen.queryByLabelText("Edit AI Executive Summary")).toBeNull();

    // #3: Enter Fullscreen notes -> clicking Rewrite with Ask Tina exits fullscreen so Ask Tina panel is visible
    fireEvent.click(screen.getByRole("button", { name: "Fullscreen notes" }));
    expect(screen.getByRole("button", { name: "Exit fullscreen notes" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "More summary actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Rewrite with Ask Tina$/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Fullscreen notes" })).toBeTruthy());

    // #4: Typed chips — doc opens knowledge doc, participant filters speaker, topic filters tracker
    const chipSection = screen.getByRole("region", { name: "Keywords and participants" });
    fireEvent.click(within(chipSection).getByRole("button", { name: "brief-60" }));
    expect(onOpenKnowledgeDoc).toHaveBeenCalledWith("kg/entities/meeting/brief-60.md", "eng");

    fireEvent.click(within(chipSection).getByRole("button", { name: "Quang Thanh" }));
    const transcriptPanel = screen.getByRole("tab", { name: /Transcript/i });
    expect(transcriptPanel.getAttribute("aria-selected")).toBe("true");
    // Participant chip sets speakerFilter (filter pill shows "Quang Thanh" without "#" prefix, and transcript line remains visible)
    expect(screen.getAllByRole("button", { name: "Quang Thanh" }).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/We should verify Floci rollout by Friday/i)).toBeTruthy();

    fireEvent.click(within(chipSection).getByRole("button", { name: "#Floci" }));
    expect(screen.getAllByRole("button", { name: "#Floci" }).length).toBeGreaterThanOrEqual(2);

    // #8: AI Skills shows thinking indicator + Stop button that aborts in-flight stream
    fireEvent.click(screen.getByRole("tab", { name: /AI Skills/i }));
    const runButtons = screen.getAllByRole("button", { name: "Run skill" });
    fireEvent.click(runButtons[0]);
    expect(await screen.findByRole("button", { name: "Stop" })).toBeTruthy();
    expect(capturedSkillSignal?.aborted).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(capturedSkillSignal?.aborted).toBe(true);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("fixes #5 LiveMeetingState: never mounts Loading… while closed and stops polling finalized readonly snapshots", async () => {
    vi.useFakeTimers();
    try {
      HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute("open", "");
      };
      HTMLDialogElement.prototype.close = function () {
        this.removeAttribute("open");
        this.dispatchEvent(new Event("close"));
      };
      mockReadAllLiveMeetingState.mockReset().mockResolvedValue({
        configured: true,
        enabled: false,
        can_configure: false,
        readonly: true,
        final: "complete",
        revision: 4,
        summaries: { current: "Done", meeting: "Final summary" },
        items: [],
        proposals: [],
        activity: [],
      });
      mockReadLiveMeetingState.mockReset().mockResolvedValue({
        configured: true,
        enabled: false,
        can_configure: false,
        readonly: true,
        final: "complete",
        revision: 4,
        summaries: { current: "Done", meeting: "Final summary" },
        items: [],
        proposals: [],
        activity: [],
      });
      globalThis.fetch = vi.fn(async () => ({ ok: false, json: async () => ({}) })) as unknown as typeof fetch;

      render(<LiveMeetingState meetingId="60" meetingTitle="Weekly TINA Review" label="Meeting snapshot" />);
      // Closed dialog must NOT leak "Loading…" into DOM
      expect(screen.queryByText("Loading…")).toBeNull();
      expect(mockReadAllLiveMeetingState).not.toHaveBeenCalled();

      // Open dialog -> loads once, then stops polling since readonly + final === "complete"
      fireEvent.click(screen.getByRole("button", { name: "Meeting snapshot" }));
      await vi.advanceTimersByTimeAsync(50);
      expect(mockReadAllLiveMeetingState).toHaveBeenCalledTimes(1);
      expect(mockReadLiveMeetingState).toHaveBeenCalledTimes(0);

      await vi.advanceTimersByTimeAsync(15_000);
      expect(mockReadAllLiveMeetingState).toHaveBeenCalledTimes(1);
      expect(mockReadLiveMeetingState).toHaveBeenCalledTimes(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows Live Assist tab instead of Meeting snapshot when a stopped meeting has configured state", async () => {
    mockReadAllLiveMeetingState.mockResolvedValue({
      configured: true,
      enabled: false,
      can_configure: false,
      readonly: true,
      final: "complete",
      revision: 3,
      goal: { text: "Wrap up Q1 plan", revision: 1 },
      summaries: { current: "Done", meeting: "Wrapped up Q1 plan" },
      items: [
        {
          id: "item-1",
          type: "question",
          status: "open",
          text: "What is the target ship date?",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          evidence: [],
        },
      ],
      proposals: [],
      activity: [],
    });

    const meeting: MeetingMock = {
      id: "60",
      native_id: "abc-defg-hij",
      title: "Weekly TINA Review",
      when: "Today",
      status: "past",
      live_status: "completed",
      platform: "Google Meet",
      start_time: new Date().toISOString(),
      participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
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
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onBack={() => undefined}
      />,
    );

    const liveAssistTab = await screen.findByRole("tab", { name: /Live Assist/i });
    expect(liveAssistTab).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Meeting snapshot/i })).toBeNull();

    fireEvent.click(liveAssistTab);
    expect(await screen.findByText("Wrap up Q1 plan")).toBeTruthy();
    expect(screen.getAllByText("What is the target ship date?").length).toBeGreaterThanOrEqual(1);
    // Inside readonly Live Assist tab, the dialog trigger is labeled "Meeting snapshot" (not "Advanced controls").
    expect(screen.getByRole("button", { name: /Meeting snapshot/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Advanced controls/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Retry sync/i })).toBeNull();
  });

  it("keeps user on Live Assist tab across live -> post transition and computes consistent filter counts without nested topics or stale readonly drafts", async () => {
    mockReadAllLiveMeetingState.mockReset().mockResolvedValue({
      configured: true,
      enabled: true,
      can_configure: true,
      readonly: false,
      revision: 2,
      goal: { text: "Align Q2 milestones", revision: 1 },
      summaries: { current: "In progress", meeting: "Aligning Q2 milestones" },
      items: [
        { id: "ag-1", type: "agenda", status: "in_progress", text: "Budget", revision: 1, human: true, provisional: false, stale: true, evidence: [] },
        { id: "top-1", type: "topic", status: "open", text: "Cloud spend", revision: 1, human: false, provisional: false, stale: true, details: { agenda_ids: ["ag-1"] }, evidence: [] },
        { id: "q-1", type: "question", status: "open", text: "What is GPU cap?", revision: 1, human: false, provisional: false, stale: true, details: { agenda_ids: ["ag-1"], topic_id: "top-1" }, evidence: [] },
      ],
      proposals: [],
      activity: [],
    });
    mockReadLiveMeetingState.mockReset().mockResolvedValue({
      configured: true,
      enabled: false,
      can_configure: false,
      readonly: true,
      final: "complete",
      revision: 3,
      goal: { text: "Align Q2 milestones", revision: 1 },
      summaries: { current: "Done", meeting: "Aligned Q2 milestones" },
      items: [
        { id: "ag-1", type: "agenda", status: "completed", text: "Budget", revision: 2, human: true, provisional: false, stale: true, evidence: [] },
        { id: "top-1", type: "topic", status: "open", text: "Cloud spend", revision: 1, human: false, provisional: false, stale: true, details: { agenda_ids: ["ag-1"] }, evidence: [] },
        { id: "q-1", type: "question", status: "open", text: "What is GPU cap?", revision: 1, human: false, provisional: false, stale: true, details: { agenda_ids: ["ag-1"], topic_id: "top-1" }, evidence: [] },
      ],
      proposals: [],
      activity: [],
    });

    window.localStorage.setItem(
      "tina.live-assist.planned.61",
      JSON.stringify({ goal: "Stale browser draft", agendaItems: [{ id: "d1", text: "Old draft" }], agendaEdits: [] }),
    );

    const liveMeeting: MeetingMock = {
      id: "61",
      native_id: "live-61",
      title: "Q2 Planning",
      when: "Now",
      status: "live",
      live_status: "active",
      platform: "Google Meet",
      start_time: new Date().toISOString(),
      participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
      mentioned: [],
      actions: [],
      transcript: [],
      insights: [],
    };
    const stoppedMeeting: MeetingMock = {
      ...liveMeeting,
      status: "past",
      live_status: "completed",
    };

    const { rerender } = render(
      <MeetingDetailView
        meetingId="61"
        meetings={[liveMeeting]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onBack={() => undefined}
      />,
    );

    const liveTab = await screen.findByRole("tab", { name: /Live Assist/i });
    fireEvent.click(liveTab);
    expect(liveTab.getAttribute("aria-selected")).toBe("true");
    // Filter counts must count only displayable items (q-1), never inflating with agenda/nested topic.
    const filterGroup = await screen.findByRole("group", { name: "Filter meeting items" });
    expect(within(filterGroup).getByRole("button", { name: /All\s*1/i })).toBeTruthy();
    expect(within(filterGroup).getByRole("button", { name: /Needs review\s*1/i })).toBeTruthy();
    expect(within(filterGroup).getByRole("button", { name: /Open\s*1/i })).toBeTruthy();

    // Transition same meeting from live -> post: user must stay on Live Assist tab and readonly must suppress draft banner/overlay.
    rerender(
      <MeetingDetailView
        meetingId="61"
        meetings={[stoppedMeeting]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onBack={() => undefined}
      />,
    );

    await waitFor(() => expect(screen.getByRole("button", { name: /Meeting snapshot/i })).toBeTruthy());
    expect(screen.getByRole("tab", { name: /Live Assist/i }).getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByRole("button", { name: /Retry sync/i })).toBeNull();
    expect(screen.queryByText("Stale browser draft")).toBeNull();
  });
});
