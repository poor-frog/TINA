/** Regression tests for Post-Review Đợt B (14 P1 + 9 P2 fixes across CSS, Tooltip, Player, Live Assist, Center Pane & A11y). */
import fs from "node:fs";
import path from "node:path";
import { createRef, useRef } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

const mockStreamChatTurn = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/liveMeetings", () => ({
  fetchMeetingById: vi.fn().mockResolvedValue(null),
  refreshMeetings: vi.fn(),
  seedLiveMeetingFromResponse: vi.fn(),
  fetchDurableTranscript: vi.fn().mockResolvedValue({ lines: [], notes: [], recordings: [] }),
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
  listWorkspaceTree: vi.fn().mockResolvedValue([]),
  readWorkspaceFile: vi.fn().mockResolvedValue(null),
  readWorkspaceDocument: vi.fn().mockResolvedValue({ content: "", sha256: "a".repeat(64), writable: true }),
  saveWorkspaceDocument: vi.fn().mockResolvedValue({ sha256: "b".repeat(64), commit: null, commit_error: null }),
  deleteWorkspaceDocument: vi.fn().mockResolvedValue({ deleted: "" }),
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
    readAllLiveMeetingState: vi.fn().mockResolvedValue({ configured: false, enabled: false, readonly: true, revision: 0 }),
    readLiveMeetingState: vi.fn().mockResolvedValue({ configured: false, enabled: false, readonly: true, revision: 0 }),
  };
});

import { MeetingDetailView } from "../MeetingDetailView";
import { MeetingExecutiveSummary } from "../MeetingExecutiveSummary";
import { MeetingBottomPlayer, type MeetingBottomPlayerHandle } from "../MeetingBottomPlayer";
import { LucianSelectionTooltip } from "../lucian/LucianSelectionTooltip";
import { formatDraftDocumentLabel } from "../PostMeetingDraft";
import { LiveAssistRunningView, linkedAgendaIds } from "../../surfaces/LiveAssistRunningView";
import type { MeetingMock } from "../../surfaces/meetingModel";
import type { LiveMeetingItem, LiveMeetingStateSnapshot } from "../../surfaces/liveMeetingStateApi";

function makeMeeting(overrides: Partial<MeetingMock> = {}): MeetingMock {
  return {
    id: "60",
    native_id: "bha-zisu-nha",
    title: "Weekly TINA Review",
    title_custom: "Weekly TINA Review",
    when: "Dec 7, 06:40 PM",
    platform: "Google Meet",
    status: "past",
    live_status: "completed",
    start_time: "2026-12-07T11:40:00Z",
    end_time: "2026-12-07T11:45:00Z",
    has_recording: false,
    participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
    docs: [{ title: "brief-60", path: "brief-60.md", workspace: "seed" }],
    mentioned: ["Floci"],
    summary: "Reviewed Đợt B fixes.",
    actions: [],
    decisions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

describe("Post-Review Đợt B — CSS, Tooltip, Player, Live Assist, Center Pane & A11y", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockStreamChatTurn.mockReset();
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ items: [], workspaces: [], facts: [], replies: [], recordings: [] }),
      text: async () => "{}",
    } as Response);
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("fixes #19, #22 & P2-9c: zero undefined fallback-less CSS vars (no --space-5/--space-10 IACVT), dark/light shadows & skill overflow safety", () => {
    const rootDir = path.resolve(__dirname, "../../../../..");
    const tokenFiles = [
      path.join(rootDir, "branding/tokens.css"),
      path.join(rootDir, "clients/terminal/src/app/globals.css"),
      path.join(rootDir, "clients/terminal/src/app/terminalColors.css"),
      path.join(rootDir, "clients/terminal/src/web/tina-web.css"),
      path.join(rootDir, "clients/terminal/src/web/meetingDetail.module.css"),
    ];
    const defined = new Set<string>();
    for (const file of tokenFiles) {
      const txt = fs.readFileSync(file, "utf8");
      for (const m of txt.matchAll(/(--[a-z0-9-]+)\s*:/gi)) defined.add(m[1]);
    }
    const mdCss = fs.readFileSync(path.join(rootDir, "clients/terminal/src/web/meetingDetail.module.css"), "utf8");
    const undef: string[] = [];
    for (const m of mdCss.matchAll(/var\(\s*(--[a-z0-9-]+)\s*\)/gi)) {
      if (!defined.has(m[1])) undef.push(m[1]);
    }
    expect(undef).toEqual([]);
    expect(mdCss).toContain(':global(html[data-theme="light"]) .shell');
    expect(mdCss).not.toContain("--mt-scrim: color-mix(in oklch, var(--tw-bg)");
    expect(mdCss).toContain("overflow-wrap: anywhere;");
  });

  it("fixes #16 & #17: LucianSelectionTooltip portals to document.body, clamps below near anchorRect.bottom, and emits accurate highlight removal", () => {
    const toasts: string[] = [];
    const onToast = (e: Event) => {
      const detail = (e as CustomEvent<{ message?: string }>).detail;
      if (detail?.message) toasts.push(detail.message);
    };
    window.addEventListener("tina:web-toast", onToast);

    const onToggleHighlight = vi.fn().mockReturnValue(false);
    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      return (
        <div ref={ref} data-testid="selection-host">
          <div data-quote-key="seg-1">First selected line of meeting notes</div>
          <LucianSelectionTooltip
            containerRef={ref}
            onAskQuote={() => undefined}
            onToggleHighlight={onToggleHighlight}
          />
        </div>
      );
    }

    const { container } = render(<Harness />);
    const host = screen.getByTestId("selection-host");
    // Portaled to document.body (outside container) so container-type: inline-size never traps position: fixed
    expect(container.querySelector("[data-testid='lucian-selection-tooltip']")).toBeNull();
    const tip = screen.getByTestId("lucian-selection-tooltip");
    expect(tip.parentElement).toBe(document.body);

    const textNode = screen.getByText("First selected line of meeting notes").firstChild!;
    vi.spyOn(host, "getBoundingClientRect").mockReturnValue({
      top: 180,
      bottom: 600,
      left: 100,
      right: 700,
      width: 600,
      height: 420,
      x: 100,
      y: 180,
      toJSON: () => ({}),
    });
    const fakeRange = {
      getClientRects: () => [
        { top: 185, bottom: 205, left: 120, right: 320, width: 200, height: 20 },
      ],
      getBoundingClientRect: () => ({ top: 185, bottom: 205, left: 120, right: 320, width: 200, height: 20 }),
    };
    const origGetSelection = window.getSelection;
    window.getSelection = (() => ({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: textNode,
      focusNode: textNode,
      toString: () => "First selected line",
      getRangeAt: () => fakeRange,
      removeAllRanges: vi.fn(),
    })) as unknown as typeof window.getSelection;

    try {
      fireEvent.mouseUp(document);
      expect(tip.className).toContain("is-below");
      // Anchor below should be 205 + 8 = 213px (NOT clamped down to minAboveY = 228px!)
      expect(tip.style.top).toBe("213px");

      fireEvent.click(screen.getByRole("button", { name: "Highlight selection" }));
      expect(onToggleHighlight).toHaveBeenCalledWith("seg-1");
      expect(toasts).toContain("Highlight removed");
    } finally {
      window.getSelection = origGetSelection;
      window.removeEventListener("tina:web-toast", onToast);
    }
  });

  it("fixes #14: MeetingBottomPlayer cancels playAfterLoad when paused mid-fragment switch and notifies onPlayingChange(false) on unmount", () => {
    const onPlayingChange = vi.fn();
    const playerRef = createRef<MeetingBottomPlayerHandle>();
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);

    const { container, unmount } = render(
      <MeetingBottomPlayer
        ref={playerRef}
        fragments={[
          { src: "/audio/1.mp3", duration: 60 },
          { src: "/audio/2.mp3", duration: 60 },
        ]}
        audioLoading={false}
        audioMessage=""
        isLive={false}
        fallbackDurationSec={120}
        copiedTranscript={false}
        chapters={[]}
        onSelectChapter={() => undefined}
        onCopyTranscript={() => undefined}
        onPlayingChange={onPlayingChange}
      />,
    );

    const audio = container.querySelector("audio") as HTMLAudioElement;
    // Trigger natural end of fragment 0 -> switches to fragment 1 with playAfterLoad=true
    fireEvent.ended(audio);
    playSpy.mockClear();

    // User clicks Pause before fragment 1 metadata finishes loading
    playerRef.current?.togglePlay();
    // Metadata arrives -> must NOT auto-resume playback
    fireEvent.loadedMetadata(audio);
    expect(playSpy).not.toHaveBeenCalled();

    // Unmounting notifies parent that playback stopped
    onPlayingChange.mockClear();
    unmount();
    expect(onPlayingChange).toHaveBeenCalledWith(false);

    playSpy.mockRestore();
    pauseSpy.mockRestore();
  });

  it("fixes #18 & P2-9b: LiveAssistRunningView enforces readonly in StateItem, avoids <select> inside <summary>, keeps agenda open on status change, and recovers orphan agenda_id", () => {
    const orphan: LiveMeetingItem = {
      id: "q-orphan",
      type: "question",
      text: "Orphaned singular agenda_id question",
      status: "open",
      revision: 1,
      human: false,
      provisional: false,
      stale: false,
      details: { agenda_id: "deleted-agenda" },
      evidence: [],
    };
    expect(linkedAgendaIds(orphan, new Map([[orphan.id, orphan]]))).toEqual([]);

    const onAction = vi.fn().mockResolvedValue(true);
    const onJumpToSource = vi.fn();
    const baseState: LiveMeetingStateSnapshot = {
      configured: true,
      enabled: true,
      can_configure: true,
      readonly: true,
      revision: 2,
      goal: { text: "Wrap Q3", revision: 1 },
      items: [
        {
          id: "ag-1",
          type: "agenda",
          text: "Release review",
          status: "in_progress",
          revision: 1,
          human: true,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "q-1",
          type: "question",
          text: "All gates green?",
          status: "open",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          details: { agenda_ids: ["ag-1"], claim_type: "factual_assertion", question_id: "003ca4684c418d82f8b5683c5b08d251521f3d516c94e1624962ea6b2" },
          evidence: [{ quote: "Every gate passed in CI.", speaker_name: "Quang Thanh", segment_id: "seg-9", start_ms: 95_000 }],
        },
        orphan,
      ],
      proposals: [],
    };

    const { container, rerender } = render(
      <LiveAssistRunningView
        meetingId="60"
        meetingTitle="Weekly TINA Review"
        state={baseState}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={{ goal: null, agendaItems: [], agendaEdits: [] }}
        onAction={onAction}
        onRetryDraft={() => undefined}
        onJumpToSource={onJumpToSource}
        embedded
      />,
    );

    // Technical metadata keys are hidden from users
    expect(screen.queryByText(/claim type:/i)).toBeNull();
    expect(screen.queryByText(/question id:/i)).toBeNull();
    expect(screen.queryByText(/003ca4684c418d82f8b5683c/i)).toBeNull();

    // Segmented control filters work cleanly
    const filterGroup = screen.getByRole("group", { name: "Filter meeting items" });
    expect(within(filterGroup).getByRole("button", { name: /All/i }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(within(filterGroup).getByRole("button", { name: /Needs review/i }));
    expect(screen.getByText("No meeting items match these filters.")).toBeTruthy();
    fireEvent.click(within(filterGroup).getByRole("button", { name: /All/i }));

    // Cited Answer chip expands inline quote and triggers Jump
    const citeChip = screen.getByRole("button", { name: /1.*Quang Thanh · 1:35/i });
    fireEvent.click(citeChip);
    expect(screen.getByText("Every gate passed in CI.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Jump" }));
    expect(onJumpToSource).toHaveBeenCalledWith({ segmentId: "seg-9", startMs: 95_000 });

    // Readonly StateItem: all question status selects disabled, no Edit buttons
    const questionSelects = screen.getAllByLabelText("question status") as Array<HTMLButtonElement | HTMLSelectElement>;
    expect(questionSelects.length).toBe(2);
    expect(questionSelects.every((sel) => sel.disabled)).toBe(true);
    expect(screen.queryByRole("button", { name: "Edit question" })).toBeNull();
    // Orphan singular agenda_id surfaces under Other meeting items instead of disappearing
    expect(screen.getByText("Orphaned singular agenda_id question")).toBeTruthy();

    // WCAG 4.1.2: Agenda status control is NOT nested inside <summary> or another <button>
    const agendaSelect = screen.getByLabelText("Agenda status for Release review");
    expect(agendaSelect.closest("summary")).toBeNull();
    expect(agendaSelect.parentElement?.closest("button")).toBeNull();
    expect(container.querySelector("summary select")).toBeNull();
    expect(container.querySelector("summary [role='combobox']")).toBeNull();

    // Changing active agenda status to completed must NOT snap the open agenda panel shut
    const updatedState: LiveMeetingStateSnapshot = {
      ...baseState,
      readonly: false,
      items: baseState.items?.map((item) => (item.id === "ag-1" ? { ...item, status: "completed" } : item)),
    };
    rerender(
      <LiveAssistRunningView
        meetingId="60"
        meetingTitle="Weekly TINA Review"
        state={updatedState}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={{ goal: null, agendaItems: [], agendaEdits: [] }}
        onAction={onAction}
        onRetryDraft={() => undefined}
        embedded
      />,
    );
    expect(screen.getByRole("button", { name: /Release review/i }).getAttribute("aria-expanded")).toBe("true");
    // Rendered both in Quick check banner AND inside the still-expanded agenda panel
    expect(screen.getAllByText("All gates green?").length).toBe(2);
  });

  it("fixes #9, #10 (2A), #12, #20, #21, P2-3 & P2-4: doc chips hidden in meetingsOnly, Option 2A fixed skill session + reset, hostIsPerson filters Account/shared, valid ARIA tabs/headings, and year-safe draft labels", async () => {
    // P2-4: formatDraftDocumentLabel preserves 4-digit years
    expect(formatDraftDocumentLabel("docs/product-roadmap-2025.md")).toBe("Product roadmap 2025 (docs)");
    expect(formatDraftDocumentLabel("docs/product-roadmap-2026.md")).toBe("Product roadmap 2026 (docs)");

    // P2-3 & #12: Markdown fallback hides stale citations not matching summary and disables Edit during processingBusy
    const summaryRender = render(
      <MeetingExecutiveSummary
        meetingId="60"
        meetingTitle="Weekly TINA Review"
        summaryText={"## Custom manual notes\n\nCompletely rewritten by human."}
        citations={[{ title: "Old AI Topic", text: "Unrelated stale AI claim", segmentId: "seg-1", time: "00:10" }]}
        phase="post"
        isLive={false}
        meetingsOnly={false}
        canEdit
        processingBusy
        onGenerateAiNotes={() => undefined}
        onAskRewrite={() => undefined}
        onSummarySaved={() => undefined}
        onSeekSegment={() => undefined}
      />,
    );
    expect(screen.queryByLabelText("Summary source timestamps")).toBeNull();
    expect((screen.getByRole("button", { name: /^Edit$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "More summary actions" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Regenerating grounded summary/i)).toBeTruthy();
    summaryRender.unmount();

    // #9 & #20: meetingsOnly hides doc chips; shared meeting with Account user & empty participants falls back to platform icon
    const sharedRender = render(
      <MeetingDetailView
        meetingId="60"
        meetings={[makeMeeting({ participants: [], shared: true })]}
        listLoaded
        wsConnected={false}
        meetingsOnly
        canOpenTerminal={false}
        user={{ name: "Account", firstName: "Account", email: "", image: null }}
        onOpenKnowledgeDoc={() => undefined}
        onBack={() => undefined}
      />,
    );
    const workspace = screen.getByRole("region", { name: "Meeting notes workspace" });
    expect(workspace.querySelector(".tina-web-avatar")).toBeNull();
    expect(screen.queryByRole("button", { name: /brief-60/i })).toBeNull();
    sharedRender.unmount();

    // #10 (2A) & #21: Option 2A fixed skill session + /api/chat/reset, inactive tabs omit aria-controls, Alt+ArrowLeft ignored
    const fetchCalls: Array<{ url: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls.push({ url: String(input), body: typeof init?.body === "string" ? init.body : undefined });
      return new Response(JSON.stringify({ items: [], workspaces: [], facts: [], replies: [], recordings: [] }), {
        status: 200,
      });
    }) as typeof fetch;

    mockStreamChatTurn.mockImplementationOnce(async (_req, cb: { onReply?: (r: string) => void }) => {
      cb.onReply?.("Fresh grounded brief.");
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

    const tablist = screen.getByRole("tablist", { name: "Meeting document tabs" });
    const notesTab = within(tablist).getByRole("tab", { name: /^Notes$/i });
    const skillsTab = within(tablist).getByRole("tab", { name: /AI Skills/i });
    expect(notesTab.getAttribute("aria-controls")).toBeTruthy();
    // Inactive tab must not carry a dangling aria-controls IDREF
    expect(skillsTab.getAttribute("aria-controls")).toBeNull();

    // Alt+ArrowRight must NOT switch tabs (browser navigation shortcut)
    fireEvent.keyDown(notesTab, { key: "ArrowRight", altKey: true });
    expect(notesTab.getAttribute("aria-selected")).toBe("true");

    // Option 2A: running AI Skill resets and uses fixed session `skill-60-exec-recap`
    fireEvent.click(skillsTab);
    const runBtns = screen.getAllByRole("button", { name: /Run skill/i });
    fireEvent.click(runBtns[0]);

    await waitFor(() => expect(mockStreamChatTurn).toHaveBeenCalledTimes(1));
    const resetCall = fetchCalls.find((c) => c.url === "/api/chat/reset");
    expect(resetCall?.body).toBe(JSON.stringify({ session: "skill-60-exec-recap" }));
    expect(mockStreamChatTurn.mock.calls[0]?.[0]).toMatchObject({ session: "skill-60-exec-recap" });
  });
});
