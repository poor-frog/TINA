/** Tests for Gói B TasksView upgrade:
 *  - Shared unquoting YAML frontmatter parsing (handles quotes & colons + meeting_id/meeting_title/segment_id)
 *  - Auto-backfill call to syncMeetingTasksToWorkspace on mount
 *  - Meeting source banner + Jump to transcript callback
 *  - Assigned to me chip, Source meeting filter, and By meeting / By due grouping
 *  - Inline + New task, inline Edit, Draft Confirm, and 2-step Delete (tombstone-backed) */
import { StrictMode } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";
import {
  applyTaskDocumentEdits,
  buildWorkspaceCatalog,
  classifyTaskDueBucket,
  groupWorkspaceTasks,
  matchesAssignedToMe,
  parseWorkspaceTaskFile,
} from "../tasksViewHelpers";
import type { MeetingMock } from "../../surfaces/meetingModel";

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

function chooseSelectOption(trigger: HTMLElement, optionName: string | RegExp) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(trigger);
  const listbox = screen.getByRole("listbox");
  fireEvent.click(within(listbox).getByRole("option", { name: optionName }));
}

const TASK_1_PATH = "kg/entities/task/meeting-60-bao-cao-q4-11223344.md";
const TASK_1_MD = [
  "---",
  "id: task/meeting-60-bao-cao-q4-11223344",
  "type: task",
  'title: "Gửi báo cáo: Q4 cho khách hàng"',
  "status: open",
  "state: open",
  "source: meeting",
  "meeting_id: 60",
  'meeting_title: "Weekly TINA Review"',
  "segment_id: seg-4",
  'assignee: "Quang Thanh"',
  'due: "2026-12-09"',
  "priority: high",
  "---",
  "Source: [Weekly TINA Review](/meetings/60?segment=seg-4).",
  "",
].join("\n");

const TASK_2_PATH = "kg/entities/task/meeting-61-review-api-55667788.md";
const TASK_2_MD = [
  "---",
  "id: task/meeting-61-review-api-55667788",
  "type: task",
  'title: "Kiểm tra chi phí API"',
  "status: draft",
  "state: draft",
  "source: meeting",
  "meeting_id: 61",
  'meeting_title: "Infra Sync"',
  'assignee: "Lan"',
  'due: "2026-12-20"',
  "---",
  "Source: [Infra Sync](/meetings/61).",
  "",
].join("\n");

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/?nav=tasks");
  mockListWorkspaceTree.mockReset().mockResolvedValue([TASK_1_PATH, TASK_2_PATH]);
  mockReadWorkspaceFile.mockReset().mockImplementation(async (path: string) => {
    if (path === TASK_1_PATH) return TASK_1_MD;
    if (path === TASK_2_PATH) return TASK_2_MD;
    return null;
  });
  mockReadWorkspaceDocument.mockReset().mockImplementation(async (path: string) => ({
    content: path === TASK_1_PATH ? TASK_1_MD : TASK_2_MD,
    sha256: path === TASK_1_PATH ? "sha-1" : "sha-2",
    writable: true,
  }));
  mockSaveWorkspaceDocument.mockReset().mockResolvedValue({ sha256: "sha-new", commit: null, commit_error: null });
  mockDeleteWorkspaceDocument.mockReset().mockResolvedValue({ deleted: TASK_1_PATH });
  mockSyncMeetingTasksToWorkspace.mockReset().mockResolvedValue({ synced: 0, meetings_checked: 2, created_paths: [] });
  mockListSharedMemberships.mockReset().mockResolvedValue([]);
  mockReadAttachedWorkspaces.mockReset().mockResolvedValue({ active: "seed", slots: {} });
  mockReadActiveSet.mockReset().mockResolvedValue({ subject: "1", active: [] });
});

afterEach(() => {
  cleanup();
});

describe("tasksViewHelpers pure logic", () => {
  it("unquotes YAML scalars and resolves meeting metadata cleanly", () => {
    const parsed = parseWorkspaceTaskFile(TASK_1_PATH, TASK_1_MD);
    expect(parsed.title).toBe("Gửi báo cáo: Q4 cho khách hàng");
    expect(parsed.meetingId).toBe("60");
    expect(parsed.meetingTitle).toBe("Weekly TINA Review");
    expect(parsed.segmentId).toBe("seg-4");
    expect(parsed.assignee).toBe("Quang Thanh");
    expect(parsed.due).toBe("2026-12-09");
    expect(parsed.priority).toBe("high");
  });

  it("matches assigned-to-me without Vietnamese surname false positives and separates Completed in By due", () => {
    expect(matchesAssignedToMe("Quang Thanh", "Nguyễn Quang Thanh", "qt@tina.local")).toBe(true);
    expect(matchesAssignedToMe("Thanh", "Nguyễn Quang Thanh", "qt@tina.local")).toBe(true);
    expect(matchesAssignedToMe("Lan, Thanh", "Nguyễn Quang Thanh", "qt@tina.local")).toBe(true);
    // Regression: shared Vietnamese surname must NEVER falsely match another person
    expect(matchesAssignedToMe("Nguyễn Lan", "Nguyễn Quang Thanh", "qt@tina.local")).toBe(false);
    expect(matchesAssignedToMe("Nguyễn", "Nguyễn Quang Thanh", "qt@tina.local")).toBe(false);
    expect(matchesAssignedToMe("Lan", "Nguyễn Quang Thanh", "qt@tina.local")).toBe(false);

    const now = new Date(2026, 11, 9); // 2026-12-09
    expect(classifyTaskDueBucket("2026-12-08", now)).toBe("overdue");
    expect(classifyTaskDueBucket("2026-12-09", now)).toBe("today");
    expect(classifyTaskDueBucket("2026-12-12", now)).toBe("upcoming");
    expect(classifyTaskDueBucket("Thứ Sáu", now)).toBe("scheduled");
    expect(classifyTaskDueBucket(undefined, now)).toBe("none");

    const t1 = parseWorkspaceTaskFile(TASK_1_PATH, TASK_1_MD);
    const t2 = parseWorkspaceTaskFile(TASK_2_PATH, TASK_2_MD);
    const tDone = { ...t1, path: "kg/entities/task/done.md", state: "done", done: true };
    const byMeeting = groupWorkspaceTasks([t1, t2], "meeting", now);
    expect(byMeeting.map((s) => s.meetingId)).toEqual(["61", "60"]);
    const byDue = groupWorkspaceTasks([t1, t2, tDone], "due", now);
    expect(byDue.map((s) => s.label)).toEqual(["Today", "Upcoming", "Completed"]);
  });

  it("clears legacy voice assignee_label when clearing Assignee while preserving numeric owner ID", () => {
    const voiceMd = [
      "---",
      "type: task",
      "id: voice-123",
      "title: Gọi lại khách hàng",
      'owner: "2"',
      "assignee_label: Minh",
      "status: open",
      "state: open",
      "---",
      "Source: [Meeting 60](/meetings/60).",
      "",
    ].join("\n");
    const patched = applyTaskDocumentEdits(voiceMd, {
      title: "Gọi lại khách hàng",
      assignee: "",
    });
    const reparsed = parseWorkspaceTaskFile("kg/entities/task/voice-123.md", patched);
    expect(reparsed.assignee).toBeUndefined();
    expect(patched).toContain('owner: "2"');
    expect(patched).not.toContain("assignee_label:");
  });

  it("builds unified workspace catalog (personal + extra private + shared) and groups By workspace", () => {
    const catalog = buildWorkspaceCatalog({
      attached: {
        active: "seed",
        slots: {
          seed: { name: "Personal", repo: null, ref: null },
          "seed-prev": { name: "Old Seed", repo: null, ref: null },
          "client-acme": { name: "Acme Client", repo: null, ref: null },
          "archived-ws": { name: "Archived", repo: null, ref: null, archived: true },
          _global: { name: "Global", repo: null, ref: null },
        },
      },
      activeSet: [
        { slug: "seed", repo: null, ref: null, role: "private", path: "/w/seed", write: true, primary: true, name: "Personal" },
        { slug: "eng-syncs", repo: null, ref: null, role: "shared", path: "/w/eng", write: true, primary: false, name: "Engineering Syncs" },
        { slug: "side-lab", repo: null, ref: null, role: "private", path: "/w/lab", write: true, primary: false, name: "Side Lab" },
        { slug: "_system", repo: null, ref: null, role: "system", path: "/w/sys", write: false, primary: false },
      ],
      memberships: [
        { workspace_id: "eng-syncs", role: "owner" },
        { workspace_id: "ro-team", role: "viewer" },
      ],
    });

    expect(catalog.map((c) => ({ value: c.value, label: c.label, kind: c.kind, writable: c.writable }))).toEqual([
      { value: "", label: "My workspace", kind: "personal", writable: true },
      { value: "client-acme", label: "Acme Client", kind: "private", writable: true },
      { value: "side-lab", label: "Side Lab", kind: "private", writable: true },
      { value: "eng-syncs", label: "Engineering Syncs", kind: "shared", writable: true },
      { value: "ro-team", label: "ro-team", kind: "shared", writable: false },
    ]);

    const tPersonal = parseWorkspaceTaskFile(TASK_1_PATH, TASK_1_MD, undefined, { label: "My workspace", kind: "personal", writable: true });
    const tShared = parseWorkspaceTaskFile(TASK_1_PATH, TASK_1_MD, undefined, { slug: "ro-team", label: "ro-team", kind: "shared", writable: false });
    expect(tPersonal.key).not.toBe(tShared.key);

    const grouped = groupWorkspaceTasks([tShared, tPersonal], "workspace");
    expect(grouped.map((g) => ({ label: g.label, workspaceValue: g.workspaceValue, readOnly: g.readOnly }))).toEqual([
      { label: "My workspace", workspaceValue: "", readOnly: false },
      { label: "ro-team", workspaceValue: "ro-team", readOnly: true },
    ]);
  });
});

describe("TasksView Gói B interactive workspace", () => {
  it("syncs meeting tasks, renders unquoted titles, jumps to transcript segment, filters & groups", async () => {
    const onOpenMeeting = vi.fn();
    const meetings: MeetingMock[] = [
      {
        id: "60",
        title: "Weekly TINA Review",
        when: "Dec 8",
        status: "past",
        platform: "Google Meet",
        participants: [],
        mentioned: [],
        actions: [],
        transcript: [],
        insights: [],
      },
    ];

    render(
      <TasksView
        onAskTina={vi.fn()}
        meetings={meetings}
        currentUserName="Quang Thanh"
        currentUserEmail="qt@tina.local"
        onOpenMeeting={onOpenMeeting}
      />,
    );

    // Wait for tasks to hydrate on Board with unquoted YAML title (no stray quotes!)
    const board = await screen.findByTestId("tasks-kanban-board");
    expect(await within(board).findByText("Gửi báo cáo: Q4 cho khách hàng")).toBeTruthy();
    await waitFor(() => expect(mockSyncMeetingTasksToWorkspace).toHaveBeenCalledTimes(1));

    // Open drawer and click "Jump to transcript" -> opens meeting 60 at seg-4
    fireEvent.click(within(board).getByText("Gửi báo cáo: Q4 cho khách hàng"));
    const drawer = await screen.findByTestId("task-detail-drawer");
    fireEvent.click(within(drawer).getByRole("button", { name: /Jump to transcript/i }));
    expect(onOpenMeeting).toHaveBeenCalledWith("60", { segmentId: "seg-4" });
    fireEvent.keyDown(window, { key: "Escape" });

    // Open Filter popover -> Assigned to me filters out Lan's task
    fireEvent.click(screen.getByRole("button", { name: "Filter tasks" }));
    const filterDialog = await screen.findByRole("dialog", { name: "Filter tasks" });
    fireEvent.click(within(filterDialog).getByRole("button", { name: /Assigned to me/i }));
    expect(within(board).queryByText("Kiểm tra chi phí API")).toBeNull();
    fireEvent.click(within(filterDialog).getByRole("button", { name: /Assigned to me/i }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(await within(board).findByText("Kiểm tra chi phí API")).toBeTruthy();

    // Swimlane By meeting shows meeting section headers with Open meeting buttons
    fireEvent.click(screen.getByRole("button", { name: "Board swimlanes" }));
    const lanesDialog = await screen.findByRole("dialog", { name: "Board swimlanes" });
    fireEvent.click(within(lanesDialog).getByRole("button", { name: "By meeting" }));
    const openBtns = screen.getAllByRole("button", { name: "Open meeting" });
    expect(openBtns.length).toBeGreaterThanOrEqual(2);
  });

  it("supports inline New task creation, Edit save, Draft Confirm, and 2-step Delete", async () => {
    render(
      <TasksView
        onAskTina={vi.fn()}
        currentUserName="Quang Thanh"
        currentUserEmail="qt@tina.local"
      />,
    );
    const board = await screen.findByTestId("tasks-kanban-board");
    expect(await within(board).findByText("Gửi báo cáo: Q4 cho khách hàng")).toBeTruthy();

    // 1. Create via Create ticket modal (using TINA DateTimePicker date-only mode)
    fireEvent.click(screen.getByRole("button", { name: "New Ticket" }));
    const createDialog = await screen.findByRole("dialog", { name: "Create ticket" });
    fireEvent.change(within(createDialog).getByLabelText("Ticket title"), { target: { value: "Chuẩn bị slide demo" } });
    fireEvent.change(within(createDialog).getByLabelText("Ticket assignee"), { target: { value: "Quang Thanh" } });
    fireEvent.click(within(createDialog).getByRole("button", { name: "Ticket due date" }));
    fireEvent.click(within(createDialog).getByRole("button", { name: "Today" }));
    fireEvent.click(within(createDialog).getByRole("button", { name: "Create ticket" }));

    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          expected_sha256: null,
          content: expect.stringContaining("Chuẩn bị slide demo"),
        }),
      ),
    );
    expect(await within(board).findByText("Chuẩn bị slide demo")).toBeTruthy();

    // 2. Open TASK_1 in Drawer and Edit inline
    fireEvent.click(within(board).getByText("Gửi báo cáo: Q4 cho khách hàng"));
    const drawer = await screen.findByTestId("task-detail-drawer");
    fireEvent.click(within(drawer).getByRole("button", { name: "Edit task" }));
    fireEvent.change(within(drawer).getByLabelText("Edit task title"), { target: { value: "Gửi báo cáo Q4 (đã chốt)" } });
    fireEvent.click(within(drawer).getByRole("button", { name: "Save changes" }));

    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: TASK_1_PATH,
          expected_sha256: "sha-1",
          content: expect.stringContaining("Gửi báo cáo Q4 (đã chốt)"),
        }),
      ),
    );
    expect(await within(drawer).findByRole("heading", { name: "Gửi báo cáo Q4 (đã chốt)" })).toBeTruthy();

    // 3. 2-step Delete calls deleteWorkspaceDocument and closes drawer
    fireEvent.click(within(drawer).getByRole("button", { name: "Delete task" }));
    fireEvent.click(within(drawer).getByRole("button", { name: "Confirm delete" }));
    await waitFor(() =>
      expect(mockDeleteWorkspaceDocument).toHaveBeenCalledWith({
        path: TASK_1_PATH,
        expected_sha256: "sha-1",
      }),
    );
    await waitFor(() => expect(screen.queryByTestId("task-detail-drawer")).toBeNull());

    // 4. Open remaining draft TASK_2 and Confirm
    fireEvent.click(within(board).getByText("Kiểm tra chi phí API"));
    const draftDrawer = await screen.findByTestId("task-detail-drawer");
    expect(within(draftDrawer).getByRole("heading", { name: "Kiểm tra chi phí API" })).toBeTruthy();
    fireEvent.click(within(draftDrawer).getByRole("button", { name: "Confirm task" }));
    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: TASK_2_PATH,
          expected_sha256: "sha-2",
          content: expect.stringContaining("status: open"),
        }),
      ),
    );
  });

  it("refreshes read-only shared workspace, guards cross-workspace backfill races, and resets orphaned meeting filter", async () => {
    let resolvePersonalSync!: (val: { synced: number; meetings_checked: number; created_paths: string[] }) => void;
    mockSyncMeetingTasksToWorkspace.mockImplementation(
      (scope?: { slug?: string }) =>
        scope?.slug
          ? Promise.resolve({ synced: 0, meetings_checked: 0, created_paths: [] })
          : new Promise((resolve) => {
              resolvePersonalSync = resolve;
            }),
    );
    mockListSharedMemberships.mockResolvedValue([
      { workspace_id: "ro-team", role: "viewer" },
    ]);
    const SHARED_PATH = "kg/entities/task/meeting-90-ro-11112222.md";
    const SHARED_MD = "---\ntitle: Read-only shared task\nstatus: open\nmeeting_id: 90\n---\nBody\n";
    mockListWorkspaceTree.mockImplementation(async (scope?: { slug?: string }) =>
      scope?.slug === "ro-team" ? [SHARED_PATH] : [TASK_1_PATH, TASK_2_PATH],
    );
    mockReadWorkspaceFile.mockImplementation(async (path: string) => {
      if (path === SHARED_PATH) return SHARED_MD;
      if (path === TASK_1_PATH) return TASK_1_MD;
      if (path === TASK_2_PATH) return TASK_2_MD;
      return null;
    });

    render(
      <StrictMode>
        <TasksView
          onAskTina={vi.fn()}
          currentUserName="Nguyễn Quang Thanh"
          currentUserEmail="qt@tina.local"
        />
      </StrictMode>,
    );

    // Wait for shared workspace option to load in Filter popover, then switch to read-only workspace while personal backfill is in-flight
    fireEvent.click(screen.getByRole("button", { name: "Filter tasks" }));
    const wsFilterDialog = await screen.findByRole("dialog", { name: "Filter tasks" });
    fireEvent.click(await within(wsFilterDialog).findByRole("button", { name: "ro-team" }));
    expect(await screen.findByText("Read-only shared task")).toBeTruthy();

    // Now resolve the stale personal backfill with synced=2 -> must NOT overwrite the active shared workspace!
    resolvePersonalSync({ synced: 2, meetings_checked: 1, created_paths: ["kg/entities/task/stale.md"] });
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByText("Read-only shared task")).toBeTruthy();
    expect(screen.queryByText("Gửi báo cáo: Q4 cho khách hàng")).toBeNull();

    // Clicking Refresh in the read-only shared workspace STILL reloads tree!
    const callsBeforeRefresh = mockListWorkspaceTree.mock.calls.filter((c) => c[0]?.slug === "ro-team").length;
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      const callsAfter = mockListWorkspaceTree.mock.calls.filter((c) => c[0]?.slug === "ro-team").length;
      expect(callsAfter).toBeGreaterThan(callsBeforeRefresh);
    });

    // Switch back to personal workspace via Filter popover, filter to meeting 60, delete its only task -> filter auto-resets
    fireEvent.click(screen.getByRole("button", { name: "Filter tasks" }));
    const wsFilterDialog2 = await screen.findByRole("dialog", { name: "Filter tasks" });
    fireEvent.click(within(wsFilterDialog2).getByRole("button", { name: "My workspace" }));
    expect(await screen.findByText("Gửi báo cáo: Q4 cho khách hàng")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Filter tasks" }));
    const filterDialog = await screen.findByRole("dialog", { name: "Filter tasks" });
    fireEvent.click(within(filterDialog).getByRole("button", { name: /Weekly TINA Review/i }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByText(/Source: Weekly TINA Review/i)).toBeTruthy();
    fireEvent.click(screen.getByText("Gửi báo cáo: Q4 cho khách hàng"));
    const drawer = await screen.findByTestId("task-detail-drawer");
    fireEvent.click(within(drawer).getByRole("button", { name: "Delete task" }));
    fireEvent.click(within(drawer).getByRole("button", { name: "Confirm delete" }));
    await waitFor(() => expect(screen.queryByText(/Source: Weekly TINA Review/i)).toBeNull());
    expect(await screen.findByText("Kiểm tra chi phí API")).toBeTruthy();
  });

  it("displays tasks from ALL workspaces by default without selecting one, isolates same-path mutations, groups By workspace, and creates into chosen workspace", async () => {
    const COLLIDING_PATH = "kg/entities/task/shared-name.md";
    const PERSONAL_MD = "---\ntitle: Personal roadmap review\nstatus: open\n---\nPersonal note\n";
    const PRIVATE_PATH = "kg/entities/task/acme-deliverable.md";
    const PRIVATE_MD = "---\ntitle: Ship Acme deck\nstatus: open\n---\nAcme note\n";
    const SHARED_WRITE_MD = "---\ntitle: Deploy shared API\nstatus: open\n---\nShared eng note\n";
    const SHARED_RO_PATH = "kg/entities/task/ro-audit.md";
    const SHARED_RO_MD = "---\ntitle: Quarterly compliance audit\nstatus: open\n---\nRead-only note\n";

    mockReadAttachedWorkspaces.mockResolvedValue({
      active: "seed",
      slots: {
        seed: { name: "Personal", repo: null, ref: null },
        "client-acme": { name: "Acme Client", repo: null, ref: null },
      },
    });
    mockReadActiveSet.mockResolvedValue({
      subject: "1",
      active: [
        { slug: "eng-syncs", repo: null, ref: null, role: "shared", path: "/w/eng", write: true, primary: false, name: "Engineering Syncs" },
      ],
    });
    mockListSharedMemberships.mockResolvedValue([
      { workspace_id: "eng-syncs", role: "owner" },
      { workspace_id: "ro-team", role: "viewer" },
    ]);
    mockListWorkspaceTree.mockImplementation(async (scope?: { slug?: string }) => {
      if (!scope?.slug) return [COLLIDING_PATH];
      if (scope.slug === "client-acme") return [PRIVATE_PATH];
      if (scope.slug === "eng-syncs") return [COLLIDING_PATH];
      if (scope.slug === "ro-team") return [SHARED_RO_PATH];
      return [];
    });
    mockReadWorkspaceFile.mockImplementation(async (path: string, scope?: { slug?: string }) => {
      if (!scope?.slug && path === COLLIDING_PATH) return PERSONAL_MD;
      if (scope?.slug === "client-acme" && path === PRIVATE_PATH) return PRIVATE_MD;
      if (scope?.slug === "eng-syncs" && path === COLLIDING_PATH) return SHARED_WRITE_MD;
      if (scope?.slug === "ro-team" && path === SHARED_RO_PATH) return SHARED_RO_MD;
      return null;
    });
    mockReadWorkspaceDocument.mockImplementation(async (path: string, scope?: { slug?: string }) => ({
      content: scope?.slug === "eng-syncs" ? SHARED_WRITE_MD : PERSONAL_MD,
      sha256: scope?.slug === "eng-syncs" ? "sha-eng" : "sha-personal",
      writable: scope?.slug !== "ro-team",
    }));

    render(<TasksView onAskTina={vi.fn()} />);

    // Default Workspace filter is "all" — all 4 tasks from all 4 workspaces appear immediately on the Board!
    const board = await screen.findByTestId("tasks-kanban-board");
    expect(await within(board).findByText("Personal roadmap review")).toBeTruthy();
    expect(within(board).getByText("Ship Acme deck")).toBeTruthy();
    expect(within(board).getByText("Deploy shared API")).toBeTruthy();
    expect(within(board).getByText("Quarterly compliance audit")).toBeTruthy();
    expect(screen.queryByRole("combobox", { name: "Workspace" })).toBeNull();
    expect(screen.getByText("Showing tasks across all 4 workspaces.")).toBeTruthy();

    // Moving the colliding-path shared task writes ONLY to eng-syncs (not personal)
    fireEvent.click(within(board).getByRole("button", { name: 'Move "Deploy shared API"' }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Done" }));
    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          path: COLLIDING_PATH,
          slug: "eng-syncs",
          expected_sha256: "sha-eng",
          content: expect.stringContaining("status: done"),
        }),
      ),
    );
    expect(within(within(board).getByRole("region", { name: "Open column" })).getByText("Personal roadmap review")).toBeTruthy();

    // Read-only shared task has no Move trigger and hides Edit/Delete in Drawer
    expect(within(board).queryByRole("button", { name: 'Move "Quarterly compliance audit"' })).toBeNull();
    fireEvent.click(within(board).getByText("Quarterly compliance audit"));
    const roDrawer = await screen.findByTestId("task-detail-drawer");
    expect(within(roDrawer).getByRole("heading", { name: "Quarterly compliance audit" })).toBeTruthy();
    expect(within(roDrawer).queryByRole("button", { name: "Edit task" })).toBeNull();
    expect(within(roDrawer).queryByRole("button", { name: "Delete task" })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });

    // + New Ticket modal lets user pick destination workspace and priority via ui-kit/Select when in All workspaces mode
    fireEvent.click(screen.getByRole("button", { name: "New Ticket" }));
    const createDialog = await screen.findByRole("dialog", { name: "Create ticket" });
    chooseSelectOption(within(createDialog).getByRole("combobox", { name: "Ticket priority" }), "High");
    chooseSelectOption(within(createDialog).getByRole("combobox", { name: "Save new ticket to workspace" }), "Engineering Syncs");
    fireEvent.change(within(createDialog).getByLabelText("Ticket title"), { target: { value: "Review shared SLOs" } });
    fireEvent.click(within(createDialog).getByRole("button", { name: "Create ticket" }));
    await waitFor(() =>
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          slug: "eng-syncs",
          expected_sha256: null,
          content: expect.stringMatching(/Review shared SLOs[\s\S]*priority: high|priority: high[\s\S]*Review shared SLOs/),
        }),
      ),
    );

    // Group By workspace swimlane via Swimlanes popover and click Focus workspace on Acme Client
    fireEvent.click(screen.getByRole("button", { name: "Board swimlanes" }));
    const lanesDialog = await screen.findByRole("dialog", { name: "Board swimlanes" });
    fireEvent.click(within(lanesDialog).getByRole("button", { name: "By workspace" }));
    const focusButtons = screen.getAllByRole("button", { name: "Focus workspace" });
    expect(focusButtons.length).toBeGreaterThanOrEqual(4);
    fireEvent.click(focusButtons[1]); // Acme Client (sorted after My workspace)
    await waitFor(() => expect(screen.getByText("Workspace: Acme Client")).toBeTruthy());
    expect(await screen.findByText("Ship Acme deck")).toBeTruthy();
    expect(screen.queryByText("Personal roadmap review")).toBeNull();
  });

  it("keeps healthy workspaces visible with a non-blocking notice when one workspace fails to load", async () => {
    mockListSharedMemberships.mockResolvedValue([
      { workspace_id: "broken-team", role: "owner" },
    ]);
    mockListWorkspaceTree.mockImplementation(async (scope?: { slug?: string }) => {
      if (scope?.slug === "broken-team") throw new Error("503 Service unavailable");
      return [TASK_1_PATH];
    });

    render(<TasksView onAskTina={vi.fn()} />);

    expect(await screen.findByText("Gửi báo cáo: Q4 cho khách hàng")).toBeTruthy();
    expect(screen.getByText(/Some workspaces could not be loaded: broken-team/i)).toBeTruthy();
  });
});
