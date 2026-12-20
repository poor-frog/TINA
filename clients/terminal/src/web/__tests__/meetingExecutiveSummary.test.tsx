/** Unit and integration tests for MeetingExecutiveSummary (Hallmark editorial brief):
 *  - Smart parsing of `- **Topic:** Body` lists into `<dl>` rows vs complex Markdown fallback
 *  - Collapsible long lists, inline Edit & Save via `/api/meetings/{id}/annotate`,
 *    Save to Wiki (double-click locked), Copy, and Ask Tina rewrite — all in English. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

const mockSaveWorkspaceDocument = vi.fn();

vi.mock("../../surfaces/workspaceApi", () => ({
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
}));

import { MeetingExecutiveSummary, parseExecutiveSummary } from "../MeetingExecutiveSummary";

const MEETING_67_SUMMARY = [
  "- **Bitcoin price:** The price of Bitcoin was asked about.",
  "- **Gold price:** The price of gold was asked about.",
  "- **System explanation:** An explanation was requested about the difference between `Redis` and **S3**.",
  "- **Product demo:** A video demo of the product was assigned to Lan with a deadline of Saturday.",
].join("\n");

describe("parseExecutiveSummary", () => {
  it("parses flat `- **Topic:** Body` bullet summaries into structured topic items", () => {
    const parsed = parseExecutiveSummary(MEETING_67_SUMMARY);
    expect(parsed.kind).toBe("topics");
    if (parsed.kind === "topics") {
      expect(parsed.items).toHaveLength(4);
      expect(parsed.items[0]).toEqual({
        topic: "Bitcoin price",
        body: "The price of Bitcoin was asked about.",
      });
      expect(parsed.items[3]).toEqual({
        topic: "Product demo",
        body: "A video demo of the product was assigned to Lan with a deadline of Saturday.",
      });
    }
  });

  it("supports an optional lead line and numbered/dash topic delimiters", () => {
    const parsed = parseExecutiveSummary(
      "Short summary:\n1. **Infrastructure** — Switch to ARM64.\n2. **Release date**: Friday.",
    );
    expect(parsed).toEqual({
      kind: "topics",
      lead: "Short summary:",
      items: [
        { topic: "Infrastructure", body: "Switch to ARM64." },
        { topic: "Release date", body: "Friday." },
      ],
    });
  });

  it("falls back to full Markdown rendering when headings, tables, nested lists, or links are present", () => {
    const md = "## Overview\n\n- **A:** 1\n  - Sub item";
    expect(parseExecutiveSummary(md)).toEqual({ kind: "markdown", markdown: md });
    const withLink = "- **Spec:** Read [design doc](https://example.com/spec).";
    expect(parseExecutiveSummary(withLink)).toEqual({ kind: "markdown", markdown: withLink });
  });
});

describe("MeetingExecutiveSummary component", () => {
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    mockSaveWorkspaceDocument.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = origFetch;
  });

  it("renders a clean <dl> brief without raw markdown tokens and supports Edit/Save, Save to Wiki, and Rewrite", async () => {
    const annotateBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/meetings/67/annotate" && init?.method === "POST") {
        annotateBodies.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;

    const onAskRewrite = vi.fn();
    const onSummarySaved = vi.fn();

    render(
      <MeetingExecutiveSummary
        meetingId="67"
        meetingTitle="bqq-svqd-gbb"
        summaryText={MEETING_67_SUMMARY}
        phase="post"
        isLive={false}
        meetingsOnly={false}
        canEdit
        processingBusy={false}
        onGenerateAiNotes={() => undefined}
        onAskRewrite={onAskRewrite}
        onSummarySaved={onSummarySaved}
      />,
    );

    const section = screen.getByRole("region", { name: "AI Executive Summary" });
    // Semantic <dl> with <dt>/<dd> rows, no raw `**`, no `- `, no decorative count pill
    expect(section.querySelector("dl")).toBeTruthy();
    expect(section.querySelectorAll("dt")).toHaveLength(4);
    expect(section.textContent).toContain("Bitcoin price");
    expect(section.textContent).toContain("Product demo");
    expect(section.textContent).not.toContain("**");
    expect(section.textContent).not.toContain("- Bitcoin price");
    // Inline code and bold inside body render cleanly
    expect(section.querySelector("code")?.textContent).toBe("Redis");
    expect(section.querySelector("strong")?.textContent).toBe("S3");
    // Redundant inline Copy button is omitted (Export menu handles full-notes copy)
    expect(screen.queryByRole("button", { name: /^Copy$/i })).toBeNull();

    // 1. Save to Wiki (inside More summary actions overflow menu)
    fireEvent.click(screen.getByRole("button", { name: "More summary actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Save to Wiki$/i }));
    await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1));
    const savedArg = mockSaveWorkspaceDocument.mock.calls[0]?.[0] as { path: string; content: string };
    expect(savedArg.path).toMatch(/^notes\/.*\.md$/);
    expect(savedArg.content).toContain("Product demo");

    // 2. Rewrite via Ask Tina in English (inside More summary actions overflow menu)
    fireEvent.click(screen.getByRole("button", { name: "More summary actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Rewrite with Ask Tina$/i }));
    expect(onAskRewrite).toHaveBeenCalledWith(expect.stringContaining("English"));

    // 3. Inline Edit & Save via POST /api/meetings/67/annotate
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    const textarea = screen.getByLabelText("Edit AI Executive Summary") as HTMLTextAreaElement;
    expect(textarea.value).toBe(MEETING_67_SUMMARY);
    const updated = "- **Product demo:** Lan will record the demo video before Saturday.";
    fireEvent.change(textarea, { target: { value: updated } });
    fireEvent.click(screen.getByRole("button", { name: "Save summary" }));

    await waitFor(() => expect(annotateBodies).toHaveLength(1));
    expect(annotateBodies[0]).toEqual({ summary: updated });
    expect(onSummarySaved).toHaveBeenCalledWith(updated);
  });

  it("collapses more than 5 topics with an English expand toggle", () => {
    const sevenTopics = Array.from({ length: 7 }, (_, i) => `- **Topic ${i + 1}:** Detail ${i + 1}.`).join("\n");
    render(
      <MeetingExecutiveSummary
        meetingId="67"
        meetingTitle="Long sync"
        summaryText={sevenTopics}
        phase="post"
        isLive={false}
        meetingsOnly={false}
        canEdit={false}
        processingBusy={false}
        onGenerateAiNotes={() => undefined}
        onAskRewrite={() => undefined}
        onSummarySaved={() => undefined}
      />,
    );

    expect(screen.queryByText("Topic 6")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Show 2 more topics/i }));
    expect(screen.getByText("Topic 6")).toBeTruthy();
    expect(screen.getByText("Topic 7")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Show less/i }));
    expect(screen.queryByText("Topic 6")).toBeNull();
  });
});
