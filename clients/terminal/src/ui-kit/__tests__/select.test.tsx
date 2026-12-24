import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MotionConfig } from "motion/react";
import { createRef, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Modal } from "../Modal";
import { Select } from "../Select";

beforeAll(() => {
  // Radix Select uses pointer capture, scrollIntoView, and ResizeObserver in browser environments.
  if (typeof Element !== "undefined") {
    if (!Element.prototype.hasPointerCapture) {
      Element.prototype.hasPointerCapture = () => false;
    }
    if (!Element.prototype.setPointerCapture) {
      Element.prototype.setPointerCapture = () => {};
    }
    if (!Element.prototype.releasePointerCapture) {
      Element.prototype.releasePointerCapture = () => {};
    }
    if (!Element.prototype.scrollIntoView) {
      Element.prototype.scrollIntoView = () => {};
    }
  }
  if (typeof globalThis.ResizeObserver !== "function") {
    globalThis.ResizeObserver = class ResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
});

function openSelect(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: "mouse" });
  fireEvent.click(trigger);
}

describe("ui-kit/Select", () => {
  it("renders label, description, and updates controlled value on option click", () => {
    const onValueChange = vi.fn();

    function Controlled() {
      const [val, setVal] = useState("tina");
      return (
        <Select
          label="Voice runtime"
          description="Select which engine answers room questions."
          value={val}
          onValueChange={(next) => {
            setVal(next);
            onValueChange(next);
          }}
          options={[
            { value: "tina", label: "TINA Native" },
            { value: "livekit", label: "LiveKit Agents" },
          ]}
        />
      );
    }

    render(<Controlled />);
    const trigger = screen.getByRole("combobox", { name: "Voice runtime" });
    expect(trigger.getAttribute("aria-describedby")).toBeTruthy();
    expect(screen.getByText("Select which engine answers room questions.")).toBeTruthy();
    expect(trigger.textContent).toContain("TINA Native");

    openSelect(trigger);
    const listbox = screen.getByRole("listbox");
    const livekitOption = within(listbox).getByRole("option", { name: "LiveKit Agents" });
    fireEvent.click(livekitOption);

    expect(onValueChange).toHaveBeenCalledWith("livekit");
    expect(trigger.textContent).toContain("LiveKit Agents");
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("safely supports empty-string option values without crashing Radix or leaking sentinel", () => {
    const onValueChange = vi.fn();

    function SpeakerFilter() {
      const [speaker, setSpeaker] = useState("");
      return (
        <Select
          ariaLabel="Filter transcript by speaker"
          size="sm"
          value={speaker}
          onValueChange={(next) => {
            setSpeaker(next);
            onValueChange(next);
          }}
          options={[
            { value: "", label: "All speakers" },
            { value: "alice", label: "Alice" },
            { value: "bob", label: "Bob" },
          ]}
        />
      );
    }

    render(<SpeakerFilter />);
    const trigger = screen.getByRole("combobox", { name: "Filter transcript by speaker" });
    expect(trigger.textContent).toContain("All speakers");

    openSelect(trigger);
    fireEvent.click(screen.getByRole("option", { name: "Alice" }));
    expect(onValueChange).toHaveBeenLastCalledWith("alice");
    expect(trigger.textContent).toContain("Alice");

    openSelect(trigger);
    fireEvent.click(screen.getByRole("option", { name: "All speakers" }));
    expect(onValueChange).toHaveBeenLastCalledWith("");
    expect(trigger.textContent).toContain("All speakers");
  });

  it("shows placeholder when value is empty without an empty option or when async options have not loaded yet", () => {
    const { rerender } = render(
      <Select
        label="Workspace"
        placeholder="Bind a workspace"
        value=""
        options={[{ value: "ws-1", label: "Product" }]}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Workspace" });
    expect(trigger.textContent).toContain("Bind a workspace");

    // Simulate a saved value while options are still loading from API.
    rerender(
      <Select
        label="Workspace"
        placeholder="Loading workspaces…"
        value="ws-2"
        options={[]}
      />,
    );
    expect(trigger.textContent).toContain("Loading workspaces…");

    // Once options arrive, the matching label appears.
    rerender(
      <Select
        label="Workspace"
        placeholder="Loading workspaces…"
        value="ws-2"
        options={[
          { value: "ws-1", label: "Product" },
          { value: "ws-2", label: "Engineering" },
        ]}
      />,
    );
    expect(trigger.textContent).toContain("Engineering");
  });

  it("keeps uncontrolled mode with no defaultValue on placeholder even when an empty option exists", () => {
    render(
      <Select
        ariaLabel="Status"
        placeholder="Choose status"
        options={[
          { value: "", label: "Unclassified" },
          { value: "open", label: "Open" },
        ]}
      />,
    );
    const trigger = screen.getByRole("combobox", { name: "Status" });
    expect(trigger.textContent).toContain("Choose status");
  });

  it("renders grouped options, item descriptions, and respects disabled items and disabled trigger", () => {
    const onValueChange = vi.fn();
    render(
      <Select
        label="Model"
        defaultValue="claude-sonnet"
        onValueChange={onValueChange}
        groups={[
          {
            label: "Anthropic",
            options: [
              { value: "claude-sonnet", label: "Claude Sonnet", description: "Balanced" },
              { value: "claude-opus", label: "Claude Opus", disabled: true },
            ],
          },
          {
            label: "OpenAI",
            options: [{ value: "gpt-5", label: "GPT-5" }],
          },
        ]}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Model" });
    openSelect(trigger);
    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByText("Anthropic")).toBeTruthy();
    expect(within(listbox).getByText("OpenAI")).toBeTruthy();
    expect(within(listbox).getByText("Balanced")).toBeTruthy();

    const disabledItem = within(listbox).getByRole("option", { name: "Claude Opus" });
    expect(disabledItem.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(disabledItem);
    expect(onValueChange).not.toHaveBeenCalled();

    fireEvent.click(within(listbox).getByRole("option", { name: "GPT-5" }));
    expect(onValueChange).toHaveBeenCalledWith("gpt-5");

    cleanup();
    render(
      <Select
        label="Locked"
        disabled
        value="a"
        options={[{ value: "a", label: "Option A" }]}
      />,
    );
    const disabledTrigger = screen.getByRole("combobox", { name: "Locked" }) as HTMLButtonElement;
    expect(disabledTrigger.disabled).toBe(true);
    openSelect(disabledTrigger);
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("forwards ref to the trigger button and applies .tina-web surface styling to the portaled menu", () => {
    const triggerRef = createRef<HTMLButtonElement>();
    render(
      <div className="tina-web">
        <Select
          ref={triggerRef}
          label="Language"
          defaultValue="vi"
          options={[
            { value: "vi", label: "Vietnamese" },
            { value: "en", label: "English" },
          ]}
        />
      </div>,
    );
    expect(triggerRef.current).toBeInstanceOf(HTMLButtonElement);
    openSelect(triggerRef.current!);
    const listbox = screen.getByRole("listbox");
    expect(listbox.className).toMatch(/webContent/);
  });

  it("closes only the open Select on Escape inside ui-kit/Modal, then lets the second Escape close the Modal", () => {
    const onCloseModal = vi.fn();

    function ModalWithLazySelect() {
      const [showTab, setShowTab] = useState(false);
      const [val, setVal] = useState("15");
      return (
        <Modal title="Settings" onClose={onCloseModal}>
          <button type="button" onClick={() => setShowTab(true)}>
            Switch tab
          </button>
          {showTab && (
            <Select
              label="Extraction window"
              value={val}
              onValueChange={setVal}
              options={[
                { value: "15", label: "15 seconds" },
                { value: "30", label: "30 seconds" },
              ]}
            />
          )}
        </Modal>
      );
    }

    render(<ModalWithLazySelect />);
    // Mount Select AFTER Modal is already open (worst-case capture-listener registration order).
    fireEvent.click(screen.getByRole("button", { name: "Switch tab" }));

    const trigger = screen.getByRole("combobox", { name: "Extraction window" });
    openSelect(trigger);
    expect(screen.getByRole("listbox")).toBeTruthy();

    // First Escape closes only the Select, leaving Modal open and returning focus to trigger.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(onCloseModal).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);

    // Second Escape now closes the Modal normally.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCloseModal).toHaveBeenCalledTimes(1);
  });

  it("opens via keyboard and commits selection with ArrowDown + Enter", async () => {
    const onValueChange = vi.fn();
    render(
      <MotionConfig reducedMotion="always">
        <Select
          label="Region"
          defaultValue="us"
          onValueChange={onValueChange}
          options={[
            { value: "us", label: "United States" },
            { value: "eu", label: "Europe" },
            { value: "ap", label: "Asia Pacific" },
          ]}
        />
      </MotionConfig>,
    );

    const trigger = screen.getByRole("combobox", { name: "Region" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const listbox = screen.getByRole("listbox");
    const usOption = within(listbox).getByRole("option", { name: "United States" });
    const euOption = within(listbox).getByRole("option", { name: "Europe" });

    // Radix Select moves focus inside setTimeout(0).
    usOption.focus();
    fireEvent.keyDown(usOption, { key: "ArrowDown" });
    await waitFor(() => {
      expect(document.activeElement).toBe(euOption);
    });

    fireEvent.keyDown(euOption, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("eu");
    expect(trigger.textContent).toContain("Europe");
  });

  it("renders optional leading adornment inside the trigger without affecting aria-label", () => {
    const onValueChange = vi.fn();
    render(
      <Select
        ariaLabel="Meeting type preset"
        size="sm"
        defaultValue="general"
        onValueChange={onValueChange}
        leading={<span>Template:</span>}
        options={[
          { value: "general", label: "General", description: "Balanced summary" },
          { value: "standup", label: "Standup / Sync", description: "Progress & blockers" },
        ]}
      />,
    );

    const trigger = screen.getByRole("combobox", { name: "Meeting type preset" });
    expect(within(trigger).getByText("Template:")).toBeTruthy();
    expect(trigger.textContent).toContain("General");

    openSelect(trigger);
    const listbox = screen.getByRole("listbox");
    expect(within(listbox).getByText("Progress & blockers")).toBeTruthy();
    fireEvent.click(within(listbox).getByRole("option", { name: "Standup / Sync" }));
    expect(onValueChange).toHaveBeenCalledWith("standup");
    expect(trigger.textContent).toContain("Standup / Sync");
  });
});
