import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Markdown } from "../../ui-kit/Markdown";
import { OPEN_MEETING_EVENT } from "../../canvas/actions";
import { AskTinaView } from "../AskTinaView";
import { BriefAssistantRail } from "../BriefAssistantRail";
import { KnowledgeCopilotDrawer } from "../KnowledgeCopilotDrawer";
import { MeetingSidePanel } from "../MeetingSidePanel";
import { AgentActivitySteps } from "../AgentActivitySteps";
import { WorkspaceCommitCard, parseUnifiedDiff } from "../WorkspaceCommitCard";
import { LucianThinkingText } from "../lucian/LucianThinkingText";
import type { ChatStreamCallbacks } from "../../surfaces/chatStream";

const mockStreamChatTurn = vi.fn();
const mockStartStreamingDictation = vi.fn();
const mockReadWorkspaceGitDiff = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../ui-kit/micDictation", () => ({
  startStreamingDictation: (...args: unknown[]) => mockStartStreamingDictation(...args),
}));

vi.mock("../../surfaces/sessionsApi", () => ({
  listSessions: vi.fn(async () => []),
  sessionHistory: vi.fn(async () => ({ turns: [] })),
  deleteSession: vi.fn(async () => undefined),
}));

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn(async () => []),
  readActiveSet: vi.fn(async () => ({ subject: "u1", active: [] })),
  readWorkspaceGit: vi.fn(async () => ({ ok: true, commits: [] })),
  readWorkspaceGitDiff: (...args: unknown[]) => mockReadWorkspaceGitDiff(...args),
  saveWorkspaceDocument: vi.fn(async () => ({ path: "notes/saved.md" })),
  uploadWorkspaceFiles: vi.fn(async () => []),
}));

vi.mock("../../surfaces/routinesApi", () => ({
  listRoutines: vi.fn(async () => []),
  setRoutineEnabled: vi.fn(async () => undefined),
  deleteRoutine: vi.fn(async () => undefined),
  saveRoutine: vi.fn(async () => undefined),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mockStreamChatTurn.mockReset();
  mockStartStreamingDictation.mockReset();
  mockReadWorkspaceGitDiff.mockReset();
  window.sessionStorage.clear();
});

describe("Agent response UI/UX polish — Package 1 + Package 2", () => {
  it("keeps partial text and shows Response stopped banner with Continue + Retry when stopped mid-stream", async () => {
    let callCount = 0;
    mockStreamChatTurn.mockImplementation(
      (
        req: { prompt?: string },
        cb: ChatStreamCallbacks,
        opts?: { signal?: AbortSignal },
      ) => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            cb.onStatus?.("working");
            cb.onDelta("Here is the first part of the analysis");
            opts?.signal?.addEventListener(
              "abort",
              () => resolve({ sawVisibleOutput: true, terminal: false, aborted: true }),
              { once: true },
            );
          });
        }
        cb.onDelta(`Continued: ${req.prompt ?? ""}`);
        return Promise.resolve({ sawVisibleOutput: true, terminal: true, aborted: false });
      },
    );

    render(
      <AskTinaView
        meetings={[]}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
        isActive
      />,
    );
    const input = screen.getByRole("combobox", { name: "Message Ask Tina" });
    fireEvent.change(input, { target: { value: "Analyze Q4 roadmap" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText(/Here is the first part of the analysis/)).toBeTruthy();

    const stopBtn = await screen.findByRole("button", { name: "Stop" });
    fireEvent.click(stopBtn);

    const banner = await screen.findByTestId("response-stopped-banner");
    expect(banner.textContent).toContain("Response stopped.");
    const continueBtn = screen.getByRole("button", { name: "Continue" });
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();

    fireEvent.click(continueBtn);
    await waitFor(() => expect(callCount).toBe(2));
    expect(await screen.findByText(/^Continued:/)).toBeTruthy();
  });

  it("merges inline SourcesBar onto action bar, dedupes Share into More menu, omits model badge beside Tina, and keeps grounding left-aligned", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    Object.defineProperty(navigator, "share", {
      value: undefined,
      configurable: true,
    });

    mockStreamChatTurn.mockImplementation((_req: unknown, cb: ChatStreamCallbacks) => {
      cb.onMeetingGrounding?.({
        meetingId: "98",
        title: "Weekly Sync",
        source: "processed",
      });
      cb.onDelta("Checked Strands changelog [1].");
      cb.onMeta?.({
        model: "gemini-3.1-flash-lite",
        provider: "gemini",
        sources: [
          {
            url: "https://strandsagents.com/changelog",
            title: "Changelog | Strands Agents",
            host: "strandsagents.com",
          },
        ],
      });
      return Promise.resolve({ sawVisibleOutput: true, terminal: true, aborted: false });
    });

    const { container } = render(
      <AskTinaView
        meetings={[]}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
        isActive
      />,
    );
    const input = screen.getByRole("combobox", { name: "Message Ask Tina" });
    fireEvent.change(input, { target: { value: "Check Strands" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    const sourcesTrigger = await screen.findByTestId("sources-bar");
    expect(sourcesTrigger.closest(".tina-web-agent-prose")).toBeNull();
    expect(sourcesTrigger.closest('[role="group"][aria-label="Response actions"]')).not.toBeNull();
    expect(container.querySelector(".tina-web-agent-prose")?.textContent).toContain("Checked Strands changelog");

    // Clicking the inline sources pill expands the drawer underneath
    expect(sourcesTrigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(sourcesTrigger);
    expect(sourcesTrigger.getAttribute("aria-expanded")).toBe("true");
    const drawer = screen.getByTestId("sources-bar-drawer");
    expect(drawer.textContent).toContain("Changelog | Strands Agents");

    // Model pill beside Tina is intentionally omitted to keep the reply header clean
    expect(screen.queryByTestId("agent-model-badge")).toBeNull();

    // Share is deduplicated out of the primary bar when navigator.share is absent, and lives inside More menu
    expect(screen.queryByRole("button", { name: "Share response" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "More response actions" }));
    const shareMenuItem = await screen.findByRole("menuitem", { name: "Share response" });
    fireEvent.click(shareMenuItem);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Checked Strands changelog [1]."));

    // Grounding row stays inside agent content
    const groundingRow = screen.getByLabelText("Meeting evidence");
    expect(groundingRow.parentElement?.classList.contains("tina-web-agent-content")).toBe(true);
    expect(groundingRow.textContent).toContain("Grounded on meeting: Weekly Sync");
  });

  it("unifies ExecutionPlanCard and supporting AgentActivitySteps into a single Claude-style collapsible block", async () => {
    mockStreamChatTurn.mockImplementation((_req: unknown, cb: ChatStreamCallbacks) => {
      cb.onToolCall?.({ callId: "s1", tool: "search_workspace", args: { query: "Q4 pricing" } });
      cb.onToolResult?.({ callId: "s1", ok: true, summary: "Found 2 notes" });
      cb.onDelta("Summary of Q4 pricing research.");
      return Promise.resolve({ sawVisibleOutput: true, terminal: true, aborted: false });
    });

    render(
      <AskTinaView
        meetings={[]}
        initialPrompt={null}
        onConsumeInitialPrompt={() => undefined}
        isActive
      />,
    );
    const input = screen.getByRole("combobox", { name: "Message Ask Tina" });
    fireEvent.change(input, { target: { value: "/research Q4 pricing" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    expect(await screen.findByText(/Summary of Q4 pricing research\./)).toBeTruthy();
    const planCard = screen.getByTestId("execution-plan-card");
    const planOrb = screen.getByTestId("plan-thinking-orb");
    expect(planOrb.tagName).toBe("CANVAS");
    expect(planOrb.getAttribute("data-orb-state")).toBe("breathing");
    expect(planOrb.getAttribute("data-paused")).toBe("true");
    // Once the turn finishes, the single plan auto-collapses with NO second AgentActivitySteps block below it
    await waitFor(() => expect(planCard.getAttribute("data-compact-done")).toBe("true"));
    expect(screen.queryByTestId("agent-activity-steps")).toBeNull();

    // Expanding the single plan reveals nested supporting tool steps inside the same block
    fireEvent.click(screen.getByRole("button", { name: /Research plan/i }));
    const nested = screen.getByTestId("plan-nested-activity");
    expect(planCard.contains(nested)).toBe(true);
    expect(screen.getByTestId("agent-activity-steps").getAttribute("data-subtle")).toBe("true");
  });

  it("Batch 1: preserves draft prefix during voice dictation, dismisses session errors, opens grounded meeting, and supports Esc / ArrowUp shortcuts", async () => {
    let dictationCallbacks: { onUpdate: (c: string, p: string) => void } | null = null;
    mockStartStreamingDictation.mockImplementation(
      async (cbs: { onUpdate: (c: string, p: string) => void }) => {
        dictationCallbacks = cbs;
        return {
          stop: async () => "summarize key decisions",
          cancel: () => undefined,
        };
      },
    );

    let turnNum = 0;
    mockStreamChatTurn.mockImplementation(
      (_req: unknown, cb: ChatStreamCallbacks, opts?: { signal?: AbortSignal }) => {
        turnNum += 1;
        if (turnNum === 1) {
          cb.onMeetingGrounding?.({ meetingId: "98", title: "Weekly Sync", source: "processed" });
          cb.onDelta("First reply.");
          return Promise.resolve({ sawVisibleOutput: true, terminal: true, aborted: false });
        }
        return new Promise((resolve) => {
          cb.onDelta("Streaming second reply");
          opts?.signal?.addEventListener(
            "abort",
            () => resolve({ sawVisibleOutput: true, terminal: false, aborted: true }),
            { once: true },
          );
        });
      },
    );

    const openedMeetingIds: string[] = [];
    const onOpenMeeting = (e: Event) => {
      const detail = (e as CustomEvent<{ meetingId?: string }>).detail;
      if (detail?.meetingId) openedMeetingIds.push(detail.meetingId);
    };
    window.addEventListener(OPEN_MEETING_EVENT, onOpenMeeting);

    try {
      render(
        <AskTinaView
          meetings={[]}
          initialPrompt={null}
          onConsumeInitialPrompt={() => undefined}
          isActive
        />,
      );

      const input = screen.getByRole("combobox", { name: "Message Ask Tina" }) as HTMLTextAreaElement;

      // 1. Voice dictation appends to existing draft instead of overwriting
      fireEvent.change(input, { target: { value: "@Weekly Sync" } });
      const micBtn = screen.getByRole("button", { name: /Voice input|Dictate/i });
      fireEvent.click(micBtn);
      await waitFor(() => expect(dictationCallbacks).not.toBeNull());
      dictationCallbacks!.onUpdate("summarize", "key decisions");
      await waitFor(() => expect(input.value).toBe("@Weekly Sync summarize key decisions"));
      fireEvent.click(screen.getByRole("button", { name: /Stop voice|Stop dictation|Stop recording/i }));
      await waitFor(() => expect(input.value).toBe("@Weekly Sync summarize key decisions"));

      // 2. Session error banner can be dismissed via ×
      fireEvent.change(input, { target: { value: "/research" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(await screen.findByTestId("ask-session-error")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss error" }));
      expect(screen.queryByTestId("ask-session-error")).toBeNull();

      // 3. Clickable grounded meeting pill dispatches OPEN_MEETING_EVENT
      fireEvent.change(input, { target: { value: "What did we agree?" } });
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      const groundingBtn = await screen.findByTestId("grounding-meeting-btn");
      fireEvent.click(groundingBtn);
      expect(openedMeetingIds).toEqual(["98"]);

      // 4. ArrowUp on empty composer recalls previous prompt
      expect(input.value).toBe("");
      fireEvent.keyDown(input, { key: "ArrowUp" });
      expect(input.value).toBe("What did we agree?");

      // 5. Escape stops active streaming turn
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(await screen.findByText(/Streaming second reply/)).toBeTruthy();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(await screen.findByTestId("response-stopped-banner")).toBeTruthy();
    } finally {
      window.removeEventListener(OPEN_MEETING_EVENT, onOpenMeeting);
    }
  });

  it("Batch 3: renders monochrome ThinkingOrb loader, clickable Inline Tool Chips, and Visual/Raw Diff Table", async () => {
    // 1. ThinkingOrb loader (auto-maps state from label, defaults to dark theme on TINA)
    const { rerender: rerenderThinking, unmount: unmountThinking } = render(
      <LucianThinkingText label="Thinking…" lines={["Checking workspace"]} />,
    );
    const orb = screen.getByTestId("thinking-orb");
    expect(orb.tagName).toBe("CANVAS");
    expect(orb.getAttribute("data-orb-state")).toBe("solving");
    expect(orb.getAttribute("data-orb-theme")).toBe("dark");
    expect(orb.getAttribute("data-paused")).toBe("false");
    rerenderThinking(<LucianThinkingText label="Searching workspace…" lines={["Checking workspace"]} />);
    expect(orb.getAttribute("data-orb-state")).toBe("searching");
    rerenderThinking(<LucianThinkingText label="Searching workspace…" done lines={["Checking workspace"]} />);
    expect(orb.getAttribute("data-orb-state")).toBe("breathing");
    expect(orb.getAttribute("data-paused")).toBe("true");
    unmountThinking();

    // 2. Inline Tool Chips + monochrome ThinkingOrb live indicator (synced with LucianThinkingText)
    const { rerender: rerenderLiveSteps, unmount: unmountLiveSteps } = render(
      <AgentActivitySteps
        streaming
        hasAnswerText={false}
        toolSteps={[
          {
            callId: "t-live",
            tool: "read_wiki",
            args: { path: "kg/roadmap.md" },
            status: "running",
          },
        ]}
      />,
    );
    const activityOrb = screen.getByTestId("activity-thinking-orb");
    expect(activityOrb.tagName).toBe("CANVAS");
    expect(activityOrb.getAttribute("data-orb-state")).toBe("searching");
    expect(activityOrb.getAttribute("data-orb-theme")).toBe("dark");
    expect(activityOrb.getAttribute("data-paused")).toBe("false");
    rerenderLiveSteps(
      <AgentActivitySteps
        streaming={false}
        hasAnswerText
        toolSteps={[
          {
            callId: "t-live",
            tool: "read_wiki",
            args: { path: "kg/roadmap.md" },
            status: "done",
          },
        ]}
      />,
    );
    expect(activityOrb.getAttribute("data-orb-state")).toBe("breathing");
    expect(activityOrb.getAttribute("data-paused")).toBe("true");
    unmountLiveSteps();

    const { unmount: unmountSteps } = render(
      <AgentActivitySteps
        streaming={false}
        hasAnswerText
        toolSteps={[
          {
            callId: "t1",
            tool: "read_wiki",
            args: { path: "kg/roadmap.md" },
            status: "done",
            summary: "Read Q4 milestone targets",
          },
          {
            callId: "t2",
            tool: "list_tasks",
            status: "done",
            summary: "Found 4 open tasks",
          },
        ]}
      />,
    );
    const chipsBar = screen.getByTestId("agent-tool-chips");
    expect(chipsBar.textContent).toContain("kg/roadmap.md");
    fireEvent.click(screen.getByRole("button", { name: /kg\/roadmap\.md/i }));
    expect(screen.getByTestId("chain-of-thought-panel")).toBeTruthy();
    expect(screen.getByText("Read Q4 milestone targets")).toBeTruthy();
    unmountSteps();

    // 3. Visual Diff Table + Raw toggle in WorkspaceCommitCard
    const sampleDiff = [
      "diff --git a/kg/roadmap.md b/kg/roadmap.md",
      "--- a/kg/roadmap.md",
      "+++ b/kg/roadmap.md",
      "@@ -10,3 +10,3 @@",
      " # Q4 Milestones",
      "-Target: Dec 15",
      "+Target: Dec 20",
      " Owner: Quang",
    ].join("\n");

    const parsed = parseUnifiedDiff(sampleDiff);
    expect(parsed.totalAdded).toBe(1);
    expect(parsed.totalRemoved).toBe(1);
    expect(parsed.files[0]?.rows.some((r) => r.before === "Target: Dec 15" && r.after === "Target: Dec 20")).toBe(true);

    mockReadWorkspaceGitDiff.mockResolvedValue({ diff: sampleDiff });
    render(
      <WorkspaceCommitCard
        commit="abcdef123456"
        toolSteps={[{ callId: "1", tool: "update_wiki", args: { path: "kg/roadmap.md" }, status: "done" }]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Diff" }));
    const diffTable = await screen.findByTestId("commit-diff-table");
    expect(diffTable.textContent).toContain("-Target: Dec 15");
    expect(diffTable.textContent).toContain("+Target: Dec 20");
    expect(screen.getByRole("button", { name: "Visual" }).getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "Raw" }));
    expect(screen.queryByTestId("commit-diff-table")).toBeNull();
    expect(screen.getByTestId("commit-diff-viewer").textContent).toContain("@@ -10,3 +10,3 @@");
  });

  it("supports GFM strikethrough and task checklists while preserving inline code literals", () => {
    const md = [
      "Updated ~~old pricing~~ and ~~**deprecated tier**~~ (`~~not struck~~`).",
      "",
      "- [x] Ship release notes",
      "- [ ] Review Q4 security audit",
    ].join("\n");

    const { container } = render(<Markdown>{md}</Markdown>);
    const dels = container.querySelectorAll("del");
    expect(dels).toHaveLength(2);
    expect(dels[0]?.textContent).toBe("old pricing");
    expect(dels[1]?.querySelector("strong")?.textContent).toBe("deprecated tier");
    expect(container.querySelector("code")?.textContent).toBe("~~not struck~~");

    const doneItem = container.querySelector('[data-task-checked="true"]');
    const openItem = container.querySelector('[data-task-checked="false"]');
    expect(doneItem?.textContent).toBe("Ship release notes");
    expect(openItem?.textContent).toBe("Review Q4 security audit");
    expect(screen.getByRole("img", { name: "Completed task" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "Open task" })).toBeTruthy();
  });

  it("keeps streaming unclosed long CodeBlock expanded with a Writing badge, then collapses after close", () => {
    const longLines = Array.from({ length: 34 }, (_, i) => `const item${i + 1} = ${i + 1};`);
    const openFence = ["```ts", ...longLines].join("\n");
    const closedFence = ["```ts", ...longLines, "```"].join("\n");

    const { rerender } = render(<Markdown streaming>{openFence}</Markdown>);
    expect(screen.getByTestId("code-streaming-badge").textContent).toContain("Writing…");
    expect(screen.queryByRole("button", { name: /Show all 34 lines/i })).toBeNull();
    expect(screen.getByTestId("markdown-code-block").textContent).toContain("const item34 = 34;");

    rerender(<Markdown streaming={false}>{closedFence}</Markdown>);
    expect(screen.queryByTestId("code-streaming-badge")).toBeNull();
    expect(screen.getByRole("button", { name: /Show all 34 lines/i })).toBeTruthy();
  });

  it("renders semantic h1-h4 headings and Markdown tables with Copy Markdown and Copy CSV actions", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const md = [
      "# Main Heading",
      "## Section Heading",
      "### Sub Heading",
      "",
      "| Owner | Task | Notes |",
      "| --- | :---: | ---: |",
      '| Quang | Ship UI | Ready, "v2" |',
      "| Minh | QA | Pending |",
    ].join("\n");

    const { container } = render(<Markdown>{md}</Markdown>);
    expect(container.querySelector('h1[data-md-heading="1"]')?.textContent).toBe("Main Heading");
    expect(container.querySelector('h2[data-md-heading="2"]')?.textContent).toBe("Section Heading");
    expect(container.querySelector('h3[data-md-heading="3"]')?.textContent).toBe("Sub Heading");

    const tableWrap = screen.getByTestId("markdown-table");
    expect(tableWrap.textContent).toContain("2 rows · 3 cols");
    expect(tableWrap.querySelectorAll('th[scope="col"]')).toHaveLength(3);

    fireEvent.click(screen.getByRole("button", { name: "Copy table as CSV" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText).toHaveBeenLastCalledWith(
      'Owner,Task,Notes\nQuang,Ship UI,"Ready, ""v2"""\nMinh,QA,Pending',
    );
    expect(await screen.findByRole("button", { name: "Copied table as CSV" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy table as Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
    expect(writeText).toHaveBeenLastCalledWith(
      '| Owner | Task | Notes |\n| --- | :---: | ---: |\n| Quang | Ship UI | Ready, "v2" |\n| Minh | QA | Pending |',
    );
  });

  it("Batch 4: syncs Response stopped (Continue + Retry) and inline SourcesBar across BriefAssistantRail, KnowledgeCopilotDrawer, and MeetingSidePanel", async () => {
    const sampleSources = [
      { url: "https://strandsagents.com/latest/", title: "Strands Agents Docs", host: "strandsagents.com" },
    ];

    // 1. BriefAssistantRail: partial stopped reply shows banner (Continue + Retry) and inline SourcesBar outside prose
    const onSubmitReply = vi.fn();
    const onRetryPrompt = vi.fn();
    const { unmount: unmountBrief } = render(
      <BriefAssistantRail
        meetingId="m-brief-1"
        workspaceId="seed"
        firstName="Quang"
        headline="Q4 Architecture Sync"
        hasOwnBrief
        hasSharedBrief={false}
        readOnly={false}
        busyAction={false}
        chatBusy={false}
        chatPhase={null}
        messages={[
          { id: "u1", role: "user", text: "Summarize key architecture risks" },
          {
            id: "a1",
            role: "agent",
            text: "Key architecture risk #1: single-region DB failover.",
            sources: sampleSources,
            stopped: true,
          },
        ]}
        draft=""
        onDraftChange={() => undefined}
        onStartPrimaryBrief={() => undefined}
        onResearchAttendees={() => undefined}
        onSuggestAgenda={() => undefined}
        onSubmitReply={onSubmitReply}
        onStop={() => undefined}
        onRetryPrompt={onRetryPrompt}
        onApprovalDecision={() => undefined}
      />,
    );

    expect(screen.getByText(/single-region DB failover/)).toBeTruthy();
    const briefBanner = screen.getByTestId("response-stopped-banner");
    expect(briefBanner.textContent).toContain("Response stopped.");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onSubmitReply).toHaveBeenCalledWith("Continue from where you left off.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryPrompt).toHaveBeenCalledWith("Summarize key architecture risks", undefined);

    const briefSourcesTrigger = screen.getByTestId("sources-bar");
    expect(briefSourcesTrigger.closest('[role="group"][aria-label="Response actions"]')).not.toBeNull();
    expect(briefSourcesTrigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(briefSourcesTrigger);
    expect(briefSourcesTrigger.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("sources-bar-drawer").textContent).toContain("Strands Agents Docs");
    unmountBrief();

    // 2. KnowledgeCopilotDrawer: mid-stream Stop after partial text marks stopped + renders Continue/Retry + inline SourcesBar
    let copilotCalls = 0;
    mockStreamChatTurn.mockImplementation(
      (req: { prompt?: string }, cb: ChatStreamCallbacks, opts?: { signal?: AbortSignal }) => {
        copilotCalls += 1;
        if (copilotCalls === 1) {
          cb.onMeta?.({ sources: sampleSources });
          cb.onDelta("Partial knowledge analysis on Strands");
          return new Promise((resolve) => {
            opts?.signal?.addEventListener(
              "abort",
              () => resolve({ sawVisibleOutput: true, terminal: false, aborted: true }),
              { once: true },
            );
          });
        }
        expect(req.prompt).toContain("Continue from where you left off.");
        cb.onDelta("Continued knowledge analysis.");
        return Promise.resolve({ sawVisibleOutput: true, terminal: true, aborted: false });
      },
    );

    const { unmount: unmountCopilot } = render(
      <KnowledgeCopilotDrawer
        open
        slug="seed"
        workspaceName="Engineering"
        docPath={null}
        isReadOnly={false}
        onClose={() => undefined}
        onWorkspaceMutated={() => undefined}
      />,
    );
    const copilotInput = screen.getByRole("combobox", { name: /Ask Tina/i });
    fireEvent.change(copilotInput, { target: { value: "Review Strands notes" } });
    fireEvent.submit(copilotInput.closest("form")!);

    expect(await screen.findByText(/Partial knowledge analysis on Strands/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /^Stop$/i }));

    const copilotBanner = await screen.findByTestId("response-stopped-banner");
    expect(copilotBanner.textContent).toContain("Response stopped.");
    const copilotSources = screen.getByTestId("sources-bar");
    expect(copilotSources.closest('[role="group"][aria-label="Response actions"]')).not.toBeNull();
    fireEvent.click(copilotSources);
    expect(screen.getByTestId("sources-bar-drawer").textContent).toContain("Strands Agents Docs");

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(copilotCalls).toBe(2));
    expect(await screen.findByText(/Continued knowledge analysis\./)).toBeTruthy();
    unmountCopilot();

    // 3. MeetingSidePanel: mid-stream Stop after partial text shows Continue/Retry + inline SourcesBar outside prose
    let sideCalls = 0;
    mockStreamChatTurn.mockImplementation(
      (req: { prompt?: string }, cb: ChatStreamCallbacks, opts?: { signal?: AbortSignal }) => {
        sideCalls += 1;
        if (sideCalls === 1) {
          cb.onMeta?.({ sources: sampleSources });
          cb.onDelta("Partial meeting recap on action items");
          return new Promise((resolve) => {
            opts?.signal?.addEventListener(
              "abort",
              () => resolve({ sawVisibleOutput: true, terminal: false, aborted: true }),
              { once: true },
            );
          });
        }
        expect(req.prompt).toContain("Continue from where you left off.");
        cb.onDelta("Remaining meeting action items.");
        return Promise.resolve({ sawVisibleOutput: true, terminal: true, aborted: false });
      },
    );

    render(
      <MeetingSidePanel
        meetingId="98"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={() => undefined}
        lines={[]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="bilingual"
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

    const sideInput = screen.getByRole("combobox", { name: /Ask Tina/i });
    fireEvent.change(sideInput, { target: { value: "List decisions from this meeting" } });
    fireEvent.submit(sideInput.closest("form")!);

    expect(await screen.findByText(/Partial meeting recap on action items/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop generating" }));

    const sideBanner = await screen.findByTestId("response-stopped-banner");
    expect(sideBanner.textContent).toContain("Response stopped.");
    const sideSources = screen.getByTestId("sources-bar");
    expect(sideSources.closest('[role="group"][aria-label="Response actions"]')).not.toBeNull();
    fireEvent.click(sideSources);
    expect(screen.getByTestId("sources-bar-drawer").textContent).toContain("Strands Agents Docs");

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(sideCalls).toBe(2));
    expect(await screen.findByText(/Remaining meeting action items\./)).toBeTruthy();
  });

  it("Thinking State Option B: renders Worked for Xs header, embedded WebSearchTrail inside search step with hover domain tooltips & expandable +N more", async () => {
    const sixSources = [
      { url: "https://slack.com/messages", title: "Slack – #team-offsite", host: "slack.com" },
      { url: "https://x.com/lisbonguide", title: "X – @lisbonguide", host: "x.com" },
      { url: "https://www.notion.so/offsite", title: "Notion – Offsite plan", host: "notion.so" },
      { url: "https://en.wikipedia.org/wiki/Lisbon", title: "Wikipedia – Lisbon", host: "en.wikipedia.org" },
      { url: "https://docs.python.org/3/", title: "Python Docs", host: "docs.python.org" },
      { url: "https://strandsagents.com/latest/", title: "Strands Agents", host: "strandsagents.com" },
    ];

    const { rerender } = render(
      <AgentActivitySteps
        streaming
        hasAnswerText={false}
        toolSteps={[
          { callId: "s1", tool: "reach_web_search", args: { query: "team offsite lisbon" }, status: "running" },
        ]}
        sources={sixSources}
      />,
    );

    // While live: expanded timeline embeds WebSearchTrail inside the search step (single unified timeline, not stacked)
    const livePanel = screen.getByTestId("chain-of-thought-panel");
    const liveTrail = screen.getByTestId("web-search-trail");
    expect(livePanel.contains(liveTrail)).toBe(true);
    expect(liveTrail.textContent).toContain("Slack – #team-offsite");
    // Hover tooltip carries compact domain/path
    expect(liveTrail.textContent).toContain("en.wikipedia.org/wiki/Lisbon");
    // Initially caps at 5 visible chips with interactive "+1 more" button
    const moreBtn = screen.getByRole("button", { name: /Show 1 more websites/i });
    expect(moreBtn.textContent).toBe("+1 more");
    expect(liveTrail.textContent).not.toContain("Strands Agents");
    fireEvent.click(moreBtn);
    expect(liveTrail.textContent).toContain("Strands Agents");
    expect(screen.queryByRole("button", { name: /Show 1 more websites/i })).toBeNull();

    // When done with duration: collapses to calm "Worked for 7s" header with settled 3x3 pixel grid
    rerender(
      <AgentActivitySteps
        streaming={false}
        hasAnswerText
        thinkingDurationSec={7}
        toolSteps={[
          { callId: "s1", tool: "reach_web_search", args: { query: "team offsite lisbon" }, status: "done", summary: "Found 6 pages" },
        ]}
        sources={sixSources}
      />,
    );
    const doneTrigger = screen.getByRole("button", { name: /Worked for 7s/i });
    expect(doneTrigger.getAttribute("aria-expanded")).toBe("false");
    const doneOrb = doneTrigger.querySelector<HTMLCanvasElement>('[data-testid="activity-thinking-orb"]');
    expect(doneOrb?.getAttribute("data-orb-state")).toBe("breathing");
    expect(doneOrb?.getAttribute("data-paused")).toBe("true");
    expect(screen.queryByTestId("chain-of-thought-panel")).toBeNull();
    // Collapsed state still surfaces compact trail cleanly below header
    expect(screen.getByTestId("web-search-trail")).toBeTruthy();
  });

  it("renders ChatAmbientGlow on KnowledgeCopilotDrawer, BriefAssistantRail, and MeetingSidePanel Ask tab (omitted from AskTinaView and Transcript tab)", async () => {
    // 1. AskTinaView keeps a clean background (no ambient glow)
    const { unmount: unmountAsk } = render(
      <AskTinaView meetings={[]} initialPrompt={null} onConsumeInitialPrompt={() => undefined} isActive />,
    );
    expect(screen.queryByTestId("chat-ambient-glow")).toBeNull();
    unmountAsk();

    // 2. KnowledgeCopilotDrawer keeps empty drawer glow
    const { unmount: unmountCopilot } = render(
      <KnowledgeCopilotDrawer
        open
        slug="seed"
        workspaceName="Engineering"
        docPath={null}
        isReadOnly={false}
        onClose={() => undefined}
        onWorkspaceMutated={() => undefined}
      />,
    );
    const copilotGlow = screen.getByTestId("chat-ambient-glow");
    expect(copilotGlow.getAttribute("data-variant")).toBe("drawer");
    expect(copilotGlow.getAttribute("data-mode")).toBe("idle");
    unmountCopilot();

    // 3. BriefAssistantRail keeps quiet glow when messages exist + active while chatBusy
    const { unmount: unmountBrief } = render(
      <BriefAssistantRail
        meetingId="m-glow-1"
        workspaceId="seed"
        firstName="Quang"
        headline="Sync"
        hasOwnBrief
        hasSharedBrief={false}
        readOnly={false}
        busyAction={false}
        chatBusy
        chatPhase={null}
        messages={[{ id: "u1", role: "user", text: "Prep brief" }]}
        draft=""
        onDraftChange={() => undefined}
        onStartPrimaryBrief={() => undefined}
        onResearchAttendees={() => undefined}
        onSuggestAgenda={() => undefined}
        onSubmitReply={() => undefined}
        onStop={() => undefined}
        onRetryPrompt={() => undefined}
        onApprovalDecision={() => undefined}
      />,
    );
    const briefGlow = screen.getByTestId("chat-ambient-glow");
    expect(briefGlow.getAttribute("data-variant")).toBe("drawer");
    expect(briefGlow.getAttribute("data-mode")).toBe("quiet");
    expect(briefGlow.getAttribute("data-active")).toBe("true");
    unmountBrief();

    // 4. MeetingSidePanel shows glow on Ask Tina tab and hides on Transcript tab
    const { rerender } = render(
      <MeetingSidePanel
        meetingId="98"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="ask"
        onSideTabChange={() => undefined}
        lines={[]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="bilingual"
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
    expect(screen.getByTestId("chat-ambient-glow").getAttribute("data-variant")).toBe("drawer");
    rerender(
      <MeetingSidePanel
        meetingId="98"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => undefined}
        lines={[]}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="bilingual"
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
    expect(screen.queryByTestId("chat-ambient-glow")).toBeNull();
  });
});
