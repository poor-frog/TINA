import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { SelectionActionsToolbar, formatSelectionQuote } from "../SelectionActionsToolbar";
import { LucianToolApprovalCard } from "../lucian/LucianToolApprovalCard";
import { RoutineCreateDialog } from "../RoutineCreateDialog";

const mockCreateWorkspaceRoutine = vi.fn();

vi.mock("../../surfaces/routinesApi", () => ({
  ROUTINES_CHANGED_EVENT: "tina:routines-changed",
  createWorkspaceRoutine: (...args: unknown[]) => mockCreateWorkspaceRoutine(...args),
}));

function SelectionHarness({
  onAsk,
  onTask,
}: {
  onAsk: (text: string) => void;
  onTask: (text: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  return (
    <div>
      <div ref={containerRef}>
        <div className="tina-web-agent-prose">
          <p data-testid="prose-para">Q4 enterprise rollout must finish security review before Friday.</p>
        </div>
        <div data-testid="outside-prose">Header metadata outside prose</div>
        <textarea aria-label="Draft box" defaultValue="Typing in composer" />
      </div>
      <SelectionActionsToolbar
        containerRef={containerRef}
        onAskSelection={onAsk}
        onCreateTaskFromSelection={onTask}
      />
    </div>
  );
}

describe("Beautiful UI Chat Agent components (#1 Selection Actions, #4 Approval + Expired, #5 Automation Sentence)", () => {
  beforeEach(() => {
    mockCreateWorkspaceRoutine.mockReset().mockResolvedValue({
      id: "routine-1",
      path: "routines/weekly.md",
      scheduled: true,
    });
    if (!HTMLDialogElement.prototype.showModal) {
      HTMLDialogElement.prototype.showModal = function showModal() {
        this.setAttribute("open", "");
      };
    }
    if (!HTMLDialogElement.prototype.close) {
      HTMLDialogElement.prototype.close = function close() {
        this.removeAttribute("open");
      };
    }
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("shows SelectionActionsToolbar on prose highlights and dispatches Ask Tina, Create task, and Copy", async () => {
    expect(formatSelectionQuote("Line one\nLine two")).toBe("> Line one\n> Line two");

    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });

    const onAsk = vi.fn();
    const onTask = vi.fn();
    render(<SelectionHarness onAsk={onAsk} onTask={onTask} />);

    const para = screen.getByTestId("prose-para");
    const textNode = para.firstChild!;
    const mockRange = {
      getBoundingClientRect: () =>
        ({
          left: 200,
          top: 140,
          right: 420,
          bottom: 162,
          width: 220,
          height: 22,
          x: 200,
          y: 140,
          toJSON: () => ({}),
        }) as DOMRect,
    };

    const removeAllRanges = vi.fn();
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: textNode,
      focusNode: textNode,
      toString: () => "finish security review before Friday",
      getRangeAt: () => mockRange as unknown as Range,
      removeAllRanges,
    } as unknown as Selection);

    fireEvent(document, new Event("selectionchange"));
    const toolbar = await screen.findByTestId("selection-actions-toolbar");
    expect(toolbar).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Ask Tina" }));
    expect(onAsk).toHaveBeenCalledWith("finish security review before Friday");
    expect(removeAllRanges).toHaveBeenCalled();

    // Re-open for Create task
    fireEvent(document, new Event("selectionchange"));
    await screen.findByTestId("selection-actions-toolbar");
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    expect(onTask).toHaveBeenCalledWith("finish security review before Friday");

    // Re-open for Copy
    fireEvent(document, new Event("selectionchange"));
    await screen.findByTestId("selection-actions-toolbar");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("finish security review before Friday"));

    // Selection outside `.tina-web-agent-prose` does NOT open toolbar
    const outsideNode = screen.getByTestId("outside-prose").firstChild!;
    vi.spyOn(window, "getSelection").mockReturnValue({
      isCollapsed: false,
      rangeCount: 1,
      anchorNode: outsideNode,
      focusNode: outsideNode,
      toString: () => "Header metadata",
      getRangeAt: () => mockRange as unknown as Range,
      removeAllRanges,
    } as unknown as Selection);
    fireEvent(document, new Event("selectionchange"));
    await act(async () => {
      await new Promise((r) => window.requestAnimationFrame(() => r(undefined)));
    });
    expect(screen.queryByTestId("selection-actions-toolbar")).toBeNull();
  });

  it("renders risk badges & keyboard shortcuts on Approval Card and dedicated Expired Approval card with Re-run", () => {
    const decisions: Array<[string, unknown]> = [];
    const baseApproval = {
      type: "tool-approval-request" as const,
      approval_id: "appr-1",
      turn_id: "turn-1",
      server: "tina-workspace",
      tool: "create_task",
      title: "Create Q4 security task",
      description: "Adds a tracked task to your private workspace.",
      message: "Create task 'Finish Q4 security review' due Friday?",
      parameters: [{ name: "priority", display_name: "Priority", value: "high" }],
      expires_at: Date.now() + 60_000,
      status: "pending" as const,
    };

    const { rerender } = render(
      <div>
        <textarea aria-label="Chat input" />
        <LucianToolApprovalCard
          approval={baseApproval}
          onDecision={(id, d) => decisions.push([id, d])}
        />
      </div>,
    );

    expect(screen.getByText("Write action")).toBeTruthy();
    expect(screen.queryByText("$")).toBeNull();

    // Pressing Enter while focused inside textarea MUST NOT approve the card
    const input = screen.getByLabelText("Chat input");
    input.focus();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(decisions).toEqual([]);

    // Pressing Enter with body focus approves once; Escape denies
    input.blur();
    fireEvent.keyDown(document, { key: "Enter" });
    expect(decisions).toEqual([["appr-1", "approve"]]);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(decisions).toEqual([
      ["appr-1", "approve"],
      ["appr-1", "deny"],
    ]);

    // Expired state renders dedicated Expired Approval card with one-click Re-run
    const onRetry = vi.fn();
    rerender(
      <LucianToolApprovalCard
        approval={{ ...baseApproval, status: "expired" }}
        onDecision={(id, d) => decisions.push([id, d])}
        onRetry={onRetry}
      />,
    );
    expect(screen.getByTestId("expired-approval-card")).toBeTruthy();
    expect(screen.getByText("Expired")).toBeTruthy();
    expect(screen.getByText("Approval expired; the tool was not called")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Re-run" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("builds a routine via Automation Sentence inline selects and submits normalized cron + timezone", async () => {
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<RoutineCreateDialog onClose={onClose} onSaved={onSaved} />);

    expect(screen.getByTestId("automation-sentence")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Automation cadence"), { target: { value: "0 9 * * 1" } });
    fireEvent.change(screen.getByLabelText("Automation action"), { target: { value: "meetings-tasks" } });
    fireEvent.change(screen.getByLabelText("Automation timezone"), { target: { value: "Asia/Tokyo" } });

    expect((screen.getByLabelText("Routine name") as HTMLInputElement).value).toBe("Weekly meetings & tasks brief");
    expect((screen.getByLabelText("Cron schedule") as HTMLInputElement).value).toBe("0 9 * * 1");
    expect((screen.getByLabelText("IANA time zone") as HTMLInputElement).value).toBe("Asia/Tokyo");

    fireEvent.click(screen.getByRole("button", { name: "Save and enable" }));
    await waitFor(() => expect(mockCreateWorkspaceRoutine).toHaveBeenCalledTimes(1));
    expect(mockCreateWorkspaceRoutine).toHaveBeenCalledWith({
      name: "Weekly meetings & tasks brief",
      cron: "0 9 * * 1",
      timezone: "Asia/Tokyo",
      prompt: expect.stringContaining("overdue or high-priority open tasks"),
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});
