/** Regression & security tests for Intelligent UI Stage 2B (incl. all 5 P0 + 10 P1 + 8 P2 fixes):
 *  - TaskChecklist (path safety, case-insensitive INDEX/LOG block, workspace fail-closed + dedupe, 404 delete,
 *    stale rollback protection, pathless & path-scoped 2-way `tina:tasks-changed` sync, allowEntityNavigation gate)
 *  - TaskDraftForm (zero auto-submit, writable workspace selector + zero-writable/error gating, ISO date validation,
 *    taint banner, OpenUI fence strip, Expand Modal <-> Inline sync, Sibling Tabs isolation, sessionStorage reload lock)
 *  - RoutineDraftForm (5-field cron + impossible calendar dates, Linux ZoneInfo IANA validation, empty TZ/name/prompt,
 *    `scheduled: false` warning, `tina:routines-changed` + `onWorkspaceMutated`, clean footer copy)
 *  - Real TINA taint detection (reach_*, WebSearch, multi-agent, ops/approvals, session-cumulative, safe mcp__tina-workspace__*)
 *  - YAML 1.1 scalar escaping (`=`, `<<`), `\u0085` title stripping, blockquote/list/nested fence Markdown export,
 *    and ToolResultCards `seed` alignment. */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act, within } from "@testing-library/react";
import { createParser } from "@openuidev/react-lang";
import { OPEN_ENTITY_EVENT, OPEN_VIEW_EVENT, type OpenViewDetail } from "../../../canvas/actions";
import { ROUTINES_CHANGED_EVENT } from "../../../surfaces/routinesApi";
import { formatYamlScalar } from "../../knowledgeFriendly";
import { TaskListCard } from "../../ToolResultCards";
import {
  TASKS_CHANGED_EVENT,
  createStandaloneTask,
  isSafeTaskPath,
  isValidIsoDate,
  resolveTaskWorkspaceTarget,
  saveTaskDoneToggle,
} from "../../taskMutations";
import { ChatMarkdown } from "../ChatMarkdown";
import { OPENUI_SAVED_STORAGE_KEY } from "../OpenUiForms";
import { TINA_OPENUI_ACTION_NAMES, TINA_OPENUI_COMPONENT_NAMES, tinaOpenUiLibrary } from "../library";
import {
  canonicalizeIanaTimezone,
  describeCronSchedule,
  isExternalTaintedTurn,
  isSessionExternalTainted,
  isValidIanaTimezone,
  normalizeRoutineTimezone,
  openuiToMarkdown,
  validateCronExpression,
} from "../openuiGuard";

const mockReadWorkspaceDocument = vi.fn();
const mockSaveWorkspaceDocument = vi.fn();
const mockReadActiveSet = vi.fn();
const mockCreateWorkspaceRoutine = vi.fn();

vi.mock("../../../surfaces/workspaceApi", () => ({
  readWorkspaceDocument: (...args: unknown[]) => mockReadWorkspaceDocument(...args),
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
  readActiveSet: (...args: unknown[]) => mockReadActiveSet(...args),
}));

vi.mock("../../../surfaces/routinesApi", () => ({
  ROUTINES_CHANGED_EVENT: "tina:routines-changed",
  createWorkspaceRoutine: (...args: unknown[]) => mockCreateWorkspaceRoutine(...args),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
  mockReadWorkspaceDocument.mockReset();
  mockSaveWorkspaceDocument.mockReset();
  mockReadActiveSet.mockReset();
  mockCreateWorkspaceRoutine.mockReset();
});

const STAGE2B_PROGRAM = [
  'root = Canvas("Sprint Action Cockpit", [cl, tf, rf], "Review and confirm before saving", "Stage 2B")',
  'cl = TaskChecklist([TaskCheckItem("Ship Stage 2B", "kg/entities/task/ship-2b.md", false, null, "high", "2026-12-25"), TaskCheckItem("Ship Stage 2B Duplicate", "kg/entities/task/ship-2b.md", false), TaskCheckItem("Audit security", "kg/entities/task/audit-sec.md", true, "eng", "medium"), TaskCheckItem("Blocked global", "kg/entities/task/global-task.md", false, "_global"), TaskCheckItem("Blocked traversal", "../secrets.md", false), TaskCheckItem("Blocked index", "kg/entities/task/INDEX.md", false)], "Open Sprint Tasks")',
  'tf = TaskDraftForm("Prepare Q1 release notes", "2026-12-30", "high", "eng", "Cover Stage 2A & 2B highlights.")',
  'rf = RoutineDraftForm("Weekday Standup Digest", "0 9 * * 1-5", "Summarize overdue tasks and yesterday meeting action items in Vietnamese.", "Asia/Saigon")',
].join("\n");

describe("Intelligent UI Stage 2B — Schema, Validators, Taint & Contracts", () => {
  it("registers 33 components and strictly 5 safe actions (never @CreateTask / @CreateRoutine)", () => {
    expect(TINA_OPENUI_COMPONENT_NAMES).toHaveLength(33);
    expect(TINA_OPENUI_ACTION_NAMES).toEqual(["OpenEntity", "OpenMeeting", "OpenView", "CopyText", "AskFollowUp"]);
    const parser = createParser(tinaOpenUiLibrary.toJSONSchema(), tinaOpenUiLibrary.root);
    const res = parser.parse(STAGE2B_PROGRAM);
    expect(res.meta.errors).toEqual([]);
    expect(res.root?.typeName).toBe("Canvas");
  });

  it("enforces fail-closed workspace slugs (120 chars, rejects _global/_system, preserves seed), case-insensitive INDEX/LOG, YAML 1.1 & control chars (P0-3, P1-3, P2-2, P2-3)", async () => {
    // P2-2: case-insensitive index.md / log.md blocked
    expect(isSafeTaskPath("kg/entities/task/demo-1234.md")).toBe("kg/entities/task/demo-1234.md");
    expect(isSafeTaskPath("kg/entities/task/index.md")).toBeNull();
    expect(isSafeTaskPath("kg/entities/task/INDEX.md")).toBeNull();
    expect(isSafeTaskPath("kg/entities/task/LOG.md")).toBeNull();
    expect(isSafeTaskPath("notes/foo.md")).toBeNull();
    expect(isSafeTaskPath("../kg/entities/task/a.md")).toBeNull();

    // P0-3: fail-closed workspace resolution
    expect(resolveTaskWorkspaceTarget(undefined)).toEqual({ ok: true, workspace: "personal" });
    expect(resolveTaskWorkspaceTarget("Personal")).toEqual({ ok: true, workspace: "personal" });
    expect(resolveTaskWorkspaceTarget("SEED")).toEqual({ ok: true, workspace: "seed", slug: "seed" });
    expect(resolveTaskWorkspaceTarget("a".repeat(120))).toEqual({
      ok: true,
      workspace: "a".repeat(120),
      slug: "a".repeat(120),
    });
    expect(resolveTaskWorkspaceTarget("a".repeat(121)).ok).toBe(false);
    expect(resolveTaskWorkspaceTarget("_global").ok).toBe(false);
    expect(resolveTaskWorkspaceTarget("_system").ok).toBe(false);
    expect(resolveTaskWorkspaceTarget("_custom").ok).toBe(false);
    expect(resolveTaskWorkspaceTarget("team..evil").ok).toBe(false);
    expect(resolveTaskWorkspaceTarget("team/sub").ok).toBe(false);

    // P1-3: YAML 1.1 special tokens & \u0085 title rejection
    expect(formatYamlScalar("=")).toBe('"="');
    expect(formatYamlScalar("<<")).toBe('"<<"');
    expect(formatYamlScalar("---")).toBe('"---"');
    expect(formatYamlScalar("...")).toBe('"..."');
    await expect(createStandaloneTask({ title: "\u0085\u2028\u2029" })).rejects.toThrow("Task title is required.");
    await expect(createStandaloneTask({ title: "Demo", workspace: "_global" })).rejects.toThrow(
      /System and global workspaces/i,
    );

    // P2-3: commit_message sanitized + missing frontmatter throws + idempotent same-second toggle succeeds
    mockReadWorkspaceDocument.mockResolvedValueOnce({
      path: "kg/entities/task/a.md",
      content: "# No frontmatter\n",
      sha256: "sha-0",
      writable: true,
    });
    await expect(
      saveTaskDoneToggle({ path: "kg/entities/task/a.md", title: "Bad", nextDone: true }),
    ).rejects.toThrow("Task file is missing valid frontmatter.");

    mockReadWorkspaceDocument.mockResolvedValueOnce({
      path: "kg/entities/task/a.md",
      content: "---\nid: task/a\ntitle: Clean\nstatus: open\nstate: open\n---\nBody\n",
      sha256: "sha-1",
      writable: true,
    });
    mockSaveWorkspaceDocument.mockResolvedValueOnce({ sha256: "sha-2", commit: "c", commit_error: null });
    await saveTaskDoneToggle({
      path: "kg/entities/task/a.md",
      workspace: "seed",
      title: "Line1\r\nLine2\u0085End",
      nextDone: true,
    });
    expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: "seed",
        commit_message: "Complete task: Line1 Line2 End",
      }),
    );
  });

  it("validates cron impossible dates, Linux ZoneInfo timezones, and real TINA taint + session accumulation (P0-1, P1-4)", () => {
    expect(isValidIsoDate("2026-12-25")).toBe(true);
    expect(isValidIsoDate("2026-02-31")).toBe(false);
    expect(isValidIsoDate("2026-13-01")).toBe(false);

    // P1-4: cron + impossible calendar dates
    expect(validateCronExpression("0 9 * * 1-5")).toEqual({ ok: true, normalized: "0 9 * * 1-5" });
    expect(describeCronSchedule("0 9 * * 1-5")).toBe("Every weekday (Mon–Fri) at 09:00");
    expect(describeCronSchedule("*/15 * * * *")).toBe("Every 15 minutes");
    expect(describeCronSchedule("30 8 * * *")).toBe("Daily at 08:30");
    expect(validateCronExpression("0 9 31 2 *").ok).toBe(false);
    expect(validateCronExpression("0 9 31 4,6,9,11 *").ok).toBe(false);
    expect(validateCronExpression("0 9 29 2 *").ok).toBe(true);
    expect(validateCronExpression("0 9 * *").ok).toBe(false);
    expect(validateCronExpression("0 9 * * * *").ok).toBe(false);
    expect(validateCronExpression("65 9 * * *").ok).toBe(false);
    expect(validateCronExpression("0 9 * * 1-5\nrm -rf").ok).toBe(false);

    // P1-4: Linux ZoneInfo-compatible IANA timezone checks
    expect(normalizeRoutineTimezone("Asia/Saigon")).toBe("Asia/Ho_Chi_Minh");
    expect(canonicalizeIanaTimezone("asia/ho_chi_minh")).toBe("Asia/Ho_Chi_Minh");
    expect(canonicalizeIanaTimezone("+07:00")).toBeNull();
    expect(isValidIanaTimezone("Asia/Ho_Chi_Minh")).toBe(true);
    expect(isValidIanaTimezone("UTC")).toBe(true);
    expect(isValidIanaTimezone("+07:00")).toBe(false);
    expect(isValidIanaTimezone("asia/ho_chi_minh")).toBe(false);
    expect(isValidIanaTimezone("utc")).toBe(false);
    expect(isValidIanaTimezone("Mars/Olympus")).toBe(false);

    // P0-1: Real TINA tainting tools + safe internal workspace MCP exemption + session accumulation
    expect(isExternalTaintedTurn([{ url: "https://example.com" }], [])).toBe(true);
    expect(isExternalTaintedTurn([], [{ tool: "reach_web_search" }])).toBe(true);
    expect(isExternalTaintedTurn([], [{ tool: "reach_github_read" }])).toBe(true);
    expect(isExternalTaintedTurn([], [{ tool: "WebSearch" }])).toBe(true);
    expect(isExternalTaintedTurn([], [{ tool: "sync_meeting_tasks" }])).toBe(true);
    expect(isExternalTaintedTurn([], [{ tool: "consult_web_researcher" }])).toBe(true);
    expect(isExternalTaintedTurn([], [{ tool: "agent_public_gatherer" }])).toBe(true);
    expect(isExternalTaintedTurn([], [{ tool: "mcp__tina-reach__web_search" }])).toBe(true);
    expect(isExternalTaintedTurn([], [{ tool: "mcp__tina-workspace__search_transcript" }])).toBe(true);
    expect(isExternalTaintedTurn([], [], { ops: ["Using reach_web_read on docs"] })).toBe(true);
    expect(isExternalTaintedTurn([], [], { approvals: [{ approval_id: "a1" }] })).toBe(true);
    // Safe internal workspace tools must NOT trigger false taint
    expect(isExternalTaintedTurn([], [{ tool: "list_tasks" }])).toBe(false);
    expect(isExternalTaintedTurn([], [{ tool: "mcp__tina-workspace__list_tasks" }])).toBe(false);
    expect(isExternalTaintedTurn([], [{ tool: "mcp__tina_workspace__read_wiki" }])).toBe(false);

    // Session-cumulative taint propagates from earlier turn to later clean-looking turn
    expect(
      isSessionExternalTainted(
        [
          { toolSteps: [{ tool: "reach_web_search" }] },
          { toolSteps: [{ tool: "list_tasks" }] },
        ],
        1,
      ),
    ).toBe(true);
  });

  it("serializes Stage 2B to Markdown safely: strips blockquote/list/CR/nested openui fences & filters unsafe checklist paths (P1-2, P2-1)", () => {
    const md = openuiToMarkdown(`\`\`\`openui\n${STAGE2B_PROGRAM}\n\`\`\``);
    expect(md).toContain("- [ ] **Ship Stage 2B** (high · due 2026-12-25) — `kg/entities/task/ship-2b.md`");
    expect(md).toContain("- [x] **Audit security** (medium) — `kg/entities/task/audit-sec.md` [eng]");
    // P2-1: unsafe/blocked items excluded from exported Markdown
    expect(md).not.toContain("../secrets.md");
    expect(md).not.toContain("INDEX.md");
    expect(md).not.toContain("global-task.md");
    expect(md).toContain("#### Draft Task: Prepare Q1 release notes");
    expect(md).toContain("- **Priority:** high");
    expect(md).toContain("#### Draft Routine: Weekday Standup Digest");
    expect(md).toContain("- **Schedule:** `0 9 * * 1-5` (Asia/Saigon)");
    expect(md).not.toContain("root = Canvas");

    // P1-2: blockquoted & list-prefixed fences + CR line endings + nested openui in notes/prompt + multiline quote
    const blockquoted = "> ```openui\r> root = Canvas(\"Q\", [rf])\r> rf = RoutineDraftForm(\"R\", \"0 9 * * *\", \"Line 1\\nLine 2\\n```openui\\nroot = Canvas(\\\"X\\\", [t])\\nt = TextBlock(\\\"Clean\\\")\\n```\")\r> ```";
    const mdBq = openuiToMarkdown(blockquoted);
    expect(mdBq).not.toContain("```openui");
    expect(mdBq).toContain("> Line 1\n> Line 2");
    expect(mdBq).toContain("> Clean");
  });
});

describe("Intelligent UI Stage 2B — TaskChecklist Mutations, 404, Sync & Navigation Gate", () => {
  it("deduplicates rows, blocks unsafe paths/workspaces, toggles optimistically, handles 404 & 409, and respects allowEntityNavigation=false (P0-3, P1-7, P2-6)", async () => {
    mockReadActiveSet.mockResolvedValue({ active: [] });
    mockReadWorkspaceDocument.mockResolvedValue({
      path: "kg/entities/task/ship-2b.md",
      content: "---\nid: task/ship-2b\ntype: task\ntitle: Ship Stage 2B\nstatus: open\nstate: open\n---\nBody\n",
      sha256: "sha-1",
      writable: true,
    });
    mockSaveWorkspaceDocument.mockResolvedValue({ sha256: "sha-2", commit: "c1", commit_error: null });

    const events: unknown[] = [];
    const onChanged = (e: Event) => events.push((e as CustomEvent).detail);
    const onWorkspaceMutated = vi.fn();
    const onCanvasSaved = vi.fn();
    window.addEventListener(TASKS_CHANGED_EVENT, onChanged);

    try {
      const { rerender } = render(
        <ChatMarkdown
          canMutate={false}
          allowEntityNavigation={false}
          onCanvasSaved={onCanvasSaved}
          onWorkspaceMutated={onWorkspaceMutated}
        >
          {`\`\`\`openui\n${STAGE2B_PROGRAM}\n\`\`\``}
        </ChatMarkdown>,
      );
      await waitFor(() => expect(screen.getByTestId("openui-task-checklist")).toBeTruthy());
      // Unsafe paths, _global workspace, and duplicate path are ALL dropped!
      expect(screen.queryByText("Blocked traversal")).toBeNull();
      expect(screen.queryByText("Blocked index")).toBeNull();
      expect(screen.queryByText("Blocked global")).toBeNull();
      expect(screen.queryByText("Ship Stage 2B Duplicate")).toBeNull();
      expect(screen.getByText("1 / 2 done")).toBeTruthy();

      // P2-6: allowEntityNavigation=false disables task title button
      expect((screen.getByRole("button", { name: "Ship Stage 2B" }) as HTMLButtonElement).disabled).toBe(true);

      rerender(
        <ChatMarkdown
          canMutate
          allowEntityNavigation
          onCanvasSaved={onCanvasSaved}
          onWorkspaceMutated={onWorkspaceMutated}
        >
          {`\`\`\`openui\n${STAGE2B_PROGRAM}\n\`\`\``}
        </ChatMarkdown>,
      );
      const cb = screen.getByRole("checkbox", { name: 'Mark "Ship Stage 2B" as done' }) as HTMLInputElement;
      fireEvent.click(cb);
      await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1));
      expect(cb.checked).toBe(true);
      expect(onWorkspaceMutated).toHaveBeenCalledTimes(1);
      // P1-9: mutation MUST NOT call onCanvasSaved("")
      expect(onCanvasSaved).not.toHaveBeenCalled();

      // 409 rollback
      mockSaveWorkspaceDocument.mockRejectedValueOnce(Object.assign(new Error("Conflict"), { status: 409 }));
      fireEvent.click(cb);
      await waitFor(() => expect(cb.checked).toBe(true));

      // 2-way external event
      act(() => {
        window.dispatchEvent(
          new CustomEvent(TASKS_CHANGED_EVENT, {
            detail: { source: "tasks-view", path: "kg/entities/task/ship-2b.md", workspace: "personal", done: false },
          }),
        );
      });
      await waitFor(() => expect(cb.checked).toBe(false));

      // 404 marks row Removed and disables checkbox
      mockReadWorkspaceDocument.mockRejectedValueOnce(Object.assign(new Error("Not found"), { status: 404 }));
      fireEvent.click(cb);
      await waitFor(() => expect(cb.disabled).toBe(true));
      expect(screen.getByText("Removed")).toBeTruthy();
      expect(events.some((e) => (e as { deleted?: boolean })?.deleted === true)).toBe(true);
    } finally {
      window.removeEventListener(TASKS_CHANGED_EVENT, onChanged);
    }
  });

  it("aligns ToolResultCards seed workspace between title navigation and checkbox toggle (P0-3)", async () => {
    mockReadWorkspaceDocument.mockResolvedValueOnce({
      path: "kg/entities/task/seed-task.md",
      content: "---\nid: task/seed-task\ntitle: Seed Item\nstatus: open\nstate: open\n---\nBody\n",
      sha256: "s1",
      writable: true,
    });
    mockSaveWorkspaceDocument.mockResolvedValueOnce({ sha256: "s2", commit: "c", commit_error: null });
    const opened: unknown[] = [];
    const onOpen = (e: Event) => opened.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_ENTITY_EVENT, onOpen);
    try {
      render(
        <TaskListCard
          payload={{
            kind: "task_list",
            version: 1,
            workspace: "*",
            total: 1,
            truncated: false,
            items: [
              {
                id: "t1",
                path: "kg/entities/task/seed-task.md",
                workspace: "seed",
                title: "Seed Item",
                status: "open",
                done: false,
              },
            ],
          }}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Seed Item" }));
      expect(opened).toEqual([{ path: "kg/entities/task/seed-task.md", slug: "seed" }]);

      fireEvent.click(screen.getByRole("checkbox", { name: /Mark "Seed Item" as done/i }));
      await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1));
      expect(mockReadWorkspaceDocument).toHaveBeenCalledWith("kg/entities/task/seed-task.md", { slug: "seed" });
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledWith(expect.objectContaining({ slug: "seed" }));
    } finally {
      window.removeEventListener(OPEN_ENTITY_EVENT, onOpen);
    }
  });
});

describe("Intelligent UI Stage 2B — Modal Sync, Tabs Isolation, Workspace Guards & Routine Contracts", () => {
  it("syncs Expand Modal <-> Inline TaskDraftForm, prevents duplicate save, and persists Saved lock across remount via sessionStorage (P0-4, P1-1, P2-5)", async () => {
    mockReadActiveSet.mockResolvedValue({
      subject: "u1",
      active: [
        { slug: "seed", repo: null, ref: null, role: "private", path: "/ws", write: true, primary: true, name: "Personal" },
        { slug: "eng", repo: null, ref: null, role: "shared", path: "/ws/eng", write: true, primary: false, name: "Engineering" },
        { slug: "readonly-team", repo: null, ref: null, role: "shared", path: "/ws/ro", write: false, primary: false, name: "Read Only" },
        { slug: "_global", repo: null, ref: null, role: "global", path: "/ws/global", write: true, primary: false, name: "Global" },
      ],
    });
    mockSaveWorkspaceDocument.mockResolvedValue({ sha256: "new-sha", commit: "c2", commit_error: null });

    const openedEntities: unknown[] = [];
    const onOpenEntity = (e: Event) => openedEntities.push((e as CustomEvent).detail);
    window.addEventListener(OPEN_ENTITY_EVENT, onOpenEntity);

    try {
      const { unmount } = render(
        <div className="tina-web">
          <ChatMarkdown canMutate tainted>{`\`\`\`openui\n${STAGE2B_PROGRAM}\n\`\`\``}</ChatMarkdown>
        </div>,
      );
      await waitFor(() => expect(screen.getByRole("option", { name: "Engineering" })).toBeTruthy());
      expect(screen.queryByRole("option", { name: "Read Only" })).toBeNull();
      expect(screen.queryByRole("option", { name: "Global" })).toBeNull();

      // P1-1: Primary CTA uses defined CSS class (actionBtnPrimary)
      const saveTaskBtn = screen.getByRole("button", { name: "Save Task" });
      expect(saveTaskBtn.className).toMatch(/actionBtnPrimary/);

      // Edit notes inline, then open Expand Modal
      const notesInput = screen.getByLabelText("Notes") as HTMLTextAreaElement;
      fireEvent.change(notesInput, {
        target: { value: 'Summary\n```openui\nroot = Canvas("Nested", [t])\nt = TextBlock("Clean text")\n```' },
      });

      fireEvent.click(screen.getByRole("button", { name: "Expand interactive view" }));
      const modal = await screen.findByTestId("openui-expand-modal");
      // Shared store: readActiveSet was NOT re-fetched on modal mount, and edited notes carried into modal!
      expect(mockReadActiveSet).toHaveBeenCalledTimes(1);
      expect((within(modal).getByLabelText("Notes") as HTMLTextAreaElement).value).toContain("Clean text");

      // Submit inside modal -> closes modal -> inline ALSO reflects Saved state (zero duplicate Save button!)
      fireEvent.click(within(modal).getByRole("button", { name: "Save Task" }));
      await waitFor(() => expect(within(modal).getByTestId("openui-task-draft-saved")).toBeTruthy());
      expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1);
      const saved = mockSaveWorkspaceDocument.mock.calls[0]?.[0] as { path: string; content: string; slug?: string };
      expect(saved.slug).toBe("eng");
      expect(saved.content).not.toContain("```openui");
      expect(saved.content).toContain("Clean text");

      fireEvent.keyDown(window, { key: "Escape" });
      await waitFor(() => expect(screen.queryByTestId("openui-expand-modal")).toBeNull());
      expect(screen.getByTestId("openui-task-draft-saved")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Save Task" })).toBeNull();

      // P2-5: Remounting same block restores Saved state from sessionStorage
      expect(window.sessionStorage.getItem(OPENUI_SAVED_STORAGE_KEY)).toContain(saved.path);
      unmount();

      render(
        <div className="tina-web">
          <ChatMarkdown canMutate tainted>{`\`\`\`openui\n${STAGE2B_PROGRAM}\n\`\`\``}</ChatMarkdown>
        </div>,
      );
      await waitFor(() => expect(screen.getByTestId("openui-task-draft-saved")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Open Task" }));
      expect(openedEntities).toEqual([{ path: saved.path, slug: "eng" }]);
    } finally {
      window.removeEventListener(OPEN_ENTITY_EVENT, onOpenEntity);
    }
  });

  it("isolates sibling Tabs with TaskDraftForm at index 0 and restores Tab 1 Saved state on switch back (P0-5)", async () => {
    mockReadActiveSet.mockResolvedValue({ active: [] });
    mockSaveWorkspaceDocument.mockResolvedValue({ sha256: "s-tab", commit: "c", commit_error: null });

    const tabbedProgram = [
      'root = Canvas("Two Tasks", [tabs])',
      'tabs = Tabs([TabItem("Alpha", [f1]), TabItem("Beta", [f2])])',
      'f1 = TaskDraftForm("Alpha Deliverable", "2026-12-20", "high")',
      'f2 = TaskDraftForm("Beta Deliverable", "2026-12-22", "low")',
    ].join("\n");

    render(<ChatMarkdown canMutate>{`\`\`\`openui\n${tabbedProgram}\n\`\`\``}</ChatMarkdown>);
    await waitFor(() => expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Alpha Deliverable"));

    fireEvent.click(screen.getByRole("button", { name: "Save Task" }));
    await waitFor(() => expect(screen.getByTestId("openui-task-draft-saved")).toBeTruthy());

    // Switch to Tab 2 -> must render fresh editable Beta form, NEVER hijacked by Tab 1 Saved state!
    fireEvent.click(screen.getByRole("tab", { name: "Beta" }));
    await waitFor(() => expect((screen.getByLabelText("Title") as HTMLInputElement).value).toBe("Beta Deliverable"));
    expect(screen.getByRole("button", { name: "Save Task" })).toBeTruthy();

    // Switch back to Tab 1 -> remembers Tab 1 Saved lock!
    fireEvent.click(screen.getByRole("tab", { name: "Alpha" }));
    await waitFor(() => expect(screen.getByTestId("openui-task-draft-saved")).toBeTruthy());
  });

  it("disables TaskDraftForm Save when zero writable workspaces exist or readActiveSet fails (P1-6)", async () => {
    mockReadActiveSet.mockResolvedValueOnce({
      subject: "u1",
      active: [
        { slug: "ro-team", repo: null, ref: null, role: "shared", path: "/ws/ro", write: false, primary: false, name: "RO Team" },
        { slug: "_global", repo: null, ref: null, role: "global", path: "/ws/g", write: true, primary: false, name: "Global" },
      ],
    });
    const simpleForm = 'root = Canvas("T", [f])\nf = TaskDraftForm("Blocked Task")';
    const { unmount } = render(<ChatMarkdown canMutate>{`\`\`\`openui\n${simpleForm}\n\`\`\``}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByText("No writable workspace available.")).toBeTruthy());
    expect((screen.getByRole("button", { name: "Save Task" }) as HTMLButtonElement).disabled).toBe(true);
    unmount();

    mockReadActiveSet.mockRejectedValueOnce(new Error("Gateway unreachable"));
    render(<ChatMarkdown canMutate>{`\`\`\`openui\n${simpleForm}\n\`\`\``}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect((screen.getByRole("button", { name: "Save Task" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("enforces RoutineDraftForm strict TZ/cron/copy, dispatches tina:routines-changed + onWorkspaceMutated, and warns on scheduled: false (P1-4, P1-8, P1-10)", async () => {
    mockReadActiveSet.mockResolvedValue({ active: [] });
    mockCreateWorkspaceRoutine.mockResolvedValue({
      id: "r-standup",
      path: "routines/weekday-standup-digest.md",
      scheduled: false,
    });

    const openedViews: OpenViewDetail[] = [];
    const onOpenView = (e: Event) => openedViews.push((e as CustomEvent<OpenViewDetail>).detail);
    let routinesChangedCount = 0;
    const onRoutinesChanged = () => { routinesChangedCount += 1; };
    const onWorkspaceMutated = vi.fn();
    window.addEventListener(OPEN_VIEW_EVENT, onOpenView);
    window.addEventListener(ROUTINES_CHANGED_EVENT, onRoutinesChanged);

    try {
      render(
        <ChatMarkdown canMutate tainted onWorkspaceMutated={onWorkspaceMutated}>
          {`\`\`\`openui\n${STAGE2B_PROGRAM}\n\`\`\``}
        </ChatMarkdown>,
      );
      await waitFor(() => expect(screen.getByTestId("openui-routine-draft-form")).toBeTruthy());

      // P1-10: no raw backticks in footer copy
      expect(screen.queryByText(/run_now: false/)).toBeNull();
      expect(screen.getByText("Saves enabled for future runs without running immediately.")).toBeTruthy();

      const tzInput = screen.getByLabelText("IANA time zone") as HTMLInputElement;
      const cronInput = screen.getByLabelText("Cron schedule (5-field)") as HTMLInputElement;
      const saveBtn = screen.getByRole("button", { name: "Save Routine" }) as HTMLButtonElement;
      expect(tzInput.value).toBe("Asia/Ho_Chi_Minh");

      // P1-4: empty TZ, numeric offset +07:00, lowercase TZ, and Feb 31 cron all disable Save
      fireEvent.change(tzInput, { target: { value: "" } });
      expect(saveBtn.disabled).toBe(true);
      fireEvent.change(tzInput, { target: { value: "+07:00" } });
      expect(saveBtn.disabled).toBe(true);
      fireEvent.change(tzInput, { target: { value: "asia/ho_chi_minh" } });
      expect(saveBtn.disabled).toBe(true);
      fireEvent.change(tzInput, { target: { value: "Asia/Ho_Chi_Minh" } });

      fireEvent.change(cronInput, { target: { value: "0 9 31 2 *" } });
      expect(saveBtn.disabled).toBe(true);
      expect(screen.getByText(/Impossible calendar date/i)).toBeTruthy();

      fireEvent.change(cronInput, { target: { value: "0 9 * * 1-5" } });
      expect(saveBtn.disabled).toBe(false);
      fireEvent.click(saveBtn);

      // P1-4 & P1-8: scheduled: false shows warning state, dispatches tina:routines-changed, calls onWorkspaceMutated
      await waitFor(() => expect(screen.getByTestId("openui-routine-draft-saved")).toBeTruthy());
      expect(screen.getByText(/Routine saved \(not scheduled\)/i)).toBeTruthy();
      expect(routinesChangedCount).toBe(1);
      expect(onWorkspaceMutated).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Open Routines" }));
      expect(openedViews).toEqual([{ view: "routines" }]);
    } finally {
      window.removeEventListener(OPEN_VIEW_EVENT, onOpenView);
      window.removeEventListener(ROUTINES_CHANGED_EVENT, onRoutinesChanged);
    }
  });

  it("disables TaskChecklist toggles and renders taint notice when external context is tainted (P0-3)", async () => {
    const checklistOnly = [
      'root = Canvas("Brief", [cl])',
      'cl = TaskChecklist([TaskCheckItem("Approve production deploy", "kg/entities/task/deploy.md", false)], "Tasks")',
    ].join("\n");
    render(
      <ChatMarkdown canMutate tainted>
        {`\`\`\`openui\n${checklistOnly}\n\`\`\``}
      </ChatMarkdown>,
    );
    await waitFor(() => expect(screen.getByTestId("openui-task-checklist")).toBeTruthy());
    expect(screen.getByText(/checklist toggles are disabled/i)).toBeTruthy();
    const box = screen.getByRole("checkbox", { name: /Approve production deploy/i }) as HTMLInputElement;
    expect(box.disabled).toBe(true);
    fireEvent.click(box);
    expect(mockSaveWorkspaceDocument).not.toHaveBeenCalled();
  });
});
