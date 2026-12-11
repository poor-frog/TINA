/** Regression tests for Post-Review Đợt A frontend P1 fixes (#4, #5, #6, #7, #8):
 *  - #4: liveMeetings snapshot diff key includes meeting_type, decisions, action_items, questions, summary_claims, docs
 *  - #5: YAML multiline PyYAML continuation parsing (\xXX + \) + patchFrontmatterField cleanup + formatYamlScalar control chars
 *  - #6: useMeetingWorkspaceTasks skips other-meeting files, caps concurrency <= 6, prevents stale loadTasks rollback & duplicate promote
 *  - #7: Deep-link waits for meeting resolution; viewer shared workspace renders read-only; hidden/non-member skips 403 scan
 *  - #8: Renaming promoted recap action item updates in place with zero duplicate rows; Delete restricted to standalone tasks */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

const mockListWorkspaceTree = vi.fn();
const mockReadWorkspaceFile = vi.fn();
const mockReadWorkspaceDocument = vi.fn();
const mockSaveWorkspaceDocument = vi.fn();
const mockDeleteWorkspaceDocument = vi.fn();
const mockReadActiveSet = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: vi.fn(),
}));

vi.mock("../../surfaces/liveMeetings", async () => {
  const actual = await vi.importActual<typeof import("../../surfaces/liveMeetings")>(
    "../../surfaces/liveMeetings",
  );
  return {
    ...actual,
    fetchMeetingById: vi.fn().mockResolvedValue(null),
    refreshMeetings: vi.fn(),
    seedLiveMeetingFromResponse: vi.fn(),
    fetchDurableTranscript: vi.fn().mockResolvedValue({ lines: [], notes: [], recordings: [] }),
  };
});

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
  listWorkspaceTree: (...args: unknown[]) => mockListWorkspaceTree(...args),
  readWorkspaceFile: (...args: unknown[]) => mockReadWorkspaceFile(...args),
  readWorkspaceDocument: (...args: unknown[]) => mockReadWorkspaceDocument(...args),
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
  deleteWorkspaceDocument: (...args: unknown[]) => mockDeleteWorkspaceDocument(...args),
  listSharedMemberships: vi.fn().mockResolvedValue([]),
  readAttachedWorkspaces: vi.fn().mockResolvedValue({ active: "seed", slots: {} }),
  readActiveSet: (...args: unknown[]) => mockReadActiveSet(...args),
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

import { formatYamlScalar, patchFrontmatterField } from "../knowledgeFriendly";
import { parseMeetingTaskFrontmatter, buildMeetingTaskMarkdown } from "../useMeetingWorkspaceTasks";
import { MeetingDetailView } from "../MeetingDetailView";
import type { MeetingMock } from "../../surfaces/meetingModel";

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
    mentioned: [],
    summary: "Aligned on Đợt A backend & task store fixes.",
    actions: [],
    action_items: [
      { text: "Verify Floci rollout", owner: "Quang Thanh", segment_id: "seg-1", start_ms: 1000 },
    ],
    decisions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

describe("Post-Review Đợt A — Frontend P1 fixes (#4, #5, #6, #7, #8)", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockListWorkspaceTree.mockReset().mockResolvedValue([]);
    mockReadWorkspaceFile.mockReset().mockResolvedValue(null);
    mockReadWorkspaceDocument.mockReset().mockResolvedValue({
      content: "",
      sha256: "a".repeat(64),
      writable: true,
    });
    mockSaveWorkspaceDocument.mockReset().mockResolvedValue({
      sha256: "b".repeat(64),
      commit: null,
      commit_error: null,
    });
    mockDeleteWorkspaceDocument.mockReset().mockResolvedValue({ deleted: "" });
    mockReadActiveSet.mockReset().mockResolvedValue({ subject: "2", active: [] });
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

  it("fixes #4: liveMeetings snapshot diff key includes meeting_type and structured recap fields", () => {
    const src = fs.readFileSync(
      path.resolve(__dirname, "../../surfaces/liveMeetings.ts"),
      "utf8",
    );
    const keyBlock = src.match(/const key = \(items: MeetingMock\[\]\)[\s\S]*?\}\)\)\);/)?.[0] ?? "";
    expect(keyBlock).toContain("item.meeting_type");
    expect(keyBlock).toContain("item.summary_claims");
    expect(keyBlock).toContain("item.decisions");
    expect(keyBlock).toContain("item.action_items");
    expect(keyBlock).toContain("item.questions");
    expect(keyBlock).toContain("item.docs");
  });

  it("fixes #5: parses PyYAML-wrapped multiline voice tasks, patches without orphan continuations, and strips invalid YAML control chars", () => {
    const wrappedVoiceTask = [
      "---",
      "id: task/voice-abc",
      "meeting_id: 60",
      'owner: "2"',
      "status: open",
      'title: "C\\u1EADp nh\\u1EADt v\\xE0 ki\\u1EC3m tra \\',
      '  tri\\u1EC3n khai Floci"',
      "type: task",
      "---",
      "Body text.",
      "",
    ].join("\n");

    const parsed = parseMeetingTaskFrontmatter("kg/entities/task/voice-abc.md", wrappedVoiceTask);
    expect(parsed.title).toBe("Cập nhật và kiểm tra triển khai Floci");
    expect(parsed.meetingId).toBe("60");
    // Numeric user_id owner must not render as "@2"
    expect(parsed.assignee).toBeUndefined();

    const patched = patchFrontmatterField(wrappedVoiceTask, "title", "Cập nhật Floci mới");
    expect(patched).toContain("title: Cập nhật Floci mới");
    expect(patched).not.toContain("tri\\u1EC3n khai Floci");
    expect(patched).toContain("type: task");

    const sanitizedScalar = formatYamlScalar("Tab\there\u2028and\u0007bell");
    expect(sanitizedScalar).toBe("Tab here andbell");
    expect(sanitizedScalar).not.toMatch(/[\t\u2028\u0007]/);

    const md = buildMeetingTaskMarkdown({
      slug: "meeting-60-test",
      title: "Line1\tLine2\u2028Line3",
      meetingId: "60",
      status: "open",
    });
    expect(md).toContain("title: Line1 Line2 Line3");
  });

  it("fixes #6: skips other-meeting task files, caps read concurrency <= 6, and awaits initial load before promoting", async () => {
    const otherFiles = Array.from({ length: 15 }, (_, i) => `kg/entities/task/meeting-99-other-${i}.md`);
    const voiceFiles = Array.from({ length: 12 }, (_, i) => `kg/entities/task/voice-${i}.md`);
    const existingPromotedPath = "kg/entities/task/meeting-60-verify-floci-rollout-abcd1234.md";
    mockListWorkspaceTree.mockResolvedValue([...otherFiles, ...voiceFiles, existingPromotedPath]);

    let activeReads = 0;
    let peakReads = 0;
    const readPaths: string[] = [];
    let releaseFirstRead!: () => void;
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve;
    });

    const promotedContent = [
      "---",
      "id: task/meeting-60-verify-floci-rollout-abcd1234",
      "type: task",
      "title: Verify Floci rollout",
      "status: open",
      "state: open",
      "meeting_id: 60",
      "source_action_id: recap-act-seg-1-0",
      "---",
      "",
    ].join("\n");

    mockReadWorkspaceFile.mockImplementation(async (filePath: string) => {
      readPaths.push(filePath);
      activeReads += 1;
      peakReads = Math.max(peakReads, activeReads);
      try {
        if (filePath === existingPromotedPath) {
          await firstReadGate;
          return promotedContent;
        }
        await Promise.resolve();
        return "---\nid: task/other\ntype: task\ntitle: Unrelated\nstatus: open\nmeeting_id: 88\n---\n";
      } finally {
        activeReads -= 1;
      }
    });
    mockReadWorkspaceDocument.mockResolvedValue({
      content: promotedContent,
      sha256: "a".repeat(64),
      writable: true,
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

    // Click checkbox while initial loadTasks() is still suspended on existingPromotedPath
    await waitFor(() => expect(readPaths).toContain(existingPromotedPath));
    fireEvent.click(screen.getByRole("button", { name: /^Mark done/i }));

    // Release initial load -> promoteAndToggleActionItem must find existing file and CAS-update it instead of creating a duplicate
    releaseFirstRead();
    await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1));

    const saveCall = mockSaveWorkspaceDocument.mock.calls[0]?.[0] as { path: string; expected_sha256: string | null };
    expect(saveCall.path).toBe(existingPromotedPath);
    expect(saveCall.expected_sha256).toBe("a".repeat(64));

    // Must never read meeting-99-* files and never exceed concurrency cap of 6
    expect(readPaths.some((p) => p.includes("meeting-99-"))).toBe(false);
    expect(peakReads).toBeLessThanOrEqual(6);
  });

  it("fixes #7: skips scanning before deep-link meeting resolves, enforces readOnly for viewer shared workspace, and avoids 403 scans on hidden workspaces", async () => {
    // 1. Pre-load deep link: m is undefined -> must NOT scan personal workspace
    const { unmount } = render(
      <MeetingDetailView
        meetingId="60"
        meetings={[]}
        listLoaded={false}
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        onBack={() => undefined}
      />,
    );
    await Promise.resolve();
    expect(mockListWorkspaceTree).not.toHaveBeenCalled();
    unmount();

    // 2. Shared workspace where caller has viewer (write: false) role -> loads read-only, hides Add form & disables checkbox
    const sharedTaskPath = "kg/entities/task/meeting-60-shared-task-11112222.md";
    mockReadActiveSet.mockResolvedValue({
      subject: "2",
      active: [{ slug: "team-ws", repo: null, ref: null, role: "shared", path: "/ws/team-ws", write: false, primary: false }],
    });
    mockListWorkspaceTree.mockResolvedValue([sharedTaskPath]);
    mockReadWorkspaceFile.mockResolvedValue(
      "---\nid: task/meeting-60-shared\ntype: task\ntitle: Shared viewer task\nstatus: open\nmeeting_id: 60\n---\n",
    );

    const viewerRender = render(
      <MeetingDetailView
        meetingId="60"
        meetings={[makeMeeting({ workspace_id: "team-ws", shared: true, action_items: [] })]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Viewer User", firstName: "Viewer", email: "v@example.com", image: null }}
        onBack={() => undefined}
      />,
    );

    expect(await screen.findByText("Shared viewer task")).toBeTruthy();
    expect(screen.queryByLabelText("Add new action item")).toBeNull();
    expect((screen.getByRole("button", { name: /^Mark done/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /Delete action item/i })).toBeNull();
    viewerRender.unmount();

    // 3. Hidden / non-member shared workspace -> must NOT call listWorkspaceTree
    mockListWorkspaceTree.mockClear();
    mockReadActiveSet.mockResolvedValue({ subject: "2", active: [] });
    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[makeMeeting({ workspace_id: "hidden-ws", shared: true, action_items: [] })]}
        listLoaded
        wsConnected={false}
        meetingsOnly={false}
        canOpenTerminal={false}
        user={{ name: "Viewer User", firstName: "Viewer", email: "v@example.com", image: null }}
        onBack={() => undefined}
      />,
    );
    await waitFor(() => expect(mockReadActiveSet).toHaveBeenCalled());
    // Must never scan the hidden/inaccessible shared workspace slug
    expect(mockListWorkspaceTree).not.toHaveBeenCalledWith({ slug: "hidden-ws" });
  });

  it("fixes #8: renaming a promoted recap action item updates in place with zero duplicate rows and does not render Delete on promoted rows", async () => {
    const promotedPath = "kg/entities/task/meeting-60-verify-floci-rollout-abcd1234.md";
    const promotedDoc = [
      "---",
      "id: task/meeting-60-verify-floci-rollout-abcd1234",
      "type: task",
      "title: Verify Floci rollout",
      "status: done",
      "state: done",
      "meeting_id: 60",
      "source_action_id: recap-act-seg-1-0",
      "---",
      "",
    ].join("\n");

    mockListWorkspaceTree.mockResolvedValue([promotedPath]);
    mockReadWorkspaceFile.mockResolvedValue(promotedDoc);
    mockReadWorkspaceDocument.mockResolvedValue({
      content: promotedDoc,
      sha256: "a".repeat(64),
      writable: true,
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

    const editBtn = await screen.findByRole("button", { name: "Edit action item: Verify Floci rollout" });
    // Promoted recap row must NOT show broken Delete button
    expect(screen.queryByRole("button", { name: /Delete action item/i })).toBeNull();

    fireEvent.click(editBtn);
    fireEvent.change(screen.getByLabelText("Edit action item"), {
      target: { value: "Verify Floci rollout in us-east-1" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));

    expect(await screen.findByText("Verify Floci rollout in us-east-1")).toBeTruthy();
    // Old recap title must NOT remain as a duplicate row
    expect(screen.queryByText("Verify Floci rollout")).toBeNull();
  });
});
