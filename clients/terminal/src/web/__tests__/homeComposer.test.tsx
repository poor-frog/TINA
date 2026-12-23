import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startStreamingDictation } from "../../ui-kit/micDictation";
import type { MeetingMock } from "../../surfaces/meetingModel";
import { HomeView } from "../HomeView";

const mockListWorkspaceTree = vi.fn();
const mockReadActiveSet = vi.fn();
const mockListSharedMemberships = vi.fn();
const mockReadAttachedWorkspaces = vi.fn();
const mockReadWorkspaceFile = vi.fn();

vi.mock("../../ui-kit/micDictation", () => ({ startStreamingDictation: vi.fn() }));
vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: (...args: unknown[]) => mockListWorkspaceTree(...args),
  readActiveSet: (...args: unknown[]) => mockReadActiveSet(...args),
  listSharedMemberships: (...args: unknown[]) => mockListSharedMemberships(...args),
  readAttachedWorkspaces: (...args: unknown[]) => mockReadAttachedWorkspaces(...args),
  readWorkspaceFile: (...args: unknown[]) => mockReadWorkspaceFile(...args),
}));

const startMic = vi.mocked(startStreamingDictation);

function makeMeeting(id: string, overrides: Partial<MeetingMock> = {}): MeetingMock {
  return {
    id,
    title: `Meeting ${id}`,
    when: "Dec 10, 09:00 AM",
    status: "past",
    platform: "Google Meet",
    participants: [],
    mentioned: [],
    actions: [],
    transcript: [],
    insights: [],
    ...overrides,
  };
}

beforeEach(() => {
  mockListWorkspaceTree.mockReset().mockResolvedValue([]);
  mockReadActiveSet.mockReset().mockResolvedValue({ active: [] });
  mockListSharedMemberships.mockReset().mockResolvedValue([]);
  mockReadAttachedWorkspaces.mockReset().mockResolvedValue({ active: "seed", slots: {} });
  mockReadWorkspaceFile.mockReset().mockResolvedValue(null);
});

function renderHome() {
  const onAskTina = vi.fn();
  render(<HomeView firstName="Demo" userName="Demo User" meetings={[]} meetingsOnly={false}
    onOpenMeeting={vi.fn()} onAskTina={onAskTina} onNavigate={vi.fn()} onOpenCapture={vi.fn()} />);
  return { onAskTina, draft: screen.getByRole<HTMLTextAreaElement>("combobox", { name: "Ask Tina" }) };
}

afterEach(() => {
  cleanup();
  startMic.mockReset();
});

it("opens Ask Tina when empty and submits a written draft with Enter", async () => {
  const { onAskTina, draft } = renderHome();
  fireEvent.click(screen.getByRole("button", { name: "Open Ask Tina" }));
  expect(onAskTina).toHaveBeenLastCalledWith(undefined);
  fireEvent.change(draft, { target: { value: "Next steps?" } });
  expect(screen.getByRole("button", { name: "Send to Ask Tina" })).toBeTruthy();
  fireEvent.keyDown(draft, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(draft, { key: "Enter", isComposing: true });
  expect(onAskTina).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.keyDown(draft, { key: "Enter" }); });
  expect(onAskTina).toHaveBeenLastCalledWith("Next steps?");
});

it("selects a Home slash command with Enter before sending and preserves incomplete research", async () => {
  const { onAskTina, draft } = renderHome();
  fireEvent.change(draft, { target: { value: "/rec", selectionStart: 4 } });
  expect(screen.getByRole("option", { name: /recap/i })).toBeTruthy();
  fireEvent.keyDown(draft, { key: "Enter" });
  expect(screen.getByTestId("active-slash-chip").textContent).toContain("/recap");
  expect(draft.value).toBe("");
  expect(onAskTina).not.toHaveBeenCalled();
  fireEvent.keyDown(draft, { key: "Enter" });
  expect(onAskTina).toHaveBeenCalledWith("/recap");
  expect(screen.queryByTestId("active-slash-chip")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Slash commands" }));
  expect(screen.queryByRole("option", { name: /\/save/i })).toBeNull();
  fireEvent.change(draft, { target: { value: "/research" } });
  fireEvent.click(screen.getByRole("button", { name: "Send to Ask Tina" }));
  expect(screen.getByRole("alert").textContent).toMatch(/Add a topic after \/research/i);
  expect(draft.value).toBe("/research");
  expect(onAskTina).toHaveBeenCalledTimes(1);
});

it("keeps the typed draft through recording, cancel, and a permission error", async () => {
  const stop = vi.fn().mockResolvedValue("in yesterday’s meeting?");
  const cancel = vi.fn();
  startMic.mockResolvedValueOnce({ stop, cancel }).mockResolvedValueOnce({ stop, cancel })
    .mockRejectedValueOnce(new Error("Microphone permission denied"));
  const { onAskTina, draft } = renderHome();
  fireEvent.change(draft, { target: { value: "Who volunteered" } });
  fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
  const stopButton = await screen.findByRole("button", { name: "Stop dictation" });
  act(() => startMic.mock.calls[0][0]?.onUpdate?.("in yesterday’s", ""));
  expect(draft.value).toBe("Who volunteered in yesterday’s");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Send to Ask Tina" }).disabled).toBe(true);
  stopButton.focus();
  fireEvent.click(stopButton);
  await screen.findByRole("button", { name: "Voice input" });
  expect(draft.value).toBe("Who volunteered in yesterday’s meeting?");
  expect(draft.readOnly).toBe(false);
  expect(document.activeElement).toBe(draft);
  expect(onAskTina).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
  await screen.findByRole("button", { name: "Stop dictation" });
  act(() => startMic.mock.calls[1][0]?.onUpdate?.("ignore this", ""));
  fireEvent.keyDown(window, { key: "Escape" });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(draft.value).toBe("Who volunteered in yesterday’s meeting?");

  fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
  const error = await screen.findByRole("alert");
  expect(error.textContent).toBe("Microphone permission denied");
  expect(draft.getAttribute("aria-describedby")).toBe(error.id);
  expect(draft.value).toBe("Who volunteered in yesterday’s meeting?");
});

it.each(["button", "Escape"])("keeps the editable draft when leaving final transcription with %s", async (exit) => {
  let finish!: (text: string) => void;
  const cancel = vi.fn();
  startMic.mockResolvedValue({
    stop: () => new Promise((resolve) => { finish = resolve; }),
    cancel,
  });
  const { onAskTina, draft } = renderHome();
  fireEvent.change(draft, { target: { value: "Meeting notes" } });
  fireEvent.click(screen.getByRole("button", { name: "Voice input" }));
  const stop = await screen.findByRole("button", { name: "Stop dictation" });
  act(() => startMic.mock.calls[0][0]?.onUpdate?.("confirmed", "pending"));
  fireEvent.click(stop);
  const keepDraft = screen.getByRole("button", { name: "Keep draft" });
  if (exit === "button") fireEvent.click(keepDraft);
  else fireEvent.keyDown(window, { key: "Escape" });
  expect(cancel).toHaveBeenCalledOnce();
  expect(draft.readOnly).toBe(false);
  expect(document.activeElement).toBe(draft);
  expect(draft.value).toBe("Meeting notes confirmed pending");

  await act(async () => finish("late response"));
  fireEvent.click(screen.getByRole("button", { name: "Send to Ask Tina" }));
  expect(onAskTina).toHaveBeenCalledWith("Meeting notes confirmed pending");
});

it("aggregates open and draft tasks across all workspaces, excluding index/log and done tasks", async () => {
  mockReadAttachedWorkspaces.mockResolvedValue({
    active: "seed",
    slots: {
      seed: { name: "Personal", repo: null, ref: null },
      "client-acme": { name: "Acme Client", repo: null, ref: null },
    },
  });
  mockListSharedMemberships.mockResolvedValue([{ workspace_id: "eng-syncs", role: "owner" }]);
  mockListWorkspaceTree.mockImplementation(async (scope?: { slug?: string }) => {
    if (!scope?.slug) {
      return [
        "kg/entities/task/index.md",
        "kg/entities/task/log.md",
        "kg/entities/task/done-item.md",
        "kg/entities/task/draft-item.md",
      ];
    }
    if (scope.slug === "client-acme") return ["kg/entities/task/acme-open.md"];
    if (scope.slug === "eng-syncs") return ["kg/entities/task/eng-open.md"];
    return [];
  });
  mockReadWorkspaceFile.mockImplementation(async (path: string) => {
    if (path.endsWith("done-item.md")) return "---\ntitle: Done\nstatus: done\n---\n";
    if (path.endsWith("draft-item.md")) return "---\ntitle: Draft\nstatus: draft\n---\n";
    return "---\ntitle: Open\nstatus: open\n---\n";
  });

  render(
    <HomeView
      firstName="Quang"
      userName="Quang Thanh"
      meetings={[]}
      meetingsOnly={false}
      onOpenMeeting={vi.fn()}
      onAskTina={vi.fn()}
      onNavigate={vi.fn()}
      onOpenCapture={vi.fn()}
    />,
  );

  // 3 open tasks across 3 workspaces (1 draft, 2 open; done/index/log excluded)
  expect(await screen.findByText("1 draft awaiting review")).toBeTruthy();
  expect(screen.getByTestId("home-stat-tasks").getAttribute("data-value")).toBe("3");
  // Empty feed must not claim "All caught up!"
  expect(screen.queryByText("All caught up!")).toBeNull();
  // Proper heading hierarchy h1 -> h2 (no skipped h3)
  expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
  expect(screen.getByRole("heading", { level: 2, name: "Personal Assistant" })).toBeTruthy();
});

it("triggers a Daily Brief prompt, opens Schedule on empty Meeting Prep, shows View all N meetings, and deduplicates platform meta", async () => {
  const onSubmitPrompt = vi.fn();
  const onOpenSchedule = vi.fn();
  const onOpenCapture = vi.fn();
  const onNavigate = vi.fn();
  const recent7 = Array.from({ length: 7 }, (_, i) =>
    makeMeeting(String(100 + i), {
      title: i === 0 ? "Google Meet · ahn-ueyu-kmb" : `Weekly Sync ${i}`,
      when: "Recorded",
      start_time: "2026-12-10T09:00:00Z",
      end_time: "2026-12-10T09:32:00Z",
    }),
  );

  render(
    <HomeView
      firstName="Quang"
      userName="Quang Thanh"
      meetings={recent7}
      meetingsOnly={false}
      onOpenMeeting={vi.fn()}
      onAskTina={vi.fn()}
      onSubmitPrompt={onSubmitPrompt}
      onNavigate={onNavigate}
      onOpenCapture={onOpenCapture}
      onOpenSchedule={onOpenSchedule}
    />,
  );

  // Daily Brief submits a brief prompt rather than jumping into meeting #0
  fireEvent.click(screen.getByRole("button", { name: /Daily Brief/i }));
  expect(onSubmitPrompt).toHaveBeenCalledWith(expect.stringContaining("Daily Brief"));

  // Meeting Prep with no upcoming opens Schedule mode
  fireEvent.click(screen.getByRole("button", { name: /Meeting Prep/i }));
  expect(onOpenSchedule).toHaveBeenCalledTimes(1);
  expect(onOpenCapture).not.toHaveBeenCalled();

  // Shows "View all 7 meetings" instead of misleading "All caught up!"
  expect(screen.queryByText("All caught up!")).toBeNull();
  const viewMore = screen.getByRole("button", { name: /View all 7 meetings/i });
  fireEvent.click(viewMore);
  expect(onNavigate).toHaveBeenCalledWith("meetings");

  // Row with title starting with "Google Meet" does not duplicate "Google Meet" in meta and displays 32m duration
  const meetRow = screen.getByRole("button", { name: /Google Meet · ahn-ueyu-kmb/i });
  expect(meetRow.textContent).toContain("32m");
  expect(meetRow.textContent?.match(/Google Meet/g)?.length).toBe(1);
});

it("prioritizes the Live tab automatically when a live meeting is active", async () => {
  const live = makeMeeting("live-1", {
    title: "Live Incident Call",
    status: "live",
    live_status: "active",
  });
  const past = makeMeeting("past-1", { title: "Yesterday Standup" });

  const { rerender } = render(
    <HomeView
      firstName="Quang"
      userName="Quang Thanh"
      meetings={[past, live]}
      meetingsOnly={false}
      onOpenMeeting={vi.fn()}
      onAskTina={vi.fn()}
      onNavigate={vi.fn()}
      onOpenCapture={vi.fn()}
    />,
  );

  await waitFor(() => {
    expect(screen.getByRole("tabpanel", { name: "Live meetings" })).toBeTruthy();
  });
  expect(screen.getByText("Live Incident Call")).toBeTruthy();

  // When the live call finishes and user hasn't manually picked a tab, auto-return to Recent instead of stranding on empty Live
  const finished = { ...live, status: "past" as const, live_status: "completed" };
  rerender(
    <HomeView
      firstName="Quang"
      userName="Quang Thanh"
      meetings={[finished, past]}
      meetingsOnly={false}
      onOpenMeeting={vi.fn()}
      onAskTina={vi.fn()}
      onNavigate={vi.fn()}
      onOpenCapture={vi.fn()}
    />,
  );
  await waitFor(() => {
    expect(screen.getByRole("tabpanel", { name: "Recent meetings" })).toBeTruthy();
  });
});

it("renders Lucian Package A (#228 spotlight, #426 rolling stats, #233 chips & placeholder, #440 empty state, #437 gliding tooltips)", async () => {
  vi.useFakeTimers();
  try {
    const onOpenCapture = vi.fn();
    const onOpenSchedule = vi.fn();
    const onNavigate = vi.fn();
    const onSubmitPrompt = vi.fn();

    const { unmount } = render(
      <HomeView
        firstName="Quang"
        userName="Quang Thanh"
        meetings={[]}
        meetingsOnly={false}
        onOpenMeeting={vi.fn()}
        onAskTina={vi.fn()}
        onSubmitPrompt={onSubmitPrompt}
        onNavigate={onNavigate}
        onOpenCapture={onOpenCapture}
        onOpenSchedule={onOpenSchedule}
      />,
    );

    // #228 cross-gap spotlight grid around the 3 Personal Assistant cards
    const spotlightGrid = screen.getByTestId("lucian-home-spotlight-grid");
    expect(spotlightGrid.querySelectorAll("[data-u228-card]").length).toBe(3);

    // #426 rolling odometer numbers on Brief & Prep cards
    expect(screen.getByTestId("home-stat-brief").getAttribute("data-value")).toBe("0");
    expect(screen.getByTestId("home-stat-prep").getAttribute("data-value")).toBe("0");

    // #440 empty state CTA triggers real capture action on Recent tab and Schedule + Connect Calendar on Upcoming tab
    expect(screen.getByTestId("lucian-empty-state")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Start first capture" }));
    expect(onOpenCapture).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("tab", { name: /Upcoming/i }));
    fireEvent.click(screen.getByRole("button", { name: "Schedule a meeting" }));
    expect(onOpenSchedule).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Connect calendar" }));
    expect(onNavigate).toHaveBeenCalledWith("settings");

    // #233 rotating placeholder types out when draft is empty, and clicking a suggestion chip types its prompt
    const rotatingPh = screen.getByTestId("lucian-rotating-placeholder");
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(rotatingPh.textContent?.length).toBeGreaterThan(3);

    const draft = screen.getByRole<HTMLTextAreaElement>("combobox", { name: "Ask Tina" });
    fireEvent.click(screen.getByRole("button", { name: "Open tasks" }));
    act(() => {
      vi.advanceTimersByTime(2200);
    });
    expect(draft.value).toBe("List my open action items and drafts across all workspaces");
    expect(screen.queryByTestId("lucian-rotating-placeholder")).toBeNull();
    expect(screen.getByTestId("lucian-prompt-chips").className).toContain("is-hidden");

    // #437 gliding tooltip opens on pointer hover after 400ms, glides to sibling immediately, and dismisses on Esc
    const headerTooltips = screen.getByTestId("home-header-tooltips");
    const knowledgeBtn = screen.getByRole("button", { name: "Knowledge" });
    const newMeetingBtn = screen.getByRole("button", { name: "New meeting" });
    fireEvent.pointerOver(knowledgeBtn, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(420);
    });
    const tip = headerTooltips.querySelector("[role='tooltip']");
    expect(tip?.className).toContain("is-on");
    expect(tip?.textContent).toContain("Browse Knowledge Base");

    // Glide immediately to sibling with zero second wait
    fireEvent.pointerOut(knowledgeBtn, { pointerType: "mouse", relatedTarget: newMeetingBtn });
    fireEvent.pointerOver(newMeetingBtn, { pointerType: "mouse", relatedTarget: knowledgeBtn });
    expect(tip?.className).toContain("is-glide");
    expect(tip?.textContent).toContain("Capture or schedule a call");

    // Esc dismisses the active tooltip
    fireEvent.keyDown(headerTooltips, { key: "Escape" });
    expect(tip?.className).not.toContain("is-on");

    // Unmount leaves zero errors when advancing pending timers
    unmount();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
  } finally {
    vi.useRealTimers();
  }
});

it("flushes full chip prompt on early Enter, keeps full meeting title in Recap chip, and suppresses native title immediately on #437 hover", () => {
  vi.useFakeTimers();
  try {
    const onSubmitPrompt = vi.fn();
    const longTitle = "Weekly TINA Architecture Review & Q4 Launch Planning Session";
    render(
      <HomeView
        firstName="Quang"
        userName="Quang Thanh"
        meetings={[makeMeeting("501", { title: longTitle, title_custom: longTitle })]}
        meetingsOnly={false}
        onOpenMeeting={vi.fn()}
        onAskTina={vi.fn()}
        onSubmitPrompt={onSubmitPrompt}
        onNavigate={vi.fn()}
        onOpenCapture={vi.fn()}
      />,
    );

    // Click "Recap last call" chip and press Enter after only 60ms (mid-typing) — must submit full un-truncated prompt
    const draft = screen.getByRole<HTMLTextAreaElement>("combobox", { name: "Ask Tina" });
    fireEvent.click(screen.getByRole("button", { name: "Recap last call" }));
    act(() => {
      vi.advanceTimersByTime(60);
    });
    expect(draft.value.length).toBeLessThan(longTitle.length);
    fireEvent.submit(draft.form!);
    expect(onSubmitPrompt).toHaveBeenCalledWith(`/recap ${longTitle}`, []);

    // #437 suppresses native `title` attribute IMMEDIATELY on pointerOver (before 400ms delay) and restores on pointerOut
    const sendBtn = screen.getByRole("button", { name: "Open Ask Tina" });
    expect(sendBtn.getAttribute("title")).toBe("Open Ask Tina");
    fireEvent.pointerOver(sendBtn, { pointerType: "mouse" });
    expect(sendBtn.getAttribute("title")).toBeNull();
    fireEvent.pointerOut(sendBtn, { pointerType: "mouse" });
    expect(sendBtn.getAttribute("title")).toBe("Open Ask Tina");
  } finally {
    vi.useRealTimers();
  }
});
