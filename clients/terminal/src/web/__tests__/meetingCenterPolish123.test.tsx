/** Tests for Center Pane UX enhancements (Items 1, 2, 3):
 *  1. Executive Summary overflow menu, in-body regenerate progress banner, and manual-edit overwrite guard
 *  2. Explicit `Template:` label and inline 1-click regenerate nudge after switching template
 *  3. Inline `<h1>` click-to-rename (preserving heading accessible name) + Export full notes (Copy / Download .md) */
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

import { formatMeetingNotesFilename, serializeMeetingNotesExport } from "../meetingNotesExport";
import { MeetingExecutiveSummary } from "../MeetingExecutiveSummary";
import { MeetingDetailView } from "../MeetingDetailView";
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
    action_items: [{ text: "Verify Floci health", owner: "Quang Thanh", due: "Friday" }],
    questions: [
      { text: "Need Light Mode QA?", status: "open" },
      { text: "Use Option 2A?", status: "answered", answer_summary: "Yes, fixed session with reset." },
    ],
    chapters: [{ title: "Release Plan", summary: "Reviewed checklist.", start_ms: 10000 }],
    docs: [],
    participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

function stubIdleMeetingFetches(customHandler?: (url: string, init?: RequestInit) => Response | null) {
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

describe("Center Pane UX Polish — Items 1, 2, 3", () => {
  const origFetch = globalThis.fetch;
  const origClipboard = navigator.clipboard;
  const origCreateObjectURL = URL.createObjectURL;
  const origRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockRefreshMeetings.mockReset();
    mockReadAllLiveMeetingState.mockReset().mockResolvedValue(null);
    mockListWorkspaceTree.mockReset().mockResolvedValue([]);
    mockReadWorkspaceFile.mockReset().mockResolvedValue("");
    mockReadWorkspaceDocument.mockReset().mockResolvedValue({ content: "", sha256: "a".repeat(64), writable: true });
    mockSaveWorkspaceDocument.mockReset().mockResolvedValue({ sha256: "b".repeat(64), commit: null, commit_error: null });
    mockDeleteWorkspaceDocument.mockReset().mockResolvedValue(undefined);
    mockStreamChatTurn.mockReset().mockResolvedValue({ aborted: false, terminal: true, sawVisibleOutput: true });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: origClipboard });
    URL.createObjectURL = origCreateObjectURL;
    URL.revokeObjectURL = origRevokeObjectURL;
  });

  it("serializes full meeting notes cleanly to Markdown and produces safe Vietnamese-friendly .md filenames", () => {
    const md = serializeMeetingNotesExport({
      title: "Họp định kỳ TINA",
      meetingCode: "bha-zisu-nha",
      hostName: "Quang Thanh",
      whenText: "Dec 7, 06:40 PM",
      durationLabel: "5m",
      templateLabel: "Tech Review",
      summaryText: "- **API:** Ready for rollout.",
      actionItems: [
        { text: "Verify Floci health", done: false, assignee: "Quang Thanh", due: "Friday" },
        { text: "Run static gates", done: true },
      ],
      decisions: [{ text: "Use Option 2A", speaker: "Quang Thanh" }],
      questions: [
        { text: "Need Light Mode QA?", status: "open" },
        { text: "Keep Transcript label?", status: "answered", answerSummary: "Yes." },
      ],
      chapters: [{ title: "Release Plan", summary: "Reviewed checklist.", time: "00:10" }],
    });

    expect(md).toContain("# Họp định kỳ TINA");
    expect(md).toContain("**Host:** Quang Thanh");
    expect(md).toContain("**Template:** Tech Review");
    expect(md).toContain("## Executive Summary\n\n- **API:** Ready for rollout.");
    expect(md).toContain("- [ ] Verify Floci health (@Quang Thanh, due: Friday)");
    expect(md).toContain("- [x] Run static gates");
    expect(md).toContain("## Key Decisions\n\n- Use Option 2A — @Quang Thanh");
    expect(md).toContain("- [Open] Need Light Mode QA?");
    expect(md).toContain("- [Answered] Keep Transcript label?\n  - Yes.");
    expect(md).toContain("- [00:10] **Release Plan** — Reviewed checklist.");

    expect(formatMeetingNotesFilename("Họp định kỳ Đợt 3!", "bha-zisu-nha")).toBe(
      "hop-dinh-ky-dot-3-bha-zisu-nha.md",
    );
    expect(formatMeetingNotesFilename("   ", "")).toBe("meeting-notes.md");
  });

  it("Item 1: guards manually edited summary before Regenerate and shows in-body progress during regeneration", () => {
    const onGenerateAiNotes = vi.fn();
    const { rerender } = render(
      <MeetingExecutiveSummary
        meetingId="60"
        meetingTitle="Weekly TINA Review"
        summaryText="- **Manual:** Hand-crafted executive summary."
        phase="post"
        isLive={false}
        meetingsOnly={false}
        canEdit
        canRegenerate
        processingBusy={false}
        manuallyEdited
        onGenerateAiNotes={onGenerateAiNotes}
        onAskRewrite={() => undefined}
        onSummarySaved={() => undefined}
      />,
    );

    // Primary toolbar keeps Edit, Regenerate + overflow menu button (Copy removed in favor of Export)
    expect(screen.queryByRole("button", { name: /^Copy$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /^Edit$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Regenerate$/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: "More summary actions" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Rewrite$/i })).toBeNull();

    // Clicking Regenerate on a manually edited summary prompts inline confirmation instead of firing immediately
    fireEvent.click(screen.getByRole("button", { name: /^Regenerate$/i }));
    expect(onGenerateAiNotes).not.toHaveBeenCalled();
    expect(screen.getByRole("region", { name: "Confirm summary regeneration" })).toBeTruthy();

    // Cancel closes confirmation without regenerating
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    expect(screen.queryByRole("region", { name: "Confirm summary regeneration" })).toBeNull();
    expect(onGenerateAiNotes).not.toHaveBeenCalled();

    // Confirming Replace summary triggers regeneration
    fireEvent.click(screen.getByRole("button", { name: /^Regenerate$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Replace summary$/i }));
    expect(onGenerateAiNotes).toHaveBeenCalledTimes(1);

    // In-body progress banner appears while processingBusy is true
    rerender(
      <MeetingExecutiveSummary
        meetingId="60"
        meetingTitle="Weekly TINA Review"
        summaryText="- **Manual:** Hand-crafted executive summary."
        phase="post"
        isLive={false}
        meetingsOnly={false}
        canEdit
        canRegenerate
        processingBusy
        manuallyEdited
        onGenerateAiNotes={onGenerateAiNotes}
        onAskRewrite={() => undefined}
        onSummarySaved={() => undefined}
      />,
    );
    expect(screen.getByText(/Regenerating grounded summary, chapters, decisions, and action items/i)).toBeTruthy();
  });

  it("Items 1, 2 & 3 integration: Template label + 1-click nudge + manual-edit guard, inline H1 rename, and Export Copy/Download", async () => {
    const annotateBodies: Array<Record<string, unknown>> = [];
    const recapCalls: Array<Record<string, unknown>> = [];
    globalThis.fetch = stubIdleMeetingFetches((url, init) => {
      if (url === "/api/meetings/60/annotate" && init?.method === "POST") {
        annotateBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url === "/api/workspace/meeting-knowledge/60/recap" && init?.method === "POST") {
        recapCalls.push(JSON.parse(String(init.body)));
        return new Response(
          JSON.stringify({
            meeting_id: 60,
            meeting_type: "tech_review",
            summary: "- **Tech Review:** Fresh AI recap generated.",
            saved: true,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return null;
    });

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const createObjectURL = vi.fn(() => "blob:meeting-notes-60");
    const revokeObjectURL = vi.fn();
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = revokeObjectURL;
    const origClick = HTMLAnchorElement.prototype.click;
    const anchorDownloads: string[] = [];
    HTMLAnchorElement.prototype.click = function clickSpy(this: HTMLAnchorElement) {
      if (this.download) anchorDownloads.push(this.download);
    };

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

      // Item 2: Explicit "Template:" label next to Meeting type preset
      expect(screen.getByText("Template:")).toBeTruthy();

      // Item 3a: Inline H1 rename keeps accessible heading name and saves via /annotate
      const heading = screen.getByRole("heading", { level: 1, name: "Weekly TINA Review" });
      fireEvent.click(heading.querySelector("button")!);
      const titleInput = screen.getByLabelText("Edit meeting title") as HTMLInputElement;
      expect(titleInput.value).toBe("Weekly TINA Review");
      fireEvent.change(titleInput, { target: { value: "Weekly TINA Architecture Sync" } });
      fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
      await waitFor(() => expect(annotateBodies).toContainEqual({ title: "Weekly TINA Architecture Sync" }));
      expect(screen.getByRole("heading", { level: 1, name: "Weekly TINA Architecture Sync" })).toBeTruthy();

      // Item 3b: Export menu copies full structured Markdown and downloads .md file
      fireEvent.click(screen.getByRole("button", { name: /^Export$/i }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy full notes (Markdown)" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
      const exportedMd = String(writeText.mock.calls[0]?.[0] ?? "");
      expect(exportedMd).toContain("# Weekly TINA Architecture Sync");
      expect(exportedMd).toContain("## Executive Summary");
      expect(exportedMd).toContain("## Action Items");
      expect(exportedMd).toContain("## Key Decisions");
      expect(exportedMd).toContain("## Open Questions");
      expect(exportedMd).toContain("## Chapters & Outline");

      fireEvent.click(screen.getByRole("button", { name: /Export|Copied/i }));
      fireEvent.click(screen.getByRole("menuitem", { name: "Download .md file" }));
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(anchorDownloads).toEqual(["weekly-tina-architecture-sync-bha-zisu-nha.md"]);

      // Item 1 + Item 2 combined: Manually edit summary -> change Template -> click 1-click nudge -> triggers overwrite guard -> confirm runs recap
      fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
      fireEvent.change(screen.getByLabelText("Edit AI Executive Summary"), {
        target: { value: "- **Custom:** Manually refined brief." },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save summary" }));
      await waitFor(() => expect(screen.getByText(/Manually refined brief/i)).toBeTruthy());

      const presetTrigger = screen.getByRole("combobox", { name: "Meeting type preset" });
      fireEvent.pointerDown(presetTrigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
      fireEvent.click(presetTrigger);
      fireEvent.click(within(screen.getByRole("listbox")).getByRole("option", { name: "Tech Review" }));
      const nudgeBtn = await screen.findByRole("button", { name: "Regenerate with Tech Review" });
      fireEvent.click(nudgeBtn);

      // Overwrite guard intercepts before calling /recap
      expect(recapCalls).toHaveLength(0);
      expect(screen.getByRole("region", { name: "Confirm summary regeneration" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /^Replace summary$/i }));
      await waitFor(() => expect(recapCalls).toEqual([{ meeting_type: "tech_review" }]));
      expect(await screen.findByText(/Fresh AI recap generated/i)).toBeTruthy();
    } finally {
      HTMLAnchorElement.prototype.click = origClick;
    }
  });

  it("renders plain non-editable H1 on shared meetings (no inline rename button)", () => {
    globalThis.fetch = stubIdleMeetingFetches();
    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[makeMeeting({ shared: true })]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onBack={() => undefined}
      />,
    );
    const heading = screen.getByRole("heading", { level: 1, name: "Weekly TINA Review" });
    expect(heading.querySelector("button")).toBeNull();
  });
});
