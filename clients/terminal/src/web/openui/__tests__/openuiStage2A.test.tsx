/** Regression & security tests for Intelligent UI Stage 2A (incl. all 5 P0 + 14 P1 + 9 P2 fixes):
 *  - Domain & multi-series components (CompareCards, QuoteEvidence, ProgressList, MultiChartBlock)
 *  - Canvas header toolbar (Copy Markdown, Save Note with Team Space slug/refresh, Expand Fullscreen modal + portal + focus trap)
 *  - Balanced Markdown serializer (`openuiToMarkdown`), formula-safe CSV export & Windows filename guard
 *  - Gentle syntax self-repair (`repairOpenUiSyntax`) + Retry UI button */
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { createParser } from "@openuidev/react-lang";
import { OPEN_MEETING_EVENT, type OpenMeetingDetail } from "../../../canvas/actions";
import { ChatMarkdown } from "../ChatMarkdown";
import { tinaOpenUiLibrary } from "../library";
import {
  MAX_OPENUI_BLOCK_CHARS,
  dataTableToCsv,
  openuiToMarkdown,
  repairOpenUiSyntax,
  safeCsvFilename,
} from "../openuiGuard";

const mockSaveWorkspaceDocument = vi.fn().mockResolvedValue({ path: "notes/2026-12-21-council-verdict-abcd.md" });

vi.mock("../../../surfaces/workspaceApi", () => ({
  saveWorkspaceDocument: (...args: unknown[]) => mockSaveWorkspaceDocument(...args),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  mockSaveWorkspaceDocument.mockClear();
  document.body.style.overflow = "";
});

const STAGE2A_COUNCIL_PROGRAM = [
  'root = Canvas("Architecture Council Verdict", [cmp, quotes, prog, multi, tbl], "3 specialists synthesized", "Council")',
  'cmp = CompareCards([CompareOption("ECS Fargate", "Best balance for TINA", ["Zero server ops", "VPC isolation"], ["Cold start ~15s"], true), CompareOption("Lambda", "Cheapest idle", ["Instant scale"], ["15m timeout", "No long WS"], false)], "Options")',
  'quotes = QuoteEvidence([QuoteItem("Thanh Quang", "We need VPC isolation for meeting transcripts.", 96, 125000.4, "Weekly Sync"), QuoteItem("Long Call", "Over one hour marker.", 97, 3665000, "Deep Dive"), QuoteItem("Ghost", "Invalid meeting ref", -5, 1000)], "Meeting Evidence")',
  'prog = ProgressList([ProgressItem("Stage 2A", 80, 100, "4 of 5 milestones", "accent"), ProgressItem("Over", 150, 100, "Overrun visible", "warn"), ProgressItem("EmptyVal", "", 100), ProgressItem("ZeroMax", 3, 0)], "Progress")',
  'multi = MultiChartBlock("bar", ["Q1", "Q2", "Q3"], [ChartSeries("Fargate", [120, 130, 125], "mint"), ChartSeries("EC2", [200, 210, 195], "sky")], "Monthly Cost", "$", "prefix")',
  'tbl = DataTable([TableColumn("opt", "Option"), TableColumn("formula", "Formula")], [{"opt": "Fargate", "formula": "=SUM(A1:A2)"}, {"opt": "Lambda", "formula": "+10%"}], "Matrix", true)',
].join("\n");

describe("Intelligent UI Stage 2A — Domain blocks & multi-series chart", () => {
  it("parses all Stage 2A components with zero schema errors", () => {
    const parser = createParser(tinaOpenUiLibrary.toJSONSchema(), tinaOpenUiLibrary.root);
    const res = parser.parse(STAGE2A_COUNCIL_PROGRAM);
    expect(res.meta.errors).toEqual([]);
    expect(res.root?.typeName).toBe("Canvas");
  });

  it("renders CompareCards with accessible Pros/Cons lists, QuoteEvidence play jumps (>=1h & rounded float), ProgressList clamped ARIA + real overrun stat, and MultiChartBlock", async () => {
    const meetingEvents: OpenMeetingDetail[] = [];
    const onMeeting = (e: Event) => meetingEvents.push((e as CustomEvent<OpenMeetingDetail>).detail);
    window.addEventListener(OPEN_MEETING_EVENT, onMeeting);

    try {
      render(<ChatMarkdown>{`\`\`\`openui\n${STAGE2A_COUNCIL_PROGRAM}\n\`\`\``}</ChatMarkdown>);

      await waitFor(() => expect(screen.getByTestId("openui-compare-cards")).toBeTruthy());

      // CompareCards: accessible separate Pros and Cons lists (P1-13)
      expect(screen.getByText("ECS Fargate")).toBeTruthy();
      expect(screen.getByText("Recommended")).toBeTruthy();
      expect(screen.getAllByRole("list", { name: "Pros" })).toHaveLength(2);
      expect(screen.getAllByRole("list", { name: "Cons" })).toHaveLength(2);

      // QuoteEvidence: rounded float seekMs 125000.4 -> 125000 (2:05), >= 1h -> 1:01:05, invalid meetingId -5 omitted
      expect(screen.getByTestId("openui-quote-evidence")).toBeTruthy();
      const jumpBtn = screen.getByRole("button", { name: "Jump to meeting #96 at 2:05" });
      fireEvent.click(jumpBtn);
      expect(meetingEvents).toEqual([{ meetingId: "96", seekMs: 125000, autoPlay: true }]);
      expect(screen.getByRole("button", { name: "Jump to meeting #97 at 1:01:05" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: /meeting #-5/ })).toBeNull();

      // ProgressList: skips empty "" & max <= 0, clamps ARIA valuenow to [0, max], displays real overrun "150%" (P1-11)
      const bars = screen.getAllByRole("progressbar");
      expect(bars).toHaveLength(2);
      expect(bars[0].getAttribute("aria-valuenow")).toBe("80");
      expect(bars[0].getAttribute("aria-valuemax")).toBe("100");
      expect(bars[1].getAttribute("aria-valuenow")).toBe("100");
      expect(bars[1].getAttribute("aria-valuetext")).toBe("150%");
      expect(screen.getByText("150%")).toBeTruthy();

      // MultiChartBlock renders both series legends
      expect(screen.getByText("Monthly Cost")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Fargate" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "EC2" })).toBeTruthy();
    } finally {
      window.removeEventListener(OPEN_MEETING_EVENT, onMeeting);
    }
  });

  it("preserves MultiChartBlock category-value index alignment when empty labels exist and drops invalid/extreme series (P1-12)", async () => {
    const prog = [
      'root = Canvas("Alignment", [m])',
      'm = MultiChartBlock("bar", ["Q1", "", "Q3"], [ChartSeries("Valid", [10, 20, 30], "mint"), ChartSeries("Garbage", ["N/A", "", "bad"], "rose"), ChartSeries("Huge", [1e308, -1e308, 1e20], "sky")], "Aligned")',
    ].join("\n");
    render(<ChatMarkdown>{`\`\`\`openui\n${prog}\n\`\`\``}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByText("Aligned")).toBeTruthy());

    // Switch to Data view to verify Q3 received 30 (NOT shifted to 20!) and Garbage/Huge were dropped
    fireEvent.click(screen.getByRole("button", { name: "Data" }));
    expect(screen.getByText("Q3")).toBeTruthy();
    expect(screen.getByText("30")).toBeTruthy();
    expect(screen.queryByText("20")).toBeNull();
    expect(screen.queryByText("Garbage")).toBeNull();
    expect(screen.queryByText("Huge")).toBeNull();
  });
});

describe("Intelligent UI Stage 2A — Balanced Markdown Export, Hardened CSV & Windows Filename Guard", () => {
  it("neutralizes C0/zero-width CSV formula injection and sanitizes Windows reserved filenames (P1-7, P1-8)", () => {
    const csv = dataTableToCsv(
      [
        { key: "name", label: "Name" },
        { key: "val", label: "Value" },
      ],
      [
        { name: "=CMD|' /C calc'!A0", val: "+123" },
        { name: "-1+1", val: "@SUM(A1)" },
        { name: "\x00=HYPERLINK(\"http://x\")", val: "\u200b=1+1" },
        { name: 'Safe, "Quoted"', val: "OK" },
      ],
    );
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toContain("'=CMD|' /C calc'!A0");
    expect(csv).toContain("'+123");
    expect(csv).toContain("'-1+1");
    expect(csv).toContain("'@SUM(A1)");
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain("'\u200b=1+1");
    expect(csv).toContain('"Safe, ""Quoted"""');

    expect(safeCsvFilename("Báo cáo Quý 4!")).toBe("bao-cao-quy-4.csv");
    expect(safeCsvFilename("Còn")).toBe("table-con.csv");
    expect(safeCsvFilename("NUL")).toBe("table-nul.csv");
    expect(safeCsvFilename("metrics.csv")).toBe("metrics.csv");
    expect(safeCsvFilename("a".repeat(47) + " bbbb")).not.toMatch(/-\.csv$/);
  });

  it("serializes parenthetical strings, bracketed JSON cells, null positional slots, and CompareOption pros/cons cleanly (P0-3)", () => {
    const tricky = [
      'root = Canvas("Exec (Q4) Review", [txt, kpis, cmp, q, prog, tl, tbl, multi])',
      'txt = TextBlock("Latency (p99) dropped 40% after rollout.")',
      'kpis = KpiRow([KpiItem("Error Rate (5xx)", "0.2%", null, "warn")])',
      'cmp = CompareCards([CompareOption("ECS (v2)", null, ["Zero ops (managed)"], ["Cold start [15s]"], true)])',
      'q = QuoteEvidence([QuoteItem("Alice", "See section (2) right now.", 96, 5000)])',
      'prog = ProgressList([ProgressItem("API (v2)", "80", "100", null, "warn")])',
      'tl = Timeline([TimelineItem("W1", "Ship (beta)", null, "done")])',
      'tbl = DataTable([TableColumn("item", "Cost [USD]"), TableColumn("note", "Notes")], [{"item": "ECS", "note": "See [1], [2])"}])',
      'multi = MultiChartBlock("bar", ["Q1", "Q2"], [ChartSeries("Fargate", [120, 130])], "Spend", "$", "prefix")',
    ].join("\n");

    const md = openuiToMarkdown(`\`\`\`openui\n${tricky}\n\`\`\``);
    expect(md).toContain("### Exec (Q4) Review");
    expect(md).toContain("Latency (p99) dropped 40% after rollout.");
    // Null delta/detail must NEVER leak tone/status names ("warn"/"done") into Markdown!
    expect(md).toContain("- **Error Rate (5xx):** 0.2%");
    expect(md).not.toContain("(warn)");
    expect(md).toContain("- **ECS (v2)** *(Recommended)*");
    expect(md).toContain("  - Pros: Zero ops (managed)");
    expect(md).toContain("  - Cons: Cold start [15s]");
    expect(md).toContain('> **Alice**: "See section (2) right now."');
    expect(md).toContain("- **API (v2):** 80 / 100");
    expect(md).toContain("- **W1 — Ship (beta)**");
    expect(md).not.toContain(": done");
    expect(md).toContain("| Cost [USD] | Notes |");
    expect(md).toContain("| ECS | See [1], [2]) |");
    expect(md).toContain("| Series | Q1 | Q2 |");
    expect(md).toContain("| Fargate | $120 | $130 |");
    expect(md).not.toContain("root = Canvas");
  });
});

describe("Intelligent UI Stage 2A — Canvas Toolbar, Team Space Save, Portal Modal & Focus Trap", () => {
  it("portals Expand modal inside .tina-web, traps Tab focus, ignores drag-out clicks, auto-closes on navigation, and forwards saveSlug + onCanvasSaved (P0-4, P0-5, P1-10)", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const onCanvasSaved = vi.fn();

    const { rerender } = render(
      <div className="tina-web" data-testid="tina-web-root">
        <ChatMarkdown canSave={false} saveSlug="engineering" onCanvasSaved={onCanvasSaved}>
          {`\`\`\`openui\n${STAGE2A_COUNCIL_PROGRAM}\n\`\`\``}
        </ChatMarkdown>
      </div>,
    );
    await waitFor(() => expect(screen.getByTestId("openui-canvas")).toBeTruthy());

    // Save button hidden when canSave=false
    expect(screen.queryByRole("button", { name: "Save canvas as note" })).toBeNull();

    // Copy Markdown button copies clean GFM and shows inline feedback
    fireEvent.click(screen.getByRole("button", { name: "Copy canvas as Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalled());
    expect(String(writeText.mock.calls[0]?.[0] ?? "")).toContain("### Architecture Council Verdict");

    // Expand modal opens inside `.tina-web` (P0-4) and does NOT duplicate title text inside modal header
    const expandBtn = screen.getByRole("button", { name: "Expand interactive view" });
    fireEvent.click(expandBtn);
    await waitFor(() => expect(screen.getByTestId("openui-expand-modal")).toBeTruthy());
    const modalEl = screen.getByTestId("openui-expand-modal");
    expect(screen.getByTestId("tina-web-root").contains(modalEl)).toBe(true);
    expect(screen.getByRole("dialog", { name: "Architecture Council Verdict" })).toBeTruthy();

    // Drag-out click (mouseDown inside dialog, click on backdrop) MUST NOT close modal (P1-10)
    const backdrop = screen.getByTestId("openui-expand-backdrop");
    fireEvent.mouseDown(modalEl);
    fireEvent.click(backdrop);
    expect(screen.queryByTestId("openui-expand-modal")).toBeTruthy();

    // Tab focus trap cycles inside modal (P1-10)
    const closeBtn = screen.getByRole("button", { name: "Close expanded view" });
    closeBtn.focus();
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(modalEl.contains(document.activeElement)).toBe(true);

    // Escape closes modal, restores scroll & returns focus to Expand button
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("openui-expand-modal")).toBeNull());
    expect(document.activeElement).toBe(expandBtn);
    expect(document.body.style.overflow).toBe("");

    // Clicking a meeting Play button INSIDE the expanded modal auto-closes the modal (P1-10)
    fireEvent.click(expandBtn);
    await waitFor(() => expect(screen.getByTestId("openui-expand-modal")).toBeTruthy());
    const inModalPlay = screen.getAllByRole("button", { name: "Jump to meeting #96 at 2:05" }).at(-1)!;
    fireEvent.click(inModalPlay);
    await waitFor(() => expect(screen.queryByTestId("openui-expand-modal")).toBeNull());

    // Save button forwards Team Space `saveSlug="engineering"` and triggers `onCanvasSaved` (P0-5)
    rerender(
      <div className="tina-web" data-testid="tina-web-root">
        <ChatMarkdown canSave saveSlug="engineering" onCanvasSaved={onCanvasSaved}>
          {`\`\`\`openui\n${STAGE2A_COUNCIL_PROGRAM}\n\`\`\``}
        </ChatMarkdown>
      </div>,
    );
    const saveBtn = screen.getByRole("button", { name: "Save canvas as note" });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(mockSaveWorkspaceDocument).toHaveBeenCalledTimes(1));
    const savedArg = mockSaveWorkspaceDocument.mock.calls[0]?.[0] as { path: string; content: string; slug?: string };
    expect(savedArg.slug).toBe("engineering");
    expect(savedArg.content).toContain("### Architecture Council Verdict");
    expect(savedArg.content).not.toContain("```openui");
    expect(onCanvasSaved).toHaveBeenCalledWith(savedArg.path);
  });
});

describe("Intelligent UI Stage 2A — Gentle Syntax Self-Repair & Retry Layout", () => {
  it("repairs Python booleans, trailing commas (incl. before `}`), blank-line gaps, and closing parens before `//` comments without corrupting strings or CRLF (P1-9, P2-8)", async () => {
    // 1. Repaired: Python True + trailing comma before `}` + blank line + unclosed `(` before `//` comment
    const brokenFixable = [
      'root = Canvas("Recovered True", [tbl,] // keep comment',
      "",
      'tbl = DataTable([TableColumn("a", "Col A",)], [{"a": "Cell 1",}], "Mini", True)',
    ].join("\n");
    const repaired = repairOpenUiSyntax(brokenFixable);
    expect(repaired).not.toBeNull();
    expect(repaired).toContain('"Recovered True"'); // True inside string untouched!
    expect(repaired).toContain(') // keep comment'); // closing paren placed BEFORE trailing comment!
    expect(repaired).toContain('{"a": "Cell 1"}'); // trailing comma before `}` removed!
    expect(repaired).toContain('"Mini", true)');

    render(<ChatMarkdown>{`\`\`\`openui\n${brokenFixable}\n\`\`\``}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByTestId("openui-canvas")).toBeTruthy());
    expect(screen.getByText("Recovered True")).toBeTruthy();
    expect(screen.getByText("Cell 1")).toBeTruthy();

    // 2. Valid CRLF input MUST NOT false-trigger repair
    const validCrlf = 'root = Canvas("OK", [t])\r\nt = TextBlock("Hi")';
    expect(repairOpenUiSyntax(validCrlf)).toBeNull();

    // 3. Multiline strings MUST NOT have True/False/None rewritten on line 2+
    const multilineStr = 'root = Canvas("A", [t])\nt = TextBlock("Line 1\nTrue False None")';
    expect(repairOpenUiSyntax(multilineStr)).toBeNull();

    // 4. Oversized block short-circuits immediately
    expect(repairOpenUiSyntax("x".repeat(MAX_OPENUI_BLOCK_CHARS + 10))).toBeNull();

    // 5. Security: repair MUST reject disallowed Query/@Each even with trailing commas
    expect(repairOpenUiSyntax('q = Query("x", {}, {}, 0.001,)')).toBeNull();
    expect(repairOpenUiSyntax('a = @Each([1,2,], "i", TextBlock("x"))')).toBeNull();
  });

  it("shows Retry layout button on unrecoverable syntax only when settled, interactive & allowFollowUp=true (P2-5)", async () => {
    const onFollowUp = vi.fn();
    const unfixable = "```openui\nnot valid syntax @@@ !!!\n```";

    const { rerender } = render(
      <ChatMarkdown interactive allowFollowUp onFollowUp={onFollowUp}>
        {unfixable}
      </ChatMarkdown>,
    );
    await waitFor(() => expect(screen.getByTestId("openui-fallback")).toBeTruthy());
    const retryBtn = screen.getByRole("button", { name: "Retry layout" });
    fireEvent.click(retryBtn);
    expect(onFollowUp).toHaveBeenCalledTimes(1);
    expect(onFollowUp.mock.calls[0]?.[0]).toContain("Regenerate the previous interactive view");

    // Hidden on tainted/historical turns (allowFollowUp=false)
    rerender(
      <ChatMarkdown interactive allowFollowUp={false} onFollowUp={onFollowUp}>
        {unfixable}
      </ChatMarkdown>,
    );
    expect(screen.queryByRole("button", { name: "Retry layout" })).toBeNull();
  });
});
