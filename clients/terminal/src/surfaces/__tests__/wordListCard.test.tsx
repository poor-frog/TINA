import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { WordListCard } from "../WordListCard";

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WordListCard", () => {
  it("loads saved terms, adds atomically via POST /terms, preserves draft on error, removes chips, and saves bulk edits", async () => {
    let store = ["TINA", "ECS Fargate"];
    let failNextPost = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/translation-glossary/terms" && init?.method === "POST") {
        if (failNextPost) {
          failNextPost = false;
          return { ok: false, status: 502, json: async () => ({ error: "Temporary error" }) };
        }
        const body = JSON.parse(init.body as string) as { terms: string[] };
        const before = store.length;
        for (const t of body.terms) {
          if (!store.some((s) => s.toLowerCase() === t.toLowerCase())) store = [...store, t];
        }
        return {
          ok: true,
          json: async () => ({ terms: store, max_terms: 64, updated_at: 1700000001, added: store.length - before }),
        };
      }
      expect(url).toBe("/api/translation-glossary");
      if (init?.method === "PUT") {
        const body = JSON.parse(init.body as string) as { terms: string[] };
        store = body.terms;
      }
      return {
        ok: true,
        json: async () => ({ terms: store, max_terms: 64, updated_at: 1700000000 }),
      };
    });

    render(<WordListCard />);
    await screen.findByText("TINA");
    expect(screen.getByText("ECS Fargate")).toBeTruthy();
    expect(screen.getByText("2 / 64")).toBeTruthy();

    // 1-char term gives explicit validation hint without issuing network call
    const input = screen.getByLabelText("Add glossary term") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    expect(screen.getByText("Enter a term with 2–64 characters.")).toBeTruthy();
    expect(input.value).toBe("x");

    // Failed POST preserves typed draft
    failNextPost = true;
    fireEvent.change(input, { target: { value: "Ti na -> TINA" } });
    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    await screen.findByText("Temporary error");
    expect(input.value).toBe("Ti na -> TINA");

    // Retry succeeds via atomic POST /terms and clears draft
    fireEvent.click(screen.getByRole("button", { name: "Add term" }));
    await screen.findByText("Ti na -> TINA");
    expect(input.value).toBe("");
    expect(screen.getByText("3 / 64")).toBeTruthy();

    // Remove a chip
    fireEvent.click(screen.getByRole("button", { name: "Remove ECS Fargate" }));
    await waitFor(() => expect(screen.queryByText("ECS Fargate")).toBeNull());
    expect(screen.getByText("2 / 64")).toBeTruthy();

    // Bulk save
    fireEvent.change(screen.getByLabelText("Bulk Word List"), { target: { value: "TINA\nBedrockNova\nMinh Anh" } });
    fireEvent.click(screen.getByRole("button", { name: "Save word list" }));
    await screen.findByText("BedrockNova");
    expect(screen.getByText("Minh Anh")).toBeTruthy();
    expect(screen.getByText("3 / 64")).toBeTruthy();
  });

  it("supports Lucian #029 Enter/comma commit and double-Backspace arm-then-remove", async () => {
    let store = ["TINA", "ECS Fargate"];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === "/api/translation-glossary/terms" && init?.method === "POST") {
        const body = JSON.parse(init.body as string) as { terms: string[] };
        const before = store.length;
        for (const t of body.terms) {
          if (!store.some((s) => s.toLowerCase() === t.toLowerCase())) store = [...store, t];
        }
        return {
          ok: true,
          json: async () => ({ terms: store, max_terms: 64, updated_at: 1700000002, added: store.length - before }),
        };
      }
      if (init?.method === "PUT") {
        const body = JSON.parse(init.body as string) as { terms: string[] };
        store = body.terms;
      }
      return {
        ok: true,
        json: async () => ({ terms: store, max_terms: 64, updated_at: 1700000001 }),
      };
    });

    render(<WordListCard />);
    await screen.findByText("ECS Fargate");

    const input = screen.getByLabelText("Add glossary term") as HTMLInputElement;

    // Pressing comma commits the typed term immediately
    fireEvent.change(input, { target: { value: "MeetTina" } });
    fireEvent.keyDown(input, { key: "," });
    await screen.findByText("MeetTina");
    expect(input.value).toBe("");
    expect(screen.getByText("3 / 64")).toBeTruthy();

    // First Backspace on empty input arms the last tag without issuing PUT yet
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(screen.getByText(/Press Backspace again to remove “MeetTina”/)).toBeTruthy();
    const armedChip = screen.getByText("MeetTina").closest('[role="listitem"]');
    expect(armedChip?.className).toContain("armed");

    // Second Backspace removes the armed tag via PUT /api/translation-glossary
    fireEvent.keyDown(input, { key: "Backspace" });
    await waitFor(() => expect(screen.queryByText("MeetTina")).toBeNull());
    expect(screen.getByText("2 / 64")).toBeTruthy();
  });
});
