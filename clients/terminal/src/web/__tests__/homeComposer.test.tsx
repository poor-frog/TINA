import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { startStreamingDictation } from "../../ui-kit/micDictation";
import { HomeView } from "../HomeView";

vi.mock("../../ui-kit/micDictation", () => ({ startStreamingDictation: vi.fn() }));
vi.mock("../../surfaces/workspaceApi", () => ({
  listWorkspaceTree: vi.fn().mockResolvedValue([]),
  readActiveSet: vi.fn().mockResolvedValue({ active: [] }),
}));

const startMic = vi.mocked(startStreamingDictation);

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
  expect(draft.value).toBe("/recap ");
  expect(onAskTina).not.toHaveBeenCalled();
  fireEvent.keyDown(draft, { key: "Enter" });
  expect(onAskTina).toHaveBeenCalledWith("/recap");

  fireEvent.click(screen.getByRole("button", { name: "Slash commands" }));
  expect(screen.queryByRole("option", { name: /\/save/i })).toBeNull();
  fireEvent.change(draft, { target: { value: "/research" } });
  fireEvent.click(screen.getByRole("button", { name: "Send to Ask Tina" }));
  expect(screen.getByRole("alert").textContent).toContain("Nhập chủ đề");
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
