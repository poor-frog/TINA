/** Regression tests for Đợt 1 P0 fixes across MeetingSidePanel, MeetingWorkspaceDialog, and MeetingBottomPlayer. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import { createRef } from "react";
import { MeetingSidePanel } from "../MeetingSidePanel";
import { MeetingWorkspaceDialog } from "../MeetingWorkspaceDialog";
import { MeetingBottomPlayer, type MeetingBottomPlayerHandle } from "../MeetingBottomPlayer";
import type { ChatStreamCallbacks } from "../../surfaces/chatStream";
import type { MeetingMock } from "../../surfaces/meetingModel";

const mockStreamChatTurn = vi.fn();
vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  sessionHistory: vi.fn().mockResolvedValue({ turns: [] }),
}));

const mockListSharedMemberships = vi.fn();
const mockReadAttachedWorkspaces = vi.fn();
const mockReadActiveSet = vi.fn();
const mockCreateSharedWorkspace = vi.fn();
const mockShareEnableWorkspace = vi.fn();
vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn().mockResolvedValue([]),
  listSharedMemberships: (...args: unknown[]) => mockListSharedMemberships(...args),
  readAttachedWorkspaces: (...args: unknown[]) => mockReadAttachedWorkspaces(...args),
  readActiveSet: (...args: unknown[]) => mockReadActiveSet(...args),
  createSharedWorkspace: (...args: unknown[]) => mockCreateSharedWorkspace(...args),
  shareEnableWorkspace: (...args: unknown[]) => mockShareEnableWorkspace(...args),
}));

vi.mock("../../ui-kit/docLinks", () => ({
  useOpenEntity: () => vi.fn(),
  invalidateDocLinkCaches: vi.fn(),
}));

const SAMPLE_MEETING: MeetingMock = {
  id: "69",
  native_id: "abc-defg-hij",
  title: "Sprint Review",
  title_custom: "Sprint Review",
  when: "Dec 7 · 10:00 AM",
  status: "past",
  live_status: "completed",
  platform: "Google Meet",
  participants: [],
  attendees: [],
  mentioned: [],
  actions: [],
  transcript: [],
  insights: [],
};

describe("Đợt 1 P0 regression suite", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/meetings/69");
    HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
      this.removeAttribute("open");
    };
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("P0 #3: MeetingSidePanel renders MCP tool approval card, posts /api/chat/approval, and emits tina:tasks-changed on commit", async () => {
    const tasksChanged = vi.fn();
    window.addEventListener("tina:tasks-changed", tasksChanged);

    let capturedCallbacks: ChatStreamCallbacks | null = null;
    let finishStream: (() => void) | null = null;
    mockStreamChatTurn.mockImplementationOnce((_req: unknown, callbacks: ChatStreamCallbacks) => {
      capturedCallbacks = callbacks;
      return new Promise((resolve) => {
        finishStream = () => resolve({ terminal: true, aborted: false, sawVisibleOutput: true, lastHttpStatus: 200 });
      });
    });

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
    globalThis.fetch = fetchMock as typeof fetch;

    try {
      render(
        <MeetingSidePanel
          meetingId="69"
          meeting={SAMPLE_MEETING}
          meetings={[SAMPLE_MEETING]}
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
          trackerFilter=""
          onClearSpeaker={() => undefined}
          onClearTracker={() => undefined}
          playableSegmentIds={new Set()}
          activeSegmentId={null}
          pendingPrompt={null}
          onConsumePendingPrompt={() => undefined}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: "What were the main topics?" }));
      await waitFor(() => expect(capturedCallbacks).not.toBeNull());

      act(() => {
        capturedCallbacks!.onApprovalRequest?.({
          type: "tool-approval-request",
          approval_id: "appr-1",
          turn_id: "t-1",
          tool: "send_followup_email",
          server: "gmail",
          title: "Send follow-up email",
          description: "Send recap to team",
          message: "Approve sending follow-up email?",
          expires_at: Math.floor(Date.now() / 1000) + 120,
          parameters: [{ name: "to", display_name: "To", value: "team@acme.test" }],
        });
      });

      const approveBtn = await screen.findByRole("button", { name: /Approve/i });
      fireEvent.click(approveBtn);

      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/chat/approval",
          expect.objectContaining({
            method: "POST",
            body: expect.stringContaining('"approval_id":"appr-1"'),
          }),
        );
      });

      act(() => {
        capturedCallbacks!.onApprovalResolved?.({
          type: "tool-approval-resolved",
          approval_id: "appr-1",
          turn_id: "t-1",
          outcome: "approved",
        });
        capturedCallbacks!.onCommit?.("sha-123");
        capturedCallbacks!.onReply?.("Done, sent the follow-up.");
        finishStream?.();
      });

      await waitFor(() => expect(tasksChanged).toHaveBeenCalledTimes(1));
      expect(await screen.findByText("Done, sent the follow-up.")).toBeTruthy();
    } finally {
      window.removeEventListener("tina:tasks-changed", tasksChanged);
    }
  });

  it("P0 #6: CitedSourceDialog redacts pre-refresh quote when backend revokes access to a cited source", async () => {
    const answerId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    window.history.replaceState({}, "", `/meetings/69?answer=${answerId}`);
    const secretQuote = "CONFIDENTIAL QUOTE FROM REVOKED MEETING";

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/workspace/meeting-knowledge/69") {
        return new Response(
          JSON.stringify({
            documents: [],
            segment_count: 2,
            facts: [],
            answers: [
              {
                id: answerId,
                question: "What was discussed?",
                claims: [{ text: "Secret budget discussed.", source_ids: ["s0"] }],
                sources: [
                  {
                    id: "s0",
                    kind: "transcript",
                    quote: secretQuote,
                    speaker_name: "Alice",
                    start_ms: 5000,
                    segment_id: "seg-1",
                    audio_available: true,
                  },
                ],
                stale: false,
                coverage: { bounded: false, selected: 1, available: 1 },
                saved_path: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === `/api/workspace/meeting-knowledge/69/answers/${answerId}`) {
        // Inspection refresh returns redacted/revoked empty sources — dialog must NOT keep showing secretQuote.
        return new Response(
          JSON.stringify({
            id: answerId,
            question: "What was discussed?",
            claims: [],
            sources: [],
            stale: true,
            coverage: { bounded: false, selected: 0, available: 0 },
            saved_path: null,
          }),
          { status: 200 },
        );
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
        trackerFilter=""
        onClearSpeaker={() => undefined}
        onClearTracker={() => undefined}
        playableSegmentIds={new Set()}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => undefined}
      />,
    );

    const citeChip = await screen.findByRole("button", { name: /Inspect source|Alice|\[1\]/i });
    fireEvent.click(citeChip);

    await waitFor(() => {
      expect(screen.getByText(/no longer available because access/i)).toBeTruthy();
    });
    expect(screen.queryByText(secretQuote)).toBeNull();
  });

  it("P0 #9: MeetingWorkspaceDialog surfaces loadError on total API failure and preserves newly created workspace against late initial load", async () => {
    // 1. All loaders fail -> loadError alert must render (previously dead catch).
    mockListSharedMemberships.mockRejectedValueOnce(new Error("Gateway 503"));
    mockReadAttachedWorkspaces.mockRejectedValueOnce(new Error("Gateway 503"));
    mockReadActiveSet.mockRejectedValueOnce(new Error("Gateway 503"));

    const first = render(
      <MeetingWorkspaceDialog meeting={SAMPLE_MEETING} onClose={vi.fn()} onSaved={vi.fn()} />,
    );
    expect(await screen.findByRole("alert")).toBeTruthy();
    first.unmount();

    // 2. User creates "+ New workspace" while initial workspace list is still pending -> late resolution must NOT erase it.
    let resolveMemberships!: (val: unknown) => void;
    mockListSharedMemberships.mockReturnValueOnce(new Promise((r) => { resolveMemberships = r; }));
    mockReadAttachedWorkspaces.mockResolvedValueOnce({ active: null, slots: {} });
    mockReadActiveSet.mockResolvedValueOnce({ subject: "2", active: [] });
    mockCreateSharedWorkspace.mockResolvedValueOnce({ workspace_id: "ws-fresh-1", name: "Fresh Team" });

    render(
      <MeetingWorkspaceDialog meeting={SAMPLE_MEETING} onClose={vi.fn()} onSaved={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: /\+ New workspace/i }));
    fireEvent.change(screen.getByLabelText("New workspace name"), { target: { value: "Fresh Team" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => {
      expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("shared:ws-fresh-1");
    });

    // Now the initial load resolves with a different workspace — "ws-fresh-1" must still exist and remain selected!
    act(() => {
      resolveMemberships([{ workspace_id: "ws-existing", role: "owner" }]);
    });
    await waitFor(() => {
      expect(screen.getByRole("option", { name: "ws-existing" })).toBeTruthy();
    });
    expect(screen.getByRole("option", { name: "Fresh Team" })).toBeTruthy();
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe("shared:ws-fresh-1");
  });

  it("P0 #10: MeetingBottomPlayer seeks into fragment 1 when fragment 0 has duration 0 and ignores AbortError from play()", async () => {
    const abortErr = new DOMException("The play() request was interrupted", "AbortError");
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, "play").mockRejectedValue(abortErr);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    const loadSpy = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined);

    const positions: Array<{ fragmentIndex: number; secondsInFragment: number }> = [];
    const ref = createRef<MeetingBottomPlayerHandle>();
    try {
      const { container } = render(
        <MeetingBottomPlayer
          ref={ref}
          fragments={[
            { src: "/api/recordings/1/media/part0.webm", duration: 0 },
            { src: "/api/recordings/2/media/part1.webm", duration: 120 },
          ]}
          audioLoading={false}
          audioMessage=""
          isLive={false}
          fallbackDurationSec={120}
          copiedTranscript={false}
          onCopyTranscript={vi.fn()}
          onPositionChange={(p) => positions.push({ fragmentIndex: p.fragmentIndex, secondsInFragment: p.secondsInFragment })}
        />,
      );

      // Seek to 45s: previously fragment 0 (duration 0) substituted totalDuration=120 and hijacked all seeks!
      act(() => {
        ref.current?.seekVirtual?.(45, true);
      });
      expect(positions[positions.length - 1]).toEqual({ fragmentIndex: 1, secondsInFragment: 45 });

      // Simulate fragment 1 metadata loading -> triggers playElement which rejects with AbortError.
      const audioEl = container.querySelector("audio") as HTMLAudioElement;
      Object.defineProperty(audioEl, "duration", { configurable: true, value: 120 });
      fireEvent.loadedMetadata(audioEl);
      await waitFor(() => expect(playSpy).toHaveBeenCalled());
      expect(screen.queryByText(/Audio playback was blocked or unavailable/i)).toBeNull();
    } finally {
      playSpy.mockRestore();
      pauseSpy.mockRestore();
      loadSpy.mockRestore();
    }
  });
});
