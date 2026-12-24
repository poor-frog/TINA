/** Tests for BoardUI-inspired Tasks Board view, TaskDetailDrawer, Packages A + B, and Markdown `## Comments`. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import {
  appendMarkdownCommentInContent,
  appendMarkdownSubtaskInContent,
  deleteMarkdownCommentInContent,
  extractCommentsSection,
  extractMarkdownSourceLine,
  formatCommentTime,
  parseMarkdownComments,
  parseMarkdownSubtasks,
  sortWorkspaceTasks,
  stripMarkdownCommentsSection,
  updateMarkdownCommentInContent,
  type WorkspaceTaskItem,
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

const TASK_PATH = "kg/entities/task/meeting-60-board-ui-11223344.md";
const TASK_MD = [
  "---",
  "id: task/meeting-60-board-ui-11223344",
  "type: task",
  'title: "Ship approval cards"',
  "status: open",
  "state: open",
  "priority: high",
  "meeting_id: 60",
  'meeting_title: "Design Review"',
  'assignee: "Quang Thanh"',
  'due: "2020-01-10"',
  "---",
  "Initial design direction.",
  "",
  "Source: [Design Review](/meetings/60?segment=seg-4).",
  "",
  "- [ ] Finalize approve state",
  "- [x] Review spacing",
  "",
  "## Comments",
  "",
  "### Lan — 2026-12-24T01:00:00.000Z",
  "Keep the footer compact.",
  "- [ ] not a subtask inside comment",
  "",
].join("\n");

const DRAFT_PATH = "kg/entities/task/draft-item.md";
const DRAFT_MD = [
  "---",
  "title: Draft follow-up",
  "status: draft",
  "state: draft",
  "priority: low",
  "---",
  "Draft body",
  "",
].join("\n");

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/?nav=tasks");
  mockListWorkspaceTree.mockReset().mockResolvedValue([TASK_PATH, DRAFT_PATH]);
  mockReadWorkspaceFile.mockReset().mockImplementation(async (path: string) =>
    path === TASK_PATH ? TASK_MD : DRAFT_MD,
  );
  mockReadWorkspaceDocument.mockReset().mockImplementation(async (path: string) => ({
    content: path === TASK_PATH ? TASK_MD : DRAFT_MD,
    sha256: path === TASK_PATH ? "sha-task" : "sha-draft",
    writable: true,
  }));
  mockSaveWorkspaceDocument.mockReset().mockResolvedValue({ sha256: "sha-next", commit: null, commit_error: null });
  mockDeleteWorkspaceDocument.mockReset().mockResolvedValue({ deleted: TASK_PATH });
  mockSyncMeetingTasksToWorkspace.mockReset().mockResolvedValue({ synced: 0, meetings_checked: 0, created_paths: [] });
  mockListSharedMemberships.mockReset().mockResolvedValue([]);
  mockReadAttachedWorkspaces.mockReset().mockResolvedValue({ active: "seed", slots: {} });
  mockReadActiveSet.mockReset().mockResolvedValue({ subject: "1", active: [] });
});

afterEach(() => {
  cleanup();
});

describe("Markdown comments and sort helpers", () => {
  it("parses comments, excludes comment checkboxes from subtasks, and preserves clean note prose", () => {
    const body = TASK_MD.replace(/^---\n[\s\S]*?\n---\n/, "");
    const comments = parseMarkdownComments(body);
    expect(comments).toHaveLength(1);
    expect(comments[0].author).toBe("Lan");
    expect(comments[0].createdAt).toBe("2026-12-24T01:00:00.000Z");
    expect(comments[0].text).toContain("Keep the footer compact.");

    const subtasks = parseMarkdownSubtasks(body);
    expect(subtasks).toHaveLength(2);
    expect(subtasks.map((s) => s.label)).toEqual(["Finalize approve state", "Review spacing"]);

    expect(stripMarkdownCommentsSection(body)).not.toContain("## Comments");
    expect(extractCommentsSection(body)).toContain("### Lan — 2026-12-24T01:00:00.000Z");

    const extracted = extractMarkdownSourceLine(body);
    expect(extracted.source).toEqual({
      label: "Design Review",
      href: "/meetings/60?segment=seg-4",
      meetingId: "60",
      segmentId: "seg-4",
    });
    expect(extracted.cleanedBody).not.toContain("Source:");
    expect(extracted.cleanedBody).toContain("Initial design direction.");
    expect(
      extractMarkdownSourceLine("```md\nSource: [keep](/meetings/1).\n```").source,
    ).toBeNull();
  });

  it("appends, edits, and deletes comments while removing an empty ## Comments heading", () => {
    const withComment = appendMarkdownCommentInContent(TASK_MD, {
      author: "Quang Thanh",
      text: "Looks crisp, shipping today.",
      createdAt: "2026-12-24T03:00:00.000Z",
    });
    const edited = updateMarkdownCommentInContent(withComment, 1, "Edited reply text");
    const body1 = edited.replace(/^---\n[\s\S]*?\n---\n/, "");
    expect(parseMarkdownComments(body1).map((c) => c.text)).toEqual([
      "Keep the footer compact.\n- [ ] not a subtask inside comment",
      "Edited reply text",
    ]);

    const afterDel1 = deleteMarkdownCommentInContent(edited, 1);
    const body2 = afterDel1.replace(/^---\n[\s\S]*?\n---\n/, "");
    expect(parseMarkdownComments(body2)).toHaveLength(1);

    const afterDelLast = deleteMarkdownCommentInContent(afterDel1, 0);
    expect(afterDelLast).not.toContain("## Comments");
    expect(parseMarkdownSubtasks(afterDelLast.replace(/^---\n[\s\S]*?\n---\n/, ""))).toHaveLength(2);

    const withSubtask = appendMarkdownSubtaskInContent(withComment, "Add keyboard focus check");
    const body3 = withSubtask.replace(/^---\n[\s\S]*?\n---\n/, "");
    expect(parseMarkdownSubtasks(body3)).toHaveLength(3);
    expect(parseMarkdownComments(body3)).toHaveLength(2);
  });

  it("sorts tasks by priority, due date, and title", () => {
    const base = { path: "a.md", workspaceLabel: "My", workspaceKind: "personal" as const, workspaceWritable: true, state: "open", done: false, body: "" };
    const list: WorkspaceTaskItem[] = [
      { ...base, key: "1", title: "Charlie", priority: "low", due: "2026-12-30" },
      { ...base, key: "2", title: "Alpha", priority: "urgent", due: "2026-12-25" },
      { ...base, key: "3", title: "Bravo", priority: "", due: undefined },
    ];
    expect(sortWorkspaceTasks(list, "priority").map((t) => t.key)).toEqual(["2", "1", "3"]);
    expect(sortWorkspaceTasks(list, "due").map((t) => t.key)).toEqual(["2", "1", "3"]);
    expect(sortWorkspaceTasks(list, "title").map((t) => t.title)).toEqual(["Alpha", "Bravo", "Charlie"]);
  });

  it("formats relative comment timestamps deterministically", () => {
    const now = new Date("2026-12-24T03:00:00.000Z");
    expect(formatCommentTime("2026-12-24T02:59:30.000Z", now)).toBe("Just now");
    expect(formatCommentTime("2026-12-24T02:45:00.000Z", now)).toBe("15m ago");
    expect(formatCommentTime("2026-12-24T01:00:00.000Z", now)).toBe("2h ago");
    expect(formatCommentTime("2026-12-23T01:00:00.000Z", now)).toBe("Yesterday");
  });
});

describe("TasksBoardView and TaskDetailDrawer", () => {
  it("renders Board by default without List toggle, opens Drawer, manages comments and inline Due/Assignee", async () => {
    render(<TasksView onAskTina={vi.fn()} currentUserName="Quang Thanh" />);
    const board = await screen.findByTestId("tasks-kanban-board");
    expect(screen.queryByRole("button", { name: "List" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Board" })).toBeNull();

    // Open drawer for Ship approval cards
    fireEvent.click(within(board).getByRole("button", { name: /#60.*Ship approval cards/i }));
    const drawer = await screen.findByTestId("task-detail-drawer");
    expect(within(drawer).getByText(/Keep the footer compact\./)).toBeTruthy();
    expect(within(drawer).getByText("1/2").textContent).toBe("1/2");

    // Source line moved out of Description into Properties group
    const descSection = within(drawer).getByRole("region", { name: "Description" });
    expect(within(descSection).getByText("Initial design direction.")).toBeTruthy();
    expect(within(descSection).queryByText(/Source:/i)).toBeNull();
    const propsGroup = within(drawer).getByRole("group", { name: "Task properties" });
    expect(within(propsGroup).getByText("Source")).toBeTruthy();
    expect(within(propsGroup).getByRole("button", { name: "Design Review" })).toBeTruthy();

    // Inline Due edit
    fireEvent.click(within(drawer).getByRole("button", { name: "Edit due date" }));
    fireEvent.change(within(drawer).getByLabelText("Edit due date inline"), { target: { value: "2026-12-31" } });
    fireEvent.click(within(drawer).getByRole("button", { name: "Save due date" }));
    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: TASK_PATH,
          content: expect.stringContaining('due: "2026-12-31"'),
        }),
      ),
    );

    // Inline Assignee edit
    fireEvent.click(within(drawer).getByRole("button", { name: "Edit assignee" }));
    fireEvent.change(within(drawer).getByLabelText("Edit assignee inline"), { target: { value: "Lan Nguyen" } });
    fireEvent.click(within(drawer).getByRole("button", { name: "Save assignee" }));
    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenLastCalledWith(
        expect.objectContaining({
          path: TASK_PATH,
          content: expect.stringContaining("assignee: Lan Nguyen"),
        }),
      ),
    );

    // Post -> Edit -> Delete comment
    mockReadWorkspaceDocument.mockImplementationOnce(async () => ({ content: TASK_MD, sha256: "sha-task", writable: true }));
    fireEvent.change(within(drawer).getByLabelText("Add a comment"), { target: { value: "Ready for final QA." } });
    fireEvent.click(within(drawer).getByRole("button", { name: "Post comment" }));
    expect(await within(drawer).findByText("Ready for final QA.")).toBeTruthy();

    // Update comment 0
    const editBtns = within(drawer).getAllByRole("button", { name: "Edit comment" });
    mockReadWorkspaceDocument.mockImplementationOnce(async () => ({
      content: appendMarkdownCommentInContent(TASK_MD, { author: "Quang Thanh", text: "Ready for final QA.", createdAt: "2026-12-24T03:00:00.000Z" }),
      sha256: "sha-2",
      writable: true,
    }));
    fireEvent.click(editBtns[0]);
    fireEvent.change(within(drawer).getByLabelText("Edit comment text"), { target: { value: "Updated comment note." } });
    fireEvent.click(within(drawer).getByRole("button", { name: "Save" }));
    expect(await within(drawer).findByText("Updated comment note.")).toBeTruthy();

    // Esc closes the drawer and clears ?task=
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByTestId("task-detail-drawer")).toBeNull();
      expect(window.location.search).not.toContain("task=");
    });
  });

  it("supports 1-click Draft confirm, Move menu, Overdue/High+ chips, and optimistic rollback on failure", async () => {
    window.history.replaceState(null, "", "/?nav=tasks");
    render(<TasksView onAskTina={vi.fn()} currentUserName="Quang Thanh" />);
    const board = await screen.findByTestId("tasks-kanban-board");

    // 1-click Draft confirm moves card to Open column
    const draftCol = within(board).getByRole("region", { name: "Draft column" });
    fireEvent.click(within(draftCol).getByRole("button", { name: 'Confirm "Draft follow-up"' }));
    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: DRAFT_PATH,
          content: expect.stringContaining("status: open"),
        }),
      ),
    );
    expect(within(within(board).getByRole("region", { name: "Open column" })).getByText("Draft follow-up")).toBeTruthy();

    // Open Filter popover -> Overdue narrows to Ship approval cards, then toggle off
    fireEvent.click(screen.getByRole("button", { name: "Filter tasks" }));
    const filterDialog = await screen.findByRole("dialog", { name: "Filter tasks" });
    fireEvent.click(within(filterDialog).getByRole("button", { name: /Overdue/i }));
    expect(within(board).getByText("Ship approval cards")).toBeTruthy();
    expect(within(board).queryByText("Draft follow-up")).toBeNull();
    fireEvent.click(within(filterDialog).getByRole("button", { name: /Overdue/i }));
    fireEvent.keyDown(window, { key: "Escape" });

    // Move menu moves card to In Progress, then rolls back if save fails
    mockSaveWorkspaceDocument.mockRejectedValueOnce(new Error("409 Conflict"));
    fireEvent.click(within(board).getByRole("button", { name: 'Move "Ship approval cards"' }));
    fireEvent.click(screen.getByRole("menuitem", { name: "In Progress" }));
    await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(2));
    // Rolled back to Open column after error!
    expect(within(within(board).getByRole("region", { name: "Open column" })).getByText("Ship approval cards")).toBeTruthy();
  });

  it("deep-links directly to Board + Drawer when URL has ?task=..., and supports / and N shortcuts", async () => {
    window.history.replaceState(null, "", "/?nav=tasks");
    render(<TasksView onAskTina={vi.fn()} currentUserName="Quang Thanh" />);
    await screen.findByTestId("tasks-kanban-board");

    fireEvent.keyDown(window, { key: "/" });
    expect(document.activeElement).toBe(screen.getByLabelText("Search tasks"));

    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(window, { key: "n" });
    expect(await screen.findByTestId("create-ticket-modal")).toBeTruthy();
    expect(screen.getByLabelText("Ticket title")).toBeTruthy();

    // Regression: typing in Description must NOT jump focus back to Ticket title on re-render.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(document.activeElement).toBe(screen.getByLabelText("Ticket title"));
    const desc = screen.getByLabelText("Description");
    desc.focus();
    fireEvent.change(desc, { target: { value: "First line" } });
    fireEvent.change(desc, { target: { value: "First line\nSecond line" } });
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    expect(document.activeElement).toBe(desc);
    cleanup();

    const taskKey = encodeURIComponent(`__personal__::${TASK_PATH}`);
    window.history.replaceState(null, "", `/?nav=tasks&task=${taskKey}`);
    render(<TasksView onAskTina={vi.fn()} currentUserName="Quang Thanh" />);
    const drawer = await screen.findByTestId("task-detail-drawer");
    expect(within(drawer).getByRole("heading", { name: "Ship approval cards" })).toBeTruthy();
  });

  it("supports Package C: starring/favorites filter, editable WIP limit, and meeting swimlanes", async () => {
    window.history.replaceState(null, "", "/?nav=tasks");
    render(<TasksView onAskTina={vi.fn()} currentUserName="Quang Thanh" />);
    const board = await screen.findByTestId("tasks-kanban-board");

    // 1. Star a task -> persists starred: true, Starred chip narrows to it
    fireEvent.click(within(board).getByRole("button", { name: 'Star "Ship approval cards"' }));
    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: TASK_PATH,
          content: expect.stringMatching(/starred:\s*"?true"?/),
        }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Filter tasks" }));
    const filterDialog = await screen.findByRole("dialog", { name: "Filter tasks" });
    fireEvent.click(within(filterDialog).getByRole("button", { name: /^Starred/i }));
    expect(within(board).getByText("Ship approval cards")).toBeTruthy();
    expect(within(board).queryByText("Draft follow-up")).toBeNull();
    fireEvent.click(within(filterDialog).getByRole("button", { name: /^Starred/i }));
    fireEvent.keyDown(window, { key: "Escape" });

    // 2. Column limit defaults to 8 on In Progress (shown as "0 / 8") and is edited via the ⋯ column menu
    expect(within(board).queryByRole("button", { name: "Set WIP limit for In Progress" })).toBeNull();
    expect(within(board).queryByRole("button", { name: "Done column options" })).toBeNull();
    const inProgCol = within(board).getByRole("region", { name: "In Progress column" });
    expect(within(inProgCol).getByText("0 / 8")).toBeTruthy();
    const menuTrigger = within(inProgCol).getByRole("button", { name: "In Progress column options" });
    fireEvent.click(menuTrigger);
    const colMenu = await screen.findByRole("dialog", { name: "In Progress column options" });
    fireEvent.click(within(colMenu).getByRole("button", { name: "Decrease limit for In Progress" }));
    expect(JSON.parse(window.localStorage.getItem("tina.tasks.wipLimits") || "{}").in_progress).toBe(7);
    fireEvent.click(within(colMenu).getByRole("button", { name: "5" }));
    expect(JSON.parse(window.localStorage.getItem("tina.tasks.wipLimits") || "{}").in_progress).toBe(5);
    expect(within(inProgCol).getByText("0 / 5")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "In Progress column options" })).toBeNull();
    expect(document.activeElement).toBe(menuTrigger);

    // 3. Open Swimlanes popover -> By meeting groups meeting #60 and standalone tasks cleanly
    fireEvent.click(screen.getByRole("button", { name: "Board swimlanes" }));
    const lanesDialog = await screen.findByRole("dialog", { name: "Board swimlanes" });
    fireEvent.click(within(lanesDialog).getByRole("button", { name: "By meeting" }));
    expect(window.location.search).toContain("swimlane=meeting");
    expect(await screen.findByTestId("swimlane-meeting:60")).toBeTruthy();
    expect(screen.getByTestId("swimlane-standalone")).toBeTruthy();
  });

  it("moves a task between workspaces via TaskDetailDrawer, guards 409 collisions, and rolls back on delete failure", async () => {
    const SHARED_SLUG = "team-dev";
    mockListSharedMemberships.mockResolvedValue([{ workspace_id: SHARED_SLUG, role: "owner" }]);
    mockReadAttachedWorkspaces.mockResolvedValue({
      active: "seed",
      slots: { [SHARED_SLUG]: { repo: null, ref: null, name: "Team Dev" } },
    });
    mockListWorkspaceTree.mockImplementation(async (opts?: { slug?: string }) =>
      opts?.slug === SHARED_SLUG ? [] : [TASK_PATH],
    );
    mockReadWorkspaceFile.mockImplementation(async (path: string, opts?: { slug?: string }) =>
      !opts?.slug && path === TASK_PATH ? TASK_MD : null,
    );
    mockReadWorkspaceDocument.mockImplementation(async (path: string, opts?: { slug?: string }) => ({
      content: TASK_MD,
      sha256: opts?.slug === SHARED_SLUG ? "sha-shared" : "sha-personal",
      writable: true,
    }));
    mockSaveWorkspaceDocument.mockResolvedValue({ sha256: "sha-copied", commit: null, commit_error: null });
    mockDeleteWorkspaceDocument.mockResolvedValue({ deleted: TASK_PATH });

    window.history.replaceState(null, "", "/?nav=tasks");
    render(<TasksView onAskTina={vi.fn()} currentUserName="Quang Thanh" />);
    const board = await screen.findByTestId("tasks-kanban-board");

    // Open drawer and move from My workspace -> Team Dev
    fireEvent.click(within(board).getByRole("button", { name: /#60.*Ship approval cards/i }));
    const drawer = await screen.findByTestId("task-detail-drawer");
    const wsTrigger = within(drawer).getByRole("combobox", { name: "Task workspace" });
    fireEvent.keyDown(wsTrigger, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "Team Dev" }));

    await waitFor(() => {
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: TASK_PATH,
          slug: SHARED_SLUG,
          expected_sha256: null,
        }),
      );
      expect(mockDeleteWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: TASK_PATH,
          expected_sha256: "sha-personal",
        }),
      );
    });
    await waitFor(() => {
      expect(window.location.search).toContain(encodeURIComponent(`${SHARED_SLUG}::${TASK_PATH}`));
    });

    // If source delete fails when moving back Team Dev -> My workspace, roll back destination copy
    mockSaveWorkspaceDocument.mockClear();
    mockDeleteWorkspaceDocument.mockClear();
    mockSaveWorkspaceDocument.mockResolvedValueOnce({ sha256: "sha-rollback", commit: null, commit_error: null });
    mockDeleteWorkspaceDocument
      .mockRejectedValueOnce(new Error("source locked"))
      .mockResolvedValueOnce({ deleted: TASK_PATH });

    const wsTrigger2 = within(drawer).getByRole("combobox", { name: "Task workspace" });
    fireEvent.keyDown(wsTrigger2, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "My workspace" }));

    await waitFor(() => {
      expect(mockDeleteWorkspaceDocument).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ path: TASK_PATH, slug: SHARED_SLUG, expected_sha256: "sha-shared" }),
      );
      expect(mockDeleteWorkspaceDocument).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ path: TASK_PATH, expected_sha256: "sha-rollback" }),
      );
    });

    // On 409 destination collision, keep source untouched (no delete calls)
    const { ApiError } = await import("../../surfaces/apiClient");
    mockSaveWorkspaceDocument.mockClear();
    mockDeleteWorkspaceDocument.mockClear();
    mockSaveWorkspaceDocument.mockRejectedValueOnce(new ApiError(409, "exists", "/api/workspace/document"));

    const wsTrigger3 = within(drawer).getByRole("combobox", { name: "Task workspace" });
    fireEvent.keyDown(wsTrigger3, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "My workspace" }));

    await waitFor(() => {
      expect(screen.getByText(/same file already exists in My workspace/i)).toBeTruthy();
    });
    expect(mockDeleteWorkspaceDocument).not.toHaveBeenCalled();

    // Move cleanly back Team Dev -> My workspace
    mockSaveWorkspaceDocument.mockClear();
    mockDeleteWorkspaceDocument.mockClear();
    mockSaveWorkspaceDocument.mockResolvedValueOnce({ sha256: "sha-back", commit: null, commit_error: null });
    mockDeleteWorkspaceDocument.mockResolvedValueOnce({ deleted: TASK_PATH });

    const wsTrigger4 = within(drawer).getByRole("combobox", { name: "Task workspace" });
    fireEvent.keyDown(wsTrigger4, { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("option", { name: "My workspace" }));

    await waitFor(() => {
      expect(mockDeleteWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({ path: TASK_PATH, slug: SHARED_SLUG, expected_sha256: "sha-shared" }),
      );
      expect(window.location.search).toContain(encodeURIComponent(`__personal__::${TASK_PATH}`));
    });
  });
});
