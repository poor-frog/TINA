/** Regression tests for Meeting Center Pane Gói 3 (Layout Container Queries, CSS Tokens, Live Assist & A11y):
 *  - #16: centerMain container queries exist in CSS and AI Skills output supports Expand / Collapse
 *  - #17: Platform fallback does not render a person WebAvatar or duplicate platform label; no hard docMetaSep bars
 *  - #18: Zero undefined --mt-* CSS variables in meetingDetail.module.css and no dead border-color on .outlineTime:hover
 *  - #19: LiveAssistRunningView uses <section> (no nested <main>), SVG icons (no ◇/✎/⌄/›), and explicit Save/Cancel (no blur auto-save)
 *  - #21: WAI-ARIA tablist/tabpanel linking + Arrow/Home/End keyboard navigation, uniform <h2> section hierarchy, aria-pressed on task filters */
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/react";

const mockStreamChatTurn = vi.fn();

vi.mock("../../surfaces/chatStream", () => ({
  streamChatTurn: (...args: unknown[]) => mockStreamChatTurn(...args),
}));

vi.mock("../../surfaces/liveMeetings", () => ({
  fetchMeetingById: vi.fn().mockResolvedValue(null),
  refreshMeetings: vi.fn(),
  seedLiveMeetingFromResponse: vi.fn(),
  fetchDurableTranscript: vi.fn().mockResolvedValue({ lines: [], notes: [], recordings: [] }),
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

import { MeetingDetailView } from "../MeetingDetailView";
import { LiveAssistRunningView } from "../../surfaces/LiveAssistRunningView";
import type { MeetingMock } from "../../surfaces/meetingModel";
import type { LiveMeetingStateSnapshot } from "../../surfaces/liveMeetingStateApi";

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
    docs: [{ title: "brief-60", path: "brief-60.md", workspace: "seed" }],
    mentioned: ["Floci"],
    summary: "Reviewed Gói 3 deliverables and verified rollout.",
    actions: [{ id: "1", label: "Ship Gói 3", detail: "Deploy terminal after verification" }],
    decisions: [{ text: "Adopt container queries for center pane" }],
    chapters: [{ title: "Kickoff", summary: "Aligned on scope", start_ms: 10000 }],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

describe("Meeting Center Pane Gói 3 — Layout, Tokens, Live Assist & A11y", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockStreamChatTurn.mockReset();
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ items: [], workspaces: [] }),
      text: async () => "{}",
    } as Response);
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("fixes #16 & #18: defines container queries on .centerMain, zero undefined --mt-* CSS vars, and no dead border-color on .outlineTime:hover", () => {
    const cssPath = path.resolve(__dirname, "../meetingDetail.module.css");
    const css = fs.readFileSync(cssPath, "utf8");

    expect(css).toContain("container-type: inline-size;");
    expect(css).toContain("container-name: center-main;");
    expect(css).toContain("@container center-main (max-width: 620px)");
    expect(css).toContain("@container center-main (max-width: 560px)");

    const defined = new Set([...css.matchAll(/(--mt-[a-z0-9-]+)\s*:/g)].map((m) => m[1]));
    const undefinedVars: string[] = [];
    for (const m of css.matchAll(/var\((--mt-[a-z0-9-]+)(?:,[^)]+)?\)/g)) {
      if (!defined.has(m[1])) undefinedVars.push(m[1]);
    }
    expect(undefinedVars).toEqual([]);

    const outlineHoverBlock = css.match(/\.outlineTime:hover\s*\{[^}]*\}/)?.[0] ?? "";
    expect(outlineHoverBlock).not.toContain("border-color");
    expect(css).toContain(".sidePanelExpanded .citeScopeBar");
    expect(css).toContain(".sidePanelExpanded .sideFoot > *");
  });

  it("fixes #16: allows expanding and collapsing AI Skills output blocks", async () => {
    window.sessionStorage.setItem(
      "tina.web.meetingSkills.60",
      JSON.stringify({
        "exec-recap": {
          text: "Subject: Weekly TINA Review\n\n- Action 1\n- Action 2\n- Action 3",
        },
      }),
    );

    const meeting = makeMeeting();
    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: /AI Skills/i }));

    const expandBtn = await screen.findByRole("button", { name: /^Expand$/i });
    expect(expandBtn.getAttribute("aria-expanded")).toBe("false");

    const outputEl = expandBtn.closest("article")?.querySelector("[data-expanded]");
    expect(outputEl?.getAttribute("data-expanded")).toBe("false");

    fireEvent.click(expandBtn);
    expect(screen.getByRole("button", { name: /^Collapse$/i }).getAttribute("aria-expanded")).toBe("true");
    expect(outputEl?.getAttribute("data-expanded")).toBe("true");
  });

  it("fixes #17: does not render a person WebAvatar or duplicate platform text when falling back to platform", () => {
    const meeting = makeMeeting({
      participants: [],
      platform: "Google Meet",
      end_time: undefined,
    });
    const { container } = render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        user={undefined}
        meetingsOnly
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const workspace = screen.getByRole("region", { name: "Meeting notes workspace" });
    // No person avatar initials "GM" rendered for Google Meet fallback
    expect(workspace.querySelector(".tina-web-avatar")).toBeNull();
    // Platform label appears once (not duplicated as host + duration)
    expect(within(workspace).getAllByText("Google Meet")).toHaveLength(1);
    // No hard vertical separator elements that dangle on wrap
    expect(container.querySelector("[class*='docMetaSep']")).toBeNull();
  });

  it("fixes #21: links docTabList to role='tabpanel', supports Arrow/Home/End keyboard navigation, and uses uniform <h2> headings", () => {
    const meeting = makeMeeting();
    render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        user={{ name: "Quang Thanh", firstName: "Quang", email: "qt@example.com", image: null }}
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const tablist = screen.getByRole("tablist", { name: "Meeting document tabs" });
    const notesTab = within(tablist).getByRole("tab", { name: /^Notes$/i });
    const skillsTab = within(tablist).getByRole("tab", { name: /AI Skills/i });
    const tasksTab = within(tablist).getByRole("tab", { name: /Action Items/i });

    expect(notesTab.getAttribute("aria-selected")).toBe("true");
    expect(notesTab.getAttribute("tabindex")).toBe("0");
    expect(skillsTab.getAttribute("tabindex")).toBe("-1");

    const notesPanelId = notesTab.getAttribute("aria-controls");
    expect(notesPanelId).toBeTruthy();
    const notesPanel = screen.getByRole("tabpanel");
    expect(notesPanel.id).toBe(notesPanelId);
    expect(notesPanel.getAttribute("aria-labelledby")).toBe(notesTab.id);

    // Uniform <h2> headings for main sections in Notes (no <h3> skipping below <h1>)
    expect(screen.getByRole("heading", { level: 1, name: "Weekly TINA Review" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "AI Executive Summary" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Action Items" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Key Decisions" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Chapters & Outline" })).toBeTruthy();
    expect(screen.getByRole("heading", { level: 2, name: "Participants & Tracked Topics" })).toBeTruthy();

    // Keyboard navigation: ArrowRight -> AI Skills, End -> Action Items, Home -> Notes
    notesTab.focus();
    fireEvent.keyDown(notesTab, { key: "ArrowRight" });
    expect(skillsTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(skillsTab);
    expect(screen.getByRole("tabpanel").id).toBe(skillsTab.getAttribute("aria-controls"));
    expect(screen.getByRole("heading", { level: 2, name: /AI Apps & Skills/i })).toBeTruthy();

    fireEvent.keyDown(skillsTab, { key: "End" });
    expect(tasksTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tasksTab);
    expect(screen.getByRole("heading", { level: 2, name: /All Action Items/i })).toBeTruthy();

    // Task filter buttons use aria-pressed (not aria-selected)
    const filterGroup = screen.getByRole("group", { name: "Filter action items" });
    const allFilterBtn = within(filterGroup).getByRole("button", { name: "All" });
    expect(allFilterBtn.getAttribute("aria-pressed")).toBe("true");
    expect(allFilterBtn.getAttribute("aria-selected")).toBeNull();

    fireEvent.keyDown(tasksTab, { key: "Home" });
    expect(notesTab.getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(notesTab);
  });

  it("fixes #19: LiveAssistRunningView renders <section> (no nested <main>), SVG icons, and explicit Save/Cancel without blur auto-save", async () => {
    const onAction = vi.fn().mockResolvedValue(true);
    const state: LiveMeetingStateSnapshot = {
      configured: true,
      enabled: true,
      can_configure: true,
      readonly: false,
      revision: 3,
      goal: { text: "Align Q3 roadmap", revision: 2 },
      items: [
        {
          id: "ag-1",
          type: "agenda",
          text: "Release readiness",
          status: "in_progress",
          revision: 1,
          human: true,
          provisional: false,
          stale: false,
          evidence: [],
        },
        {
          id: "q-1",
          type: "question",
          text: "Is Floci soak complete?",
          status: "open",
          revision: 1,
          human: false,
          provisional: false,
          stale: false,
          details: { agenda_ids: ["ag-1"] },
          evidence: [],
        },
      ],
      proposals: [],
    };

    const { container } = render(
      <LiveAssistRunningView
        meetingId="60"
        meetingTitle="Weekly TINA Review"
        state={state}
        busy={false}
        error=""
        syncedAt={Date.now()}
        pendingDraft={{ goal: null, agendaItems: [], agendaEdits: [] }}
        onAction={onAction}
        onRetryDraft={() => undefined}
        embedded
      />,
    );

    // No nested <main>
    expect(container.querySelector("main")).toBeNull();
    const region = screen.getByRole("region", { name: "Live Assist for Weekly TINA Review" });
    expect(region.tagName).toBe("SECTION");

    // No legacy Unicode symbol glyphs ◇ ✎ ⌄ ›
    const textContent = region.textContent ?? "";
    expect(textContent).not.toMatch(/[◇✎⌄›]/);

    // Goal edit: blurring must NOT auto-save; Save button commits cleanly
    fireEvent.click(screen.getByRole("button", { name: "Edit meeting goal" }));
    const goalInput = screen.getByLabelText("Meeting goal text");
    fireEvent.change(goalInput, { target: { value: "Finalize Q3 launch" } });
    fireEvent.blur(goalInput);
    expect(onAction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /^Save$/i }));
    await waitFor(() => {
      expect(onAction).toHaveBeenCalledWith("edit", {
        id: "goal",
        expected_revision: 2,
        patch: { text: "Finalize Q3 launch" },
      });
    });

    // Item edit: Escape cancels without calling onAction
    fireEvent.click(screen.getByRole("button", { name: "Edit question" }));
    const itemInput = screen.getByLabelText("Edit question text");
    fireEvent.change(itemInput, { target: { value: "Aborted edit" } });
    fireEvent.blur(itemInput);
    expect(onAction).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(itemInput, { key: "Escape" });
    expect(screen.queryByLabelText("Edit question text")).toBeNull();
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it("renders signed-in user's avatar photo when host matches (including Vietnamese order/diacritics), avoids leaking to other participants, and falls back to initials on image error", () => {
    const meetingMatch = makeMeeting({
      participants: [{ name: "Quang Thanh", role: "Host", initials: "QT" }],
      platform: "Google Meet",
    });
    const { container, rerender } = render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meetingMatch]}
        listLoaded
        wsConnected={false}
        user={{
          name: "Lê Thanh Quang",
          firstName: "Quang",
          email: "qt@example.com",
          image: "https://example.com/quang.jpg",
        }}
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const avatar = container.querySelector(".tina-web-avatar") as HTMLElement;
    expect(avatar).toBeTruthy();
    const img = avatar.querySelector("img") as HTMLImageElement;
    expect(img).toBeTruthy();
    expect(img.getAttribute("src")).toBe("https://example.com/quang.jpg");

    // Image error falls back cleanly to initials "QT"
    fireEvent.error(img);
    expect(avatar.querySelector("img")).toBeNull();
    expect(avatar.textContent).toBe("QT");

    // Different participant must NOT receive the signed-in user's avatar photo
    const meetingOther = makeMeeting({
      participants: [{ name: "Lan Nguyen", role: "Host", initials: "LN" }],
      platform: "Zoom",
    });
    rerender(
      <MeetingDetailView
        meetingId="60"
        meetings={[meetingOther]}
        listLoaded
        wsConnected={false}
        user={{
          name: "Lê Thanh Quang",
          firstName: "Quang",
          email: "qt@example.com",
          image: "https://example.com/quang.jpg",
        }}
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );
    const otherAvatar = container.querySelector(".tina-web-avatar") as HTMLElement;
    expect(otherAvatar.querySelector("img")).toBeNull();
    expect(otherAvatar.textContent).toBe("LN");
  });

  it("renders speaker avatar to the left of each transcript speaker name, matching signed-in user photo without leaking to other speakers", () => {
    const meeting = makeMeeting({
      transcript: [
        {
          id: "seg-1",
          speaker: "Quang Thanh",
          t: "00:01",
          text: "Chào mọi người, mình bắt đầu nhé.",
        },
        {
          id: "seg-2",
          speaker: "Lan Nguyen",
          t: "00:12",
          text: "Ok anh, em đã sẵn sàng.",
        },
      ],
    });

    const { container } = render(
      <MeetingDetailView
        meetingId="60"
        meetings={[meeting]}
        listLoaded
        wsConnected={false}
        user={{
          name: "Lê Thanh Quang",
          firstName: "Quang",
          email: "qt@example.com",
          image: "https://example.com/quang.jpg",
        }}
        meetingsOnly={false}
        canOpenTerminal={false}
        onBack={() => undefined}
      />,
    );

    const transcriptTab = screen.getByRole("tab", { name: /Transcript/i });
    fireEvent.click(transcriptTab);

    const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-segment-id]"));
    expect(rows).toHaveLength(2);

    const firstAvatar = rows[0].querySelector(".tina-web-avatar") as HTMLElement;
    expect(firstAvatar).toBeTruthy();
    expect(firstAvatar.nextElementSibling?.textContent).toBe("Quang Thanh");
    expect(firstAvatar.querySelector("img")?.getAttribute("src")).toBe("https://example.com/quang.jpg");

    const secondAvatar = rows[1].querySelector(".tina-web-avatar") as HTMLElement;
    expect(secondAvatar).toBeTruthy();
    expect(secondAvatar.nextElementSibling?.textContent).toBe("Lan Nguyen");
    expect(secondAvatar.querySelector("img")).toBeNull();
    expect(secondAvatar.textContent).toBe("LN");
  });
});
