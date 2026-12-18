/** Tests for shared PinTaskCard + integrations in TasksView (#1 Task Details & Grouped Mode)
 *  and MeetingActionItemsSection (#2 Meeting Action Items). */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import { PinTaskCard } from "../PinTaskCard";
import { MeetingActionItemsSection } from "../MeetingActionItemsSection";
import {
  appendMarkdownSubtaskInContent,
  applyTaskDocumentEdits,
  extractTaskAssignees,
  parseMarkdownSubtasks,
  setAllMarkdownSubtasksInContent,
  stripMarkdownSubtaskLines,
  toggleMarkdownSubtaskInContent,
} from "../tasksViewHelpers";

const mockListWorkspaceTree = vi.fn();
const mockReadWorkspaceFile = vi.fn();
const mockReadWorkspaceDocument = vi.fn();
const mockSaveWorkspaceDocument = vi.fn();
const mockDeleteWorkspaceDocument = vi.fn();
const mockSyncMeetingTasksToWorkspace = vi.fn();
const mockListSharedMemberships = vi.fn();
const mockReadAttachedWorkspaces = vi.fn();
const mockReadActiveSet = vi.fn();

vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: (...args: unknown[]) => mockListWorkspaceTree(...args),
  readWorkspaceFile: (...args: unknown[]) => mockReadWorkspaceFile(...args),
  readWorkspaceDocument: (...args: unknown[]) => mockReadWorkspaceDocument(...args),
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
  deleteWorkspaceDocument: (...args: unknown[]) => mockDeleteWorkspaceDocument(...args),
  syncMeetingTasksToWorkspace: (...args: unknown[]) => mockSyncMeetingTasksToWorkspace(...args),
  listSharedMemberships: (...args: unknown[]) => mockListSharedMemberships(...args),
  readAttachedWorkspaces: (...args: unknown[]) => mockReadAttachedWorkspaces(...args),
  readActiveSet: (...args: unknown[]) => mockReadActiveSet(...args),
}));

import { TasksView } from "../TasksView";

afterEach(() => {
  cleanup();
});

describe("Markdown subtask & assignee pure helpers", () => {
  it("parses GFM subtasks while ignoring fenced code blocks and strips them cleanly", () => {
    const body = [
      "Source: [Weekly Sync](/meetings/42).",
      "",
      "## Subtasks",
      "- [x] Design Tokens",
      "- [ ] Color System",
      "",
      "## Notes",
      "```md",
      "- [ ] Not a real subtask inside code block",
      "```",
      "",
      "Extra context paragraph.",
    ].join("\n");

    const parsed = parseMarkdownSubtasks(body);
    expect(parsed).toHaveLength(2);
    expect(parsed.map((s) => ({ label: s.label, done: s.done }))).toEqual([
      { label: "Design Tokens", done: true },
      { label: "Color System", done: false },
    ]);

    const stripped = stripMarkdownSubtaskLines(body);
    expect(stripped).toContain("Source: [Weekly Sync](/meetings/42).");
    expect(stripped).toContain("Extra context paragraph.");
    expect(stripped).toContain("Not a real subtask inside code block");
    expect(stripped).not.toContain("## Subtasks");
    expect(stripped).not.toContain("Design Tokens");
  });

  it("toggles, bulk-updates, and appends subtasks inside full task documents without breaking frontmatter", () => {
    const doc = [
      "---",
      "id: task/demo",
      "title: Design System",
      "status: open",
      "state: open",
      "priority: high",
      "---",
      "Context note.",
      "",
      "- [x] Design Tokens",
      "- [ ] Documentation",
      "",
    ].join("\n");

    const toggled = toggleMarkdownSubtaskInContent(doc, 1, true);
    expect(toggled).toContain("- [x] Documentation");
    expect(toggled).toContain("title: Design System");

    const reset = setAllMarkdownSubtasksInContent(toggled, false);
    expect(reset).toContain("- [ ] Design Tokens");
    expect(reset).toContain("- [ ] Documentation");

    const appended = appendMarkdownSubtaskInContent(reset, "Ship QA checklist");
    expect(appended).toContain("- [ ] Documentation\n- [ ] Ship QA checklist");

    const urgentPatched = applyTaskDocumentEdits(doc, { title: "Design System", priority: "urgent", state: "in_progress" });
    expect(urgentPatched).toContain("priority: urgent");
    expect(urgentPatched).toContain("status: in_progress");
  });

  it("extracts and deduplicates assignee names cleanly", () => {
    expect(extractTaskAssignees("@Quang Thanh, Lan; quang thanh / Minh")).toEqual([
      "Quang Thanh",
      "Lan",
      "Minh",
    ]);
  });
});

describe("PinTaskCard shared component", () => {
  it("renders connector tree, progress pill, interactive Priority/Status menus, ⋯ menu, and People overflow", () => {
    const onToggle = vi.fn();
    const onPriority = vi.fn();
    const onStatus = vi.fn();
    const onMarkAll = vi.fn();

    render(
      <PinTaskCard
        testId="demo-pin-card"
        title="Design System"
        items={[
          { id: "1", label: "Design Tokens", done: true, onToggle: () => onToggle("1") },
          { id: "2", label: "Color System", done: true, onToggle: () => onToggle("2") },
          { id: "3", label: "Documentation", done: false, onToggle: () => onToggle("3") },
        ]}
        priority={{
          value: "high",
          options: [
            { value: "urgent", label: "Urgent", tone: "red" },
            { value: "high", label: "High", tone: "orange" },
            { value: "low", label: "Low", tone: "gray" },
          ],
          onChange: onPriority,
        }}
        status={{
          value: "in_progress",
          options: [
            { value: "open", label: "Open", tone: "blue" },
            { value: "in_progress", label: "In Progress", tone: "amber" },
            { value: "done", label: "Done", tone: "green" },
          ],
          onChange: onStatus,
        }}
        people={[
          { name: "Chloe" },
          { name: "Anna" },
          { name: "Ramesh" },
          { name: "Quang" },
        ]}
        maxPeople={2}
        menuItems={[
          { id: "all", label: "Mark all complete", onSelect: onMarkAll },
        ]}
      />,
    );

    const card = screen.getByTestId("demo-pin-card");
    const progress = within(card).getByRole("progressbar", { name: "Subtask progress" });
    expect(progress.getAttribute("aria-valuenow")).toBe("67");
    expect(progress.textContent).toContain("2 of 3");
    expect(progress.textContent).toContain("67%");

    // SVG connector tree draws 1 trunk + 2 branches for 3 rows
    const treeSvg = card.querySelector("ul svg");
    expect(treeSvg).toBeTruthy();
    expect(treeSvg?.querySelectorAll("path").length).toBe(3);

    // Toggle subtask
    fireEvent.click(within(card).getByRole("checkbox", { name: "Mark done: Documentation" }));
    expect(onToggle).toHaveBeenCalledWith("3");

    // Open Priority menu, pick Urgent
    fireEvent.click(within(card).getByRole("button", { name: "Priority: High" }));
    fireEvent.click(within(card).getByRole("menuitemradio", { name: "Urgent" }));
    expect(onPriority).toHaveBeenCalledWith("urgent");

    // Open Status menu, close via Escape
    const statusTrigger = within(card).getByRole("button", { name: "Status: In Progress" });
    fireEvent.click(statusTrigger);
    expect(within(card).getByRole("menu", { name: "Status" })).toBeTruthy();
    fireEvent.keyDown(within(card).getByRole("menu", { name: "Status" }), { key: "Escape" });
    expect(within(card).queryByRole("menu", { name: "Status" })).toBeNull();

    // Open ⋯ menu and run action
    fireEvent.click(within(card).getByRole("button", { name: "More options for Design System" }));
    fireEvent.click(within(card).getByRole("menuitem", { name: "Mark all complete" }));
    expect(onMarkAll).toHaveBeenCalledTimes(1);

    // People overflow (+2)
    expect(within(card).getByText("Chloe")).toBeTruthy();
    expect(within(card).getByText("Anna")).toBeTruthy();
    expect(within(card).getByText("+2")).toBeTruthy();
  });
});

describe("TasksView PinTaskCard integration (#1 Task Details & #2 Grouped Cards)", () => {
  const TASK_PATH = "kg/entities/task/meeting-80-design-system.md";
  const TASK_2_PATH = "kg/entities/task/meeting-80-qa-plan.md";

  let docStore: Record<string, string>;

  beforeEach(() => {
    window.history.replaceState(null, "", "/?nav=tasks");
    docStore = {
      [TASK_PATH]: [
        "---",
        "id: task/meeting-80-design-system",
        "type: task",
        'title: "Design System Rollout"',
        "status: open",
        "state: open",
        "priority: high",
        "meeting_id: 80",
        'meeting_title: "Product Weekly"',
        'assignee: "Quang Thanh, Lan"',
        'due: "2026-12-22"',
        "---",
        "Source: [Product Weekly](/meetings/80).",
        "",
        "- [x] Design Tokens",
        "- [ ] Documentation",
        "",
      ].join("\n"),
      [TASK_2_PATH]: [
        "---",
        "id: task/meeting-80-qa-plan",
        "type: task",
        'title: "Verify QA Checklist"',
        "status: open",
        "state: open",
        "priority: medium",
        "meeting_id: 80",
        'meeting_title: "Product Weekly"',
        'assignee: "Minh"',
        "---",
        "Source: [Product Weekly](/meetings/80).",
        "",
      ].join("\n"),
    };

    mockListWorkspaceTree.mockReset().mockResolvedValue([TASK_PATH, TASK_2_PATH]);
    mockReadWorkspaceFile.mockReset().mockImplementation(async (p: string) => docStore[p] ?? null);
    mockReadWorkspaceDocument.mockReset().mockImplementation(async (p: string) => ({
      content: docStore[p] ?? "",
      sha256: `sha-${p}`,
      writable: true,
    }));
    mockSaveWorkspaceDocument.mockReset().mockImplementation(async (req: { path: string; content: string }) => {
      docStore[req.path] = req.content;
      return { sha256: "sha-updated", commit: null, commit_error: null };
    });
    mockDeleteWorkspaceDocument.mockReset().mockResolvedValue({ deleted: TASK_PATH });
    mockSyncMeetingTasksToWorkspace.mockReset().mockResolvedValue({ synced: 0, meetings_checked: 1, created_paths: [] });
    mockListSharedMemberships.mockReset().mockResolvedValue([]);
    mockReadAttachedWorkspaces.mockReset().mockResolvedValue({ active: "seed", slots: {} });
    mockReadActiveSet.mockReset().mockResolvedValue({ subject: "1", active: [] });
  });

  it("supports inline subtask toggling (with auto-Done), inline add subtask, Priority/Status pills, and By meeting group card", async () => {
    render(<TasksView onAskTina={vi.fn()} />);

    const detailCard = await screen.findByTestId("task-detail-pin-card");
    expect(within(detailCard).getByRole("heading", { level: 2, name: "Design System Rollout" })).toBeTruthy();

    // Progress starts at 1 of 2 (50%)
    const progress = within(detailCard).getByRole("progressbar", { name: "Subtask progress" });
    expect(progress.getAttribute("aria-valuenow")).toBe("50");
    expect(progress.textContent).toContain("1 of 2");

    // Assignees rendered as People chips
    expect(within(detailCard).getByText("Quang Thanh")).toBeTruthy();
    expect(within(detailCard).getByText("Lan")).toBeTruthy();

    // Tick the last remaining subtask -> progress hits 100% and status auto-switches to Done
    fireEvent.click(within(detailCard).getByRole("checkbox", { name: 'Mark subtask "Documentation" as done' }));
    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: TASK_PATH,
          content: expect.stringMatching(/- \[x\] Documentation[\s\S]*/),
        }),
      ),
    );
    await waitFor(() => {
      expect(within(detailCard).getByRole("progressbar", { name: "Subtask progress" }).getAttribute("aria-valuenow")).toBe("100");
      expect(within(detailCard).getByRole("button", { name: "Status: Done" })).toBeTruthy();
    });

    // Add a new subtask inline -> appends checkbox and reopens status to In Progress
    fireEvent.change(within(detailCard).getByLabelText("Add subtask"), { target: { value: "Publish release notes" } });
    fireEvent.click(within(detailCard).getByRole("button", { name: "Add" }));
    expect(await within(detailCard).findByText("Publish release notes")).toBeTruthy();
    await waitFor(() => {
      expect(within(detailCard).getByRole("button", { name: "Status: In Progress" })).toBeTruthy();
    });

    // Inline Priority pill updates YAML frontmatter directly without opening Edit form
    fireEvent.click(within(detailCard).getByRole("button", { name: "Priority: High" }));
    fireEvent.click(within(detailCard).getByRole("menuitemradio", { name: "Urgent" }));
    await waitFor(() => {
      expect(within(detailCard).getByRole("button", { name: "Priority: Urgent" })).toBeTruthy();
      expect(docStore[TASK_PATH]).toContain("priority: urgent");
    });

    // Switch to "By meeting" -> renders PinTaskCard group with progress + People + bulk Mark all complete
    fireEvent.click(screen.getByRole("button", { name: "By meeting" }));
    const groupCard = await screen.findByTestId("task-group-card-meeting:80");
    expect(within(groupCard).getByRole("heading", { level: 3, name: "Product Weekly" })).toBeTruthy();
    const groupPeople = within(groupCard).getByRole("list", { name: "Assignees" });
    expect(within(groupPeople).getByText("Minh")).toBeTruthy();
    expect(within(groupCard).getByRole("button", { name: "Open meeting" })).toBeTruthy();

    fireEvent.click(within(groupCard).getByRole("button", { name: "More options for Product Weekly" }));
    fireEvent.click(within(groupCard).getByRole("menuitem", { name: "Mark all complete" }));
    await waitFor(() => {
      expect(within(groupCard).getByRole("progressbar", { name: "Product Weekly progress" }).getAttribute("aria-valuenow")).toBe("100");
    });
  });
});

describe("MeetingActionItemsSection PinTaskCard integration (#2)", () => {
  it("shows overall progress even when filtered, deduplicates People chips, and runs bulk Mark all complete", async () => {
    const toggled: string[] = [];
    const onToggle = vi.fn(async (item: { id: string }) => {
      toggled.push(item.id);
    });

    const items = [
      { id: "a1", text: "Send pricing proposal", done: true, assignee: "Lan", source: "workspace" as const, taskPath: "kg/entities/task/a1.md" },
      { id: "a2", text: "Share API contract", done: false, assignee: "Quang Thanh, lan", source: "workspace" as const, taskPath: "kg/entities/task/a2.md" },
      { id: "a3", text: "Confirm rollout window", done: false, assignee: "Minh", source: "workspace" as const, taskPath: "kg/entities/task/a3.md" },
    ];

    render(
      <MeetingActionItemsSection
        mode="tasks"
        resolvedId="80"
        meetingsOnly={false}
        isLive={false}
        actionItems={items}
        visibleTasks={items.filter((i) => !i.done)}
        openTaskCount={2}
        taskFilter="pending"
        onTaskFilterChange={vi.fn()}
        newTaskDraft=""
        onNewTaskDraftChange={vi.fn()}
        onToggleActionItem={onToggle}
        onAddActionItem={(e) => e.preventDefault()}
        decisions={[]}
        questions={[]}
        openQuestionCount={0}
        onJumpToSegment={vi.fn()}
        onFactReviewed={vi.fn()}
      />,
    );

    const card = screen.getByTestId("meeting-action-items-card");
    // Overall progress reflects 1 of 3 (33%) even though only 2 pending items are visible
    const progress = within(card).getByRole("progressbar", { name: "Action items progress" });
    expect(progress.getAttribute("aria-valuenow")).toBe("33");
    expect(progress.textContent).toContain("1 of 3");

    // Deduplicated people list (Lan once, Quang Thanh, Minh)
    const peopleList = within(card).getByRole("list", { name: "Assignees" });
    expect(within(peopleList).getAllByRole("listitem")).toHaveLength(3);

    // Derived status pill is In Progress
    expect(within(card).getByLabelText("Status: In Progress")).toBeTruthy();

    // ⋯ menu Mark all complete toggles only the 2 pending items sequentially
    fireEvent.click(within(card).getByRole("button", { name: "More options for All Action Items (3)" }));
    fireEvent.click(within(card).getByRole("menuitem", { name: "Mark all complete" }));
    await waitFor(() => expect(toggled).toEqual(["a2", "a3"]));
  });
});
