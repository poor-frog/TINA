import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { LucianCaptureModal } from "../lucian/LucianCaptureModal";
import { buildPaperPlanePath } from "../lucian/LucianPaperPlaneButton";

vi.mock("../../surfaces/jitsiHosts", () => ({
  getJitsiHosts: vi.fn().mockResolvedValue([]),
}));

vi.mock("../../surfaces/liveMeetings", () => ({
  refreshMeetings: vi.fn(),
  seedLiveMeetingFromResponse: vi.fn().mockReturnValue("42"),
}));

function mockElementRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      ...rect,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => rect,
    }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({ cancel: vi.fn() })),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: 42 }), { status: 200 })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("LucianPaperPlane platform-targeted flight", () => {
  it("builds a smooth single-arc cubic Bézier ending at the exact target pill center", () => {
    const meetPath = buildPaperPlanePath({ x: 325, y: 315 }, { x: 65, y: 115 });
    const teamsPath = buildPaperPlanePath({ x: 325, y: 315 }, { x: 205, y: 115 });
    expect(meetPath).toMatch(/^M325 315 C\d+ \d+ \d+ \d+ 65 115$/);
    expect(teamsPath).toMatch(/^M325 315 C\d+ \d+ \d+ \d+ 205 115$/);
    expect(meetPath).not.toBe(teamsPath);
  });

  it.each([
    {
      platform: "teams",
      url: "https://teams.live.com/meet/9388055407823?p=XDbao8",
      pillRect: { left: 170, top: 100, width: 70, height: 30 },
      expectedEnd: "205 115",
    },
    {
      platform: "google_meet",
      url: "https://meet.google.com/abc-defg-hij",
      pillRect: { left: 30, top: 100, width: 70, height: 30 },
      expectedEnd: "65 115",
    },
  ])("flies directly into the $platform pill when submitting a $platform link", async ({ platform, url, pillRect, expectedEnd }) => {
    render(<LucianCaptureModal initialMode="live" onClose={vi.fn()} onCaptured={vi.fn()} />);

    const modal = screen.getByTestId("lucian-capture-modal");
    Object.defineProperty(modal, "offsetWidth", { configurable: true, value: 500 });
    Object.defineProperty(modal, "offsetHeight", { configurable: true, value: 360 });
    mockElementRect(modal, { left: 0, top: 0, width: 500, height: 360 });

    const origin = modal.querySelector(".u005-btn")!;
    mockElementRect(origin, { left: 311, top: 301, width: 28, height: 28 });

    const targetPill = modal.querySelector(`.u295-plat[data-platform="${platform}"]`)!;
    mockElementRect(targetPill, pillRect);

    const input = screen.getByLabelText(/Meeting link or code/i);
    fireEvent.change(input, { target: { value: url } });

    const submit = screen.getByTestId("lucian-paper-plane-button");
    fireEvent.click(submit);

    await waitFor(() => {
      const sky = modal.querySelector(".u005-sky");
      expect(sky?.getAttribute("data-target-platform")).toBe(platform);
      const trail = modal.querySelector(".u005-tr");
      expect(trail?.getAttribute("d")).toMatch(new RegExp(`^M325 315 C.* ${expectedEnd}$`));
    });

    await waitFor(
      () => {
        expect(targetPill.getAttribute("data-arrived")).toBe("true");
      },
      { timeout: 2000 },
    );
  });
});
