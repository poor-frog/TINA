import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { useResumableChatStream, type ResumableChatMessage } from "../useResumableChatStream";
import { useMeetingBriefPolling } from "../useMeetingBriefPolling";
import { briefNotePath } from "../../surfaces/briefNote";
import { MeetingDetailView } from "../MeetingDetailView";
import type { MeetingMock } from "../../surfaces/meetingModel";

const {
  mockStreamChatTurn,
  mockSessionHistory,
  mockListWorkspaceTree,
  mockReadActiveSet,
  mockReadWorkspaceFile,
} = vi.hoisted(() => ({
  mockStreamChatTurn: vi.fn(),
  mockSessionHistory: vi.fn(),
  mockListWorkspaceTree: vi.fn(),
  mockReadActiveSet: vi.fn(),
  mockReadWorkspaceFile: vi.fn(),
}));

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: mockStreamChatTurn,
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  sessionHistory: mockSessionHistory,
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: mockListWorkspaceTree,
  readActiveSet: mockReadActiveSet,
  readWorkspaceFile: mockReadWorkspaceFile,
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
  title: "Đợt 3 Refactor Sync",
  when: "Today",
  status: "past",
  live_status: "completed",
  platform: "Google Meet",
  summary: "Refactored architecture.",
  participants: [{ name: "Alice", role: "Host", initials: "AL" }],
  mentioned: [],
  actions: [],
  transcript: [],
  insights: [],
};

describe("Đợt 3 architectural refactor regression suite", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.replaceState({}, "", "/meetings/69");
    mockSessionHistory.mockResolvedValue({ turns: [] });
    mockListWorkspaceTree.mockResolvedValue([]);
    mockReadActiveSet.mockResolvedValue({ subject: "u", active: [] });
    mockReadWorkspaceFile.mockResolvedValue("");
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("useResumableChatStream preserves resumeStartedAt, updates persistedTurnCountRef only on success, and keeps inflight turn on unmount abort", async () => {
    const writtenSnapshots: Array<unknown> = [];
    const writeInflight = vi.fn((_scope: string, snapshot: unknown) => {
      writtenSnapshots.push(snapshot);
    });

    // 1. Successful resumed turn preserves resumeStartedAt and increments persistedTurnCountRef by +2
    mockStreamChatTurn.mockImplementationOnce(async (_req, cb) => {
      cb.onTurnStart?.("turn-1");
      cb.onDelta?.("Hello ");
      cb.onReply?.("Hello world");
      return { aborted: false, terminal: true, sawVisibleOutput: true };
    });

    const { result } = renderHook(() => {
      const [messages, setMessages] = useState<ResumableChatMessage[]>([
        { id: "u1", role: "user", text: "Hi" },
        { id: "a1", role: "agent", text: "", ops: [], approvals: [] },
      ]);
      const messagesRef = useRef(messages);
      messagesRef.current = messages;
      const stream = useResumableChatStream({ setMessages, messagesRef, writeInflight });
      return { messages, stream };
    });

    await act(async () => {
      await result.current.stream.runStream({
        scopeKey: "test-scope",
        session: "sess-1",
        agentId: "a1",
        prompt: "Hi",
        displayPrompt: "Hi",
        active: undefined,
        priorTurnCount: 4,
        resumeTurnId: "turn-1",
        resumeStartedAt: 1700000000000,
      });
    });

    expect(result.current.messages[1].text).toBe("Hello world");
    expect(result.current.stream.persistedTurnCountRef.current).toBe(6);
    expect((writtenSnapshots[0] as { startedAt?: number }).startedAt).toBe(1700000000000);

    // 2. Failed turn (onError) must NOT inflate persistedTurnCountRef
    mockStreamChatTurn.mockImplementationOnce(async (_req, cb) => {
      cb.onError?.("Upstream 502");
      return { aborted: false, terminal: true, sawVisibleOutput: false };
    });

    await act(async () => {
      await result.current.stream.runStream({
        scopeKey: "test-scope",
        session: "sess-1",
        agentId: "a1",
        prompt: "Fail",
        displayPrompt: "Fail",
        active: undefined,
        priorTurnCount: 6,
      });
    });
    expect(result.current.stream.persistedTurnCountRef.current).toBe(6);

    // 3. abortPreservingInflight aborts signal WITHOUT wiping written inflight snapshot
    let observedSignal: AbortSignal | undefined;
    mockStreamChatTurn.mockImplementationOnce((_req, cb, opts) => {
      observedSignal = opts?.signal;
      cb.onTurnStart?.("turn-inflight");
      return new Promise((resolve) => {
        opts?.signal?.addEventListener("abort", () => resolve({ aborted: true, terminal: false, sawVisibleOutput: false }));
      });
    });

    writeInflight.mockClear();
    let runPromise!: Promise<void>;
    act(() => {
      runPromise = result.current.stream.runStream({
        scopeKey: "test-scope",
        session: "sess-1",
        agentId: "a1",
        prompt: "Long",
        displayPrompt: "Long",
        active: undefined,
        priorTurnCount: 6,
      });
    });
    await waitFor(() => expect(observedSignal).toBeDefined());
    act(() => {
      result.current.stream.abortPreservingInflight();
    });
    await act(async () => {
      await runPromise;
    });
    expect(observedSignal!.aborted).toBe(true);
    // Final write should NOT be null (inflight preserved for F5 / tab-switch resume!)
    expect(writeInflight).not.toHaveBeenCalledWith("test-scope", null);
  });

  it("useMeetingBriefPolling keeps slow in-flight S3 fetch alive and queues one follow-up when scheduleBriefRefresh fires", async () => {
    const briefPath = briefNotePath({ meetingId: "69" });
    let resolveFirstTree!: (files: string[]) => void;
    let callCount = 0;
    mockListWorkspaceTree.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return new Promise<string[]>((resolve) => {
          resolveFirstTree = resolve;
        });
      }
      return Promise.resolve([briefPath]);
    });
    mockReadWorkspaceFile.mockResolvedValue("# Brief\n## Objective\nAlign launch.");

    const { result } = renderHook(() =>
      useMeetingBriefPolling({
        meetingId: "69",
        workspaceId: "ws-team",
        headline: "Launch Sync",
        readOnly: false,
        meetingsOnly: false,
      }),
    );

    await waitFor(() => expect(callCount).toBe(1));

    // Trigger scheduleBriefRefresh while first S3 tree fetch is still pending -> must NOT start a competing 2nd call yet
    act(() => {
      result.current.scheduleBriefRefresh(true);
    });
    expect(callCount).toBe(1);

    // Resolve first slow fetch -> queued single follow-up fires immediately and resolves brief cleanly
    act(() => {
      resolveFirstTree([briefPath]);
    });
    await waitFor(() => expect(result.current.sharedBriefState).toBe("ready"));
    await waitFor(() => expect(callCount).toBe(2));
    expect(result.current.sharedBrief?.path).toBe(briefPath);
  });

  it("MeetingActionItemsSection preserves MeetingFactReviewsCard edit drafts when switching Notes <-> Action Items tabs", async () => {
    let factsFetchCount = 0;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/workspace/meeting-knowledge/69?facts_only=true") {
        factsFetchCount++;
        return new Response(
          JSON.stringify({
            facts: [
              {
                fact: { id: "fact-1", type: "action_item", text: "Prepare launch checklist", evidence: [] },
                fingerprint: "fp-1",
                stale: false,
                review: null,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url === "/api/workspace/meeting-knowledge/69") {
        return new Response(JSON.stringify({ documents: [], answers: [], segment_count: 1, facts: [] }), { status: 200 });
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

    // Expand Decisions & tasks on Notes tab and start typing an edit draft
    fireEvent.click(await screen.findByRole("button", { name: /Decisions & tasks/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Edit & source/i }));
    const editor = screen.getByLabelText("Edit extracted item") as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: "In-progress edited task draft" } });
    expect(factsFetchCount).toBe(1);

    // Switch to Action Items tab -> MeetingFactReviewsCard MUST stay mounted, preserving the edit draft with 0 refetch!
    fireEvent.click(screen.getByRole("tab", { name: /Action Items/i }));
    const editorOnTasks = screen.getByLabelText("Edit extracted item") as HTMLTextAreaElement;
    expect(editorOnTasks.value).toBe("In-progress edited task draft");
    expect(factsFetchCount).toBe(1);

    // Switch back to Notes tab -> draft STILL preserved!
    fireEvent.click(screen.getByRole("tab", { name: /^Notes$/i }));
    expect((screen.getByLabelText("Edit extracted item") as HTMLTextAreaElement).value).toBe(
      "In-progress edited task draft",
    );
  });
});
