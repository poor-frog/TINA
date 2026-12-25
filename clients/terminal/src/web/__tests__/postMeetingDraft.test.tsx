import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  PostMeetingDraft,
  filterDraftDocuments,
  formatDraftDocumentLabel,
} from "../PostMeetingDraft";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PostMeetingDraft document filtering and labels", () => {
  it("hides README and index files when real documents exist and prioritizes notes/docs", () => {
    const raw = [
      "README.md",
      "kg/index.md",
      "kg/entities/index.md",
      "kg/entities/company/acme-corp.md",
      "kg/entities/company/index.md",
      "kg/entities/meeting/2026-06-12-acme-intro.md",
      "notes/2026-12-01-what-decisions-and-action-items-came-out-o-19c2.md",
      "docs/release-checklist.md",
    ];

    expect(filterDraftDocuments(raw)).toEqual([
      "docs/release-checklist.md",
      "notes/2026-12-01-what-decisions-and-action-items-came-out-o-19c2.md",
      "kg/entities/meeting/2026-06-12-acme-intro.md",
      "kg/entities/company/acme-corp.md",
    ]);
  });

  it("falls back to system files when a workspace only contains README/index", () => {
    expect(filterDraftDocuments(["README.md", "kg/index.md"])).toEqual([
      "kg/index.md",
      "README.md",
    ]);
  });

  it("formats raw workspace paths into scannable labels", () => {
    expect(formatDraftDocumentLabel("kg/entities/company/acme-corp.md")).toBe(
      "Acme corp (company)",
    );
    expect(
      formatDraftDocumentLabel("notes/2026-12-01-what-decisions-and-action-items-came-out-o-19c2.md"),
    ).toBe("2026-12-01 What decisions and action items came out o (notes)");
    expect(formatDraftDocumentLabel("README.md")).toBe("README");
  });
});

describe("PostMeetingDraft component", () => {
  it("hides index files, pre-selects failed document for one-click retry, and posts raw path", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "POST") {
        return new Response(
          JSON.stringify({
            job: {
              id: "job-2",
              status: "running",
              workspace: "seed",
              path: "notes/roadmap.md",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("?workspace=seed")) {
        return new Response(
          JSON.stringify({
            documents: [
              "README.md",
              "kg/index.md",
              "notes/roadmap.md",
              "kg/entities/company/acme-corp.md",
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          workspaces: [{ slug: "seed", name: "seed" }],
          job: {
            id: "job-1",
            status: "failed",
            workspace: "seed",
            path: "notes/roadmap.md",
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<PostMeetingDraft meetingId="69" />);

    await waitFor(() => {
      expect(screen.getByText("Roadmap (notes)")).toBeTruthy();
    });

    expect(screen.queryByText("README")).toBeNull();
    expect(screen.queryByText("Index (kg)")).toBeNull();

    expect(
      screen.getByText(/Could not generate draft for “Roadmap \(notes\)”/),
    ).toBeTruthy();

    const docSelect = screen.getByLabelText("Reference document") as HTMLSelectElement;
    await waitFor(() => {
      expect(docSelect.value).toBe("notes/roadmap.md");
    });

    const retryBtn = screen.getByRole("button", { name: "Regenerate draft" }) as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(false);

    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/post-meeting-draft/69",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ workspace: "seed", path: "notes/roadmap.md" }),
        }),
      );
    });
  });
});
