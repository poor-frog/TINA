import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AskGrainBackdrop } from "../AskGrainBackdrop";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute("data-theme");
});

describe("AskGrainBackdrop", () => {
  it("renders subtle corners CSS fallback without WebGL in jsdom and unmounts completely in quiet mode", () => {
    const { rerender } = render(<AskGrainBackdrop mode="idle" />);
    const root = screen.getByTestId("ask-grain-backdrop");
    expect(root.getAttribute("aria-hidden")).toBe("true");
    expect(root.getAttribute("data-mode")).toBe("idle");
    expect(root.getAttribute("data-shape")).toBe("corners");
    expect(root.getAttribute("data-active")).toBeNull();
    expect(root.getAttribute("data-theme-variant")).toBe("dark");
    expect(root.getAttribute("data-speed")).toBe("0.54");
    expect(screen.getByTestId("ask-grain-fallback")).toBeTruthy();

    // Active streaming/mic accelerates corners drift on empty view.
    rerender(<AskGrainBackdrop mode="idle" active />);
    expect(root.getAttribute("data-active")).toBe("true");
    expect(root.getAttribute("data-speed")).toBe("1.05");

    // Conversation present turns off the backdrop completely (zero DOM, zero WebGL context).
    rerender(<AskGrainBackdrop mode="quiet" active />);
    expect(screen.queryByTestId("ask-grain-backdrop")).toBeNull();
  });

  it("switches to the light theme palette automatically when html[data-theme='light'] changes", async () => {
    render(<AskGrainBackdrop mode="idle" />);
    const root = screen.getByTestId("ask-grain-backdrop");
    expect(root.getAttribute("data-theme-variant")).toBe("dark");

    await act(async () => {
      document.documentElement.setAttribute("data-theme", "light");
      await Promise.resolve();
    });
    expect(root.getAttribute("data-theme-variant")).toBe("light");

    await act(async () => {
      document.documentElement.removeAttribute("data-theme");
      await Promise.resolve();
    });
    expect(root.getAttribute("data-theme-variant")).toBe("dark");
  });

  it("forces speed to 0 when prefers-reduced-motion is active", () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }));
    render(<AskGrainBackdrop mode="idle" active />);
    expect(screen.getByTestId("ask-grain-backdrop").getAttribute("data-speed")).toBe("0");
  });
});
