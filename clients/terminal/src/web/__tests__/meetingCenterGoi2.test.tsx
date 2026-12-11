/** Regression tests for Meeting Center Pane Gói 2 (UX & Information Architecture):
 *  - #9: Header audio button renders Play audio / Pause audio synced with MeetingBottomPlayer
 *  - #11: Executive Summary keeps source citation jump buttons in Markdown fallback mode & guards empty clear
 *  - #12: Open Questions visible on Action Items tab, drag-selection doesn't toggle task, Local only badge
 *  - #13: Chapters without start_ms/segment_id render static index instead of fake 00:00 button
 *  - #14: LucianSelectionTooltip flips below near top edge and copies plain text cleanly
 *  - #15: PostMeetingDraft uses danger styling for errors and auto-resets Copied after 1.8s */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import { useRef } from "react";

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: vi.fn(),
}));

const mockFetchDurableTranscript = vi.fn().mockResolvedValue({ lines: [], notes: [], recordings: [] });

vi.mock("../../surfaces/liveMeetings", () => ({
  fetchMeetingById: vi.fn().mockResolvedValue(null),
  refreshMeetings: vi.fn(),
  seedLiveMeetingFromResponse: vi.fn(),
  fetchDurableTranscript: (...args: unknown[]) => mockFetchDurableTranscript(...args),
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

import { buildMeetingOutlineChapters, MeetingDetailView } from "../MeetingDetailView";
import { MeetingExecutiveSummary } from "../MeetingExecutiveSummary";
import { MeetingActionItemsSection } from "../MeetingActionItemsSection";
import { LucianSelectionTooltip } from "../lucian/LucianSelectionTooltip";
import { PostMeetingDraft } from "../PostMeetingDraft";
import type { MeetingMock } from "../../surfaces/meetingModel";

describe("Meeting Center Pane Gói 2 UX & IA fixes", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockFetchDurableTranscript.mockReset().mockResolvedValue({ lines: [], notes: [], recordings: [] });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    globalThis.fetch = origFetch;
  });

  it("fixes #11: renders clickable Sources citation strip in Markdown fallback mode and blocks accidentally clearing a saved summary", () => {
    const onSeekSegment = vi.fn();
    render(
      <MeetingExecutiveSummary
        meetingId="60"
        meetingTitle="Weekly TINA Review"
        summaryText={"## Overview\n\n- Review [Floci spec](https://example.com/floci) before Friday."}
        citations={[
          { title: "Floci spec", text: "Review Floci spec before Friday.", segmentId: "seg-9", time: "01:42" },
        ]}
        phase="post"
        isLive={false}
        meetingsOnly={false}
        canEdit
        processingBusy={false}
        onGenerateAiNotes={() => undefined}
        onAskRewrite={() => undefined}
        onSummarySaved={() => undefined}
        onSeekSegment={onSeekSegment}
      />,
    );

    const citeBtn = screen.getByRole("button", { name: /Jump to source \(Floci spec\) at 01:42/i });
    fireEvent.click(citeBtn);
    expect(onSeekSegment).toHaveBeenCalledWith("seg-9");

    // Empty edit guard
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    fireEvent.change(screen.getByLabelText("Edit AI Executive Summary"), { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));
    expect(screen.getByRole("alert").textContent).toContain("Summary cannot be empty");
  });

  it("fixes #12: keeps Open Questions on Action Items tab, ignores drag-selection clicks on tasks, and tags Local only items", () => {
    const onToggle = vi.fn();
    render(
      <MeetingActionItemsSection
        mode="tasks"
        resolvedId="60"
        meetingsOnly
        isLive={false}
        actionItems={[
          { id: "local-1", text: "Follow up on Floci healthcheck", done: false, source: "local" },
        ]}
        visibleTasks={[
          { id: "local-1", text: "Follow up on Floci healthcheck", done: false, source: "local" },
        ]}
        openTaskCount={1}
        taskFilter="all"
        onTaskFilterChange={() => undefined}
        newTaskDraft=""
        onNewTaskDraftChange={() => undefined}
        onToggleActionItem={onToggle}
        onAddActionItem={(e) => e.preventDefault()}
        decisions={[]}
        questions={[{ id: "q-1", text: "Should we enable S3 lifecycle?", status: "open" }]}
        openQuestionCount={1}
        onJumpToSegment={() => undefined}
        onFactReviewed={() => undefined}
      />,
    );

    expect(screen.getByText("Open Questions")).toBeTruthy();
    expect(screen.getByText("Should we enable S3 lifecycle?")).toBeTruthy();
    expect(screen.getByText("Local only")).toBeTruthy();

    // Dragging text selection over a task must NOT toggle it
    const origGetSelection = window.getSelection;
    window.getSelection = (() => ({ toString: () => "Floci healthcheck" })) as unknown as typeof window.getSelection;
    try {
      fireEvent.click(screen.getByText("Follow up on Floci healthcheck"));
      expect(onToggle).not.toHaveBeenCalled();
    } finally {
      window.getSelection = origGetSelection;
    }

    // Normal click with empty selection toggles cleanly
    fireEvent.click(screen.getByText("Follow up on Floci healthcheck"));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("fixes #9 & #13: syncs Play audio / Pause audio header button and avoids fake 00:00 buttons for untimestamped chapters", async () => {
    const untimestamped = buildMeetingOutlineChapters({
      durableNotes: [],
      aiChapters: [{ title: "Architecture Recap", summary: "Reviewed module boundaries without timestamp." }],
      firstTsMs: 0,
    });
    expect(untimestamped).toHaveLength(1);
    expect(untimestamped[0].time).toBe("");
    expect(untimestamped[0].seconds).toBe(-1);

    mockFetchDurableTranscript.mockResolvedValue({
      lines: [],
      notes: [],
      recordings: [
        {
          id: 10,
          status: "completed",
          playback_url: { audio: "/recordings/10/master?type=audio" },
          media_files: [{ type: "audio", duration_seconds: 120 }],
        },
      ],
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/recordings/10/master")) {
        return new Response(
          JSON.stringify({
            raw_url: "/recordings/10/media/audio.mp3",
            duration_seconds: 120,
          }),
          { status: 200 },
        );
      }
      if (url.includes("/memory")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      if (url.includes("/voice-assistant")) return new Response(JSON.stringify({ replies: [] }), { status: 200 });
      if (url.includes("facts_only=true")) return new Response(JSON.stringify({ facts: [] }), { status: 200 });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const meeting: MeetingMock = {
      id: "60",
      native_id: "bha-zisu-nha",
      title: "Weekly TINA Review",
      when: "Today",
      status: "past",
      live_status: "completed",
      platform: "Google Meet",
      summary: "- **Overview:** Synced review.",
      chapters: [{ title: "Architecture Recap", summary: "Reviewed module boundaries without timestamp." }],
      participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
      mentioned: [],
      actions: [],
      transcript: [],
      insights: [],
    };

    const { container } = render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    // #9: Header button says "Play audio" (never "Recording") and syncs to "Pause audio" when audio plays
    const notesRegion = screen.getByRole("region", { name: "Meeting notes workspace" });
    const playHeaderBtn = await waitFor(() => {
      const btn = notesRegion.querySelector('button[aria-pressed="false"]');
      if (!btn || !btn.textContent?.includes("Play audio")) throw new Error("Play audio header button not ready");
      return btn;
    });
    expect(playHeaderBtn.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByRole("button", { name: "Recording" })).toBeNull();

    const audioEl = container.querySelector("audio")!;
    fireEvent.play(audioEl);
    await waitFor(() => {
      const btn = notesRegion.querySelector('button[aria-pressed="true"]');
      expect(btn?.textContent).toContain("Pause audio");
    });
    fireEvent.pause(audioEl);
    await waitFor(() => {
      const btn = notesRegion.querySelector('button[aria-pressed="false"]');
      expect(btn?.textContent).toContain("Play audio");
    });

    // #13: Chapter without timestamp renders static "01" index, NOT a clickable "00:00" button
    expect(screen.getByText("Architecture Recap")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /00:00/ })).toBeNull();
  });

  it("fixes #14: flips SelectionTooltip below when near top edge and copies plain selected text", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    function Harness() {
      const ref = useRef<HTMLDivElement>(null);
      return (
        <div ref={ref} data-testid="doc-box">
          <LucianSelectionTooltip containerRef={ref} onAskQuote={() => undefined} />
          <p>bha-zisu-nha</p>
        </div>
      );
    }

    render(<Harness />);
    const box = screen.getByTestId("doc-box");
    const textNode = screen.getByText("bha-zisu-nha").firstChild!;
    box.getBoundingClientRect = () => ({ top: 100, left: 0, bottom: 500, right: 800, width: 800, height: 400, x: 0, y: 100, toJSON: () => ({}) });

    const origGetSelection = window.getSelection;
    window.getSelection = (() => ({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: textNode,
      focusNode: textNode,
      toString: () => "bha-zisu-nha",
      getRangeAt: () => ({
        getClientRects: () => [{ top: 108, left: 200, bottom: 126, right: 320, width: 120, height: 18 }],
        getBoundingClientRect: () => ({ top: 108, left: 200, bottom: 126, right: 320, width: 120, height: 18 }),
      }),
    })) as unknown as typeof window.getSelection;

    try {
      fireEvent.mouseUp(document);
      const tip = screen.getByTestId("lucian-selection-tooltip");
      expect(tip.className).toContain("is-on");
      expect(tip.className).toContain("is-below");

      fireEvent.click(screen.getByRole("button", { name: "Copy quote" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith("bha-zisu-nha"));
    } finally {
      window.getSelection = origGetSelection;
    }
  });

  it("fixes #15: PostMeetingDraft uses danger class for errors and resets Copied back to Copy after 1.8s", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/post-meeting-draft/60") {
        return new Response(
          JSON.stringify({
            workspaces: [{ slug: "eng", name: "Engineering" }],
            job: {
              id: "job-1",
              status: "completed",
              workspace: "eng",
              path: "docs/plan.md",
              answer: {
                claims: [{ text: "Ship Gói 2 today.", source_ids: ["s1"] }],
                sources: [{ id: "s1", kind: "transcript", quote: "Let us ship today.", speaker_name: "QT" }],
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("?workspace=eng")) {
        return new Response("{}", { status: 500 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    render(<PostMeetingDraft meetingId="60" />);
    const alert = await screen.findByRole("alert");
    expect(alert.className).toContain("citedErrorText");

    vi.useFakeTimers();
    const copyBtn = screen.getByRole("button", { name: /^Copy$/i });
    await act(async () => {
      fireEvent.click(copyBtn);
      await Promise.resolve();
    });
    expect(screen.getByRole("button", { name: /^Copied$/i })).toBeTruthy();

    await act(async () => {
      vi.advanceTimersByTime(1900);
    });
    expect(screen.getByRole("button", { name: /^Copy$/i })).toBeTruthy();
  });
});
