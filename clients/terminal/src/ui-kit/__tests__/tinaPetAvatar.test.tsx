// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TinaPetAvatar, deriveTinaPetState } from "../TinaPetAvatar";

describe("TinaPetAvatar (24x24 Retro Warm-CRT pixel pet)", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("derives reactive pet states from message lifecycle flags", () => {
    expect(deriveTinaPetState({})).toBe("idle");
    expect(deriveTinaPetState({ streaming: true, hasText: false })).toBe("thinking");
    expect(deriveTinaPetState({ streaming: true, hasText: true })).toBe("streaming");
    expect(deriveTinaPetState({ isCommitted: true })).toBe("done");
    expect(deriveTinaPetState({ streaming: true, hasError: true })).toBe("error");
  });

  it("renders crispEdges 24x24 pixel SVG for every expression state", () => {
    const { rerender } = render(<TinaPetAvatar state="idle" size={28} />);
    const root = screen.getByTestId("tina-pet-avatar");
    const svg = root.querySelector("svg")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 24 24");
    expect(svg.getAttribute("shape-rendering")).toBe("crispEdges");
    expect(root.getAttribute("data-state")).toBe("idle");
    expect(root.getAttribute("data-animated")).toBe("true");

    // Streaming renders 5 CRT equalizer bars
    rerender(<TinaPetAvatar state="streaming" size={28} />);
    expect(root.getAttribute("data-state")).toBe("streaming");
    expect(svg.querySelectorAll('[class*="eqBar"]').length).toBe(5);

    // Done & error render static expressions without looping animations
    rerender(<TinaPetAvatar state="done" size={28} />);
    expect(root.getAttribute("data-animated")).toBe("false");

    rerender(<TinaPetAvatar state="error" size={28} />);
    expect(root.getAttribute("data-state")).toBe("error");
    expect(root.getAttribute("data-animated")).toBe("false");
  });

  it("reacts to click-to-pet with a temporary happy state and floating pixel heart", () => {
    vi.useFakeTimers();
    render(<TinaPetAvatar state="idle" size={28} interactive />);
    const root = screen.getByTestId("tina-pet-avatar");
    expect(root.getAttribute("data-poked")).toBeNull();
    expect(root.querySelectorAll("svg").length).toBe(1);

    fireEvent.click(root);
    expect(root.getAttribute("data-poked")).toBe("true");
    expect(root.getAttribute("data-state")).toBe("done");
    expect(root.querySelectorAll("svg").length).toBe(2);

    act(() => {
      vi.advanceTimersByTime(720);
    });
    expect(root.getAttribute("data-poked")).toBeNull();
    expect(root.getAttribute("data-state")).toBe("idle");
    expect(root.querySelectorAll("svg").length).toBe(1);
  });

  it("pauses animations when document becomes hidden or animated is false", () => {
    const { rerender } = render(<TinaPetAvatar state="thinking" animated />);
    const root = screen.getByTestId("tina-pet-avatar");
    expect(root.getAttribute("data-paused")).toBe("false");

    Object.defineProperty(document, "visibilityState", {
      value: "hidden",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(root.getAttribute("data-paused")).toBe("true");

    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      configurable: true,
    });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(root.getAttribute("data-paused")).toBe("false");

    rerender(<TinaPetAvatar state="idle" animated={false} />);
    expect(root.getAttribute("data-animated")).toBe("false");
  });
});
