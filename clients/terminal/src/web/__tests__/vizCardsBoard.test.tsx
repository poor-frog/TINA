/** Regression & contract tests for Phương án 1 (BoardUI-grade VizCards + 25-finding review remediation):
 *  - P0-1..P0-4: OWASP CSV injection (zero-width, C0/NUL, \t-42), UTF-8 BOM + deferred revoke + DOM cleanup,
 *                SVG hit-column layering & touch tap + flicker-free hover, 50% tooltip flip & <420px hiding
 *  - P1-1..P1-13: Opaque sticky thead, negative bar transform-origin, Vietnamese safeCsvFilename,
 *                 filtered CSV/MD export, % bar Avg hero & no share-of-sum, userSpaceOnUse ± line gradients,
 *                 -$50 & -<0.1% formatting, OpenUI Value/Donut/pointTones, render-safe activeIdx/hiddenSeries,
 *                 multi-badge/case-insensitive/empty facets, structured parseSortableNumber & %/equal Bar-in-Cell,
 *                 <420px header & hero ellipsis, Safari stopColor style + hbar role="list" + Donut focus outline
 *  - P2-1..P2-8: Flat vs curved sparkline padding, rawTone->KpiSparkline, WCAG contrast & coarse targets,
 *                srOnly tone label, complete prefers-reduced-motion & zero-hardcoded-colors CSS contract */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it, expect, afterEach, vi } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { sanitizeToolUiPayload } from "../../surfaces/chatMeta";
import {
  buildFollowUpSuggestions,
  canOfferDashboardBridge,
  CopilotFollowUpBar,
  textHasOpenUiCanvas,
} from "../copilotSuggestions";
import { ChatMarkdown } from "../openui/ChatMarkdown";
import { openuiToMarkdown } from "../openui/openuiGuard";
import {
  buildMonotoneCubicPath,
  ChartCard,
  ComparisonTableCard,
  KpiGridCard,
  parseSortableNumber,
  sanitizeCsvCell,
  tableCsvFilename,
  tableToCsv,
} from "../VizCards";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("VizCards BoardUI Upgrade (Phương án 1 + 25-Finding Remediation)", () => {
  it("builds finite monotone cubic Bezier SVG paths with strict control-point monotonicity", () => {
    expect(buildMonotoneCubicPath([])).toBe("");
    expect(buildMonotoneCubicPath([{ x: 10, y: 20 }])).toBe("M 10.0,20.0");
    expect(buildMonotoneCubicPath([{ x: 0, y: 10 }, { x: 50, y: 30 }])).toBe("M 0.0,10.0 L 50.0,30.0");

    const pts = [
      { x: 0, y: 100 },
      { x: 40, y: 100 },
      { x: 80, y: 10 },
      { x: 120, y: 100 },
    ];
    const curved = buildMonotoneCubicPath(pts);
    expect(curved).toContain("C ");
    expect(curved).not.toContain("NaN");
    expect(curved).not.toContain("Infinity");
    // Verify no cubic control point overshoots [10, 100]
    const nums = Array.from(curved.matchAll(/-?\d+(?:\.\d+)?/g)).map((m) => Number(m[0]));
    for (let i = 1; i < nums.length; i += 2) {
      expect(nums[i]).toBeGreaterThanOrEqual(10);
      expect(nums[i]).toBeLessThanOrEqual(100);
    }

    // Duplicate X coordinates (zero dx) degrade safely
    const zeroDx = buildMonotoneCubicPath([
      { x: 10, y: 10 },
      { x: 10, y: 50 },
      { x: 60, y: 20 },
    ]);
    expect(zeroDx).not.toContain("NaN");
    expect(zeroDx).not.toContain("Infinity");
  });

  it("P0-1, P0-2, P1-3: blocks zero-width/C0/tab CSV injection, emits UTF-8 BOM, and generates safe Vietnamese filenames", () => {
    // Classic & evasion payloads (zero-width, NUL/C0, tab + signed num, leading spaces)
    expect(sanitizeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(sanitizeCsvCell("+1+1")).toBe("'+1+1");
    expect(sanitizeCsvCell("-1+1")).toBe("'-1+1");
    expect(sanitizeCsvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(sanitizeCsvCell('\u200b=HYPERLINK("http://evil")')).toBe('"\'\u200b=HYPERLINK(""http://evil"")"');
    expect(sanitizeCsvCell("\u2060=1+1")).toBe("'\u2060=1+1");
    expect(sanitizeCsvCell("\x00=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(sanitizeCsvCell("\x01=1+1")).toBe("'\x01=1+1");
    expect(sanitizeCsvCell("\t-42")).toBe('"\'\t-42"');
    expect(sanitizeCsvCell("\t+12.5")).toBe('"\'\t+12.5"');
    expect(sanitizeCsvCell("  =2+2")).toBe('"\'  =2+2"');

    // Exact plain finite numbers stay unquoted numeric
    expect(sanitizeCsvCell("90")).toBe("90");
    expect(sanitizeCsvCell("-42")).toBe("-42");
    expect(sanitizeCsvCell("+12.5")).toBe("+12.5");
    expect(sanitizeCsvCell('Task, "Q4"')).toBe('"Task, ""Q4"""');

    // UTF-8 BOM + CRLF line endings for Vietnamese Excel compatibility
    const csv = tableToCsv({
      kind: "viz_table",
      version: 1,
      title: "Báo cáo",
      columns: [
        { key: "title", label: "Tiêu đề" },
        { key: "score", label: "Điểm", kind: "number" },
      ],
      rows: [
        [{ text: '=IMPORTXML("https://x")' }, { text: "10" }],
        [{ text: "Review, draft" }, { text: "-5" }],
      ],
    });
    expect(csv.startsWith("\uFEFF")).toBe(true);
    expect(csv).toBe('\uFEFFTiêu đề,Điểm\r\n"\'=IMPORTXML(""https://x"")",10\r\n"Review, draft",-5\r\n');

    // Vietnamese & Windows-reserved filename safety
    expect(tableCsvFilename("Báo cáo tiến độ")).toBe("bao-cao-tien-do.csv");
    expect(tableCsvFilename("Công việc tuần này")).toBe("cong-viec-tuan-nay.csv");
    expect(tableCsvFilename("Đã hoàn thành")).toBe("da-hoan-thanh.csv");
    expect(tableCsvFilename("CON")).toBe("table-con.csv");
    expect(tableCsvFilename("NUL")).toBe("table-nul.csv");
    expect(tableCsvFilename("Tasks.csv")).toBe("tasks.csv");
  });

  it("P1-11: parseSortableNumber supports currency/percent/VND thousands and rejects multi-number strings", () => {
    expect(parseSortableNumber("$1,234.56")).toBe(1234.56);
    expect(parseSortableNumber("-$1,200.50")).toBe(-1200.5);
    expect(parseSortableNumber("1.200.000₫")).toBe(1200000);
    expect(parseSortableNumber("1.200,50")).toBe(1200.5);
    expect(parseSortableNumber("1.234")).toBe(1.234);
    expect(parseSortableNumber("85%")).toBe(85);
    expect(parseSortableNumber("10 20")).toBeNull();
    expect(parseSortableNumber("$10 $20")).toBeNull();
    expect(parseSortableNumber("1, 2, 3")).toBeNull();
    expect(parseSortableNumber("(none)")).toBeNull();
  });

  it("P0-3, P0-4, P1-2, P1-5..P1-9, P1-13: verifies line/bar hit layering, touch click, no flicker, 50% tooltip flip, % hero, -$50/-<0.1%, negative gradients/bars, pointTones, Donut hero & shrink safety", () => {
    // 1. Line chart: hit columns BEFORE circles, touch click works, style stopColor, -<0.1% delta (never -0%)
    const { container: lineDom, unmount: unmountLine } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Tiny Dip Trend",
          chart_type: "line",
          categories: ["W1", "W2", "W3", "W4"],
          series: [{ name: "Budget", values: [10000, 10000, 10000, 9999], tone: "mint" }],
          unit: "$",
          unit_position: "prefix",
        }}
      />,
    );

    const hero = screen.getByTestId("viz-chart-hero");
    expect(hero.textContent).toContain("-<0.1%");
    expect(hero.textContent).not.toContain("-0%");

    // Hit column MUST precede interactive circle in DOM order so clicks/taps never get stolen
    const firstHitCol = lineDom.querySelector('[class*="chartHitColumn"]');
    const firstCircle = lineDom.querySelector('circle[tabindex="0"]');
    expect(firstHitCol).toBeTruthy();
    expect(firstCircle).toBeTruthy();
    expect(Boolean(firstHitCol!.compareDocumentPosition(firstCircle!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // SVG gradient uses gradientUnits="userSpaceOnUse" and CSS style stopColor (Safari/WebKit theme safe)
    const lg = lineDom.querySelector("defs linearGradient");
    expect(lg?.getAttribute("gradientUnits")).toBe("userSpaceOnUse");
    const firstStop = lg?.querySelector("stop") as SVGStopElement | null;
    expect(firstStop?.getAttribute("stop-color")).toBeNull();
    expect(firstStop?.style.stopColor).toContain("var(--gc-chart-mint)");

    // Touch tap / click on hit column toggles floating tooltip cleanly even without hover
    fireEvent.click(firstHitCol!);
    expect(screen.getByTestId("viz-floating-tooltip").textContent).toContain("W1");
    fireEvent.click(firstHitCol!);
    expect(screen.queryByTestId("viz-floating-tooltip")).toBeNull();
    unmountLine();

    // 2. Mixed-sign line chart uses 3-stop zeroY gradient & negative currency renders -$50 (not $-50)
    const { container: mixedLineDom, unmount: unmountMixed } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Net Cashflow",
          chart_type: "line",
          categories: ["Jan", "Feb", "Mar"],
          series: [{ name: "Net", values: [20, -50, 30], tone: "sky" }],
          unit: "$",
          unit_position: "prefix",
        }}
      />,
    );
    expect(mixedLineDom.querySelectorAll("defs stop")).toHaveLength(3);
    const febCircle = mixedLineDom.querySelectorAll('circle[tabindex="0"]')[1];
    expect(febCircle.getAttribute("aria-label")).toContain("-$50");
    expect(febCircle.getAttribute("aria-label")).not.toContain("$-50");
    unmountMixed();

    // 3. Vertical bar chart: middle bar flips at >50%, mouseLeave on bar inside svg does NOT flicker/clear tooltip,
    //    negative bar gets barAnimatedNeg, pointTones tints tooltip dot, OpenUI "Value" omits "· Value"
    const { container: barDom, rerender: rerenderBar, unmount: unmountBar } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Task Delta",
          chart_type: "bar",
          categories: ["An", "Binh", "Chi"],
          series: [{ name: "Value", values: [-4, 10, 6], tone: "mint" }],
          unit: "tasks",
        }}
        pointTones={["rose", "mint", "sky"]}
      />,
    );
    expect(screen.getByTestId("viz-chart-hero").textContent).not.toContain("Value");
    const barRects = barDom.querySelectorAll('rect[tabindex="0"]');
    expect(barRects[0].getAttribute("class")).toContain("barAnimatedNeg");
    expect(barRects[1].getAttribute("class")).not.toContain("barAnimatedNeg");

    // Hovering middle bar (anchorPct > 50%) flips tooltip to right-aligned style clamped <= 50%
    fireEvent.mouseEnter(barRects[1]);
    const tip = screen.getByTestId("viz-floating-tooltip");
    expect((tip as HTMLElement).style.right).toBeTruthy();
    expect(Number.parseFloat((tip as HTMLElement).style.right)).toBeLessThanOrEqual(50);
    // Moving off individual bar to hit column inside <svg> does NOT clear tooltip (no flicker!)
    const hitColInSvg = barDom.querySelector('[class*="chartHitColumn"]')!;
    fireEvent.mouseOut(barRects[1], { relatedTarget: hitColInSvg });
    expect(screen.getByTestId("viz-floating-tooltip")).toBeTruthy();
    // Exiting chart <svg> clears tooltip cleanly
    fireEvent.mouseLeave(barDom.querySelector('svg[role="group"]')!);
    expect(screen.queryByTestId("viz-floating-tooltip")).toBeNull();

    // Focus rose-toned bar[0] -> tooltip & readout legend dot uses var(--gc-chart-rose)
    fireEvent.focus(barRects[0]);
    const tipDot = screen.getByTestId("viz-floating-tooltip").querySelector('[class*="legendDot"]') as HTMLElement;
    expect(tipDot.style.background).toBe("var(--gc-chart-rose)");

    // P1-9: Shrinking payload categories while activeIdx=2 is focused never throws or renders stale category
    fireEvent.focus(barRects[2]);
    rerenderBar(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Task Delta",
          chart_type: "bar",
          categories: ["An"],
          series: [{ name: "Value", values: [4], tone: "mint" }],
        }}
      />,
    );
    expect(screen.queryByTestId("viz-floating-tooltip")).toBeNull();
    unmountBar();

    // 4. Percentage bar & horizontal_bar show Average hero (never "350%"), suppress share-of-sum, and hbar uses role="list"
    const { container: pctHbarDom, unmount: unmountPct } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Completion Rate",
          chart_type: "horizontal_bar",
          categories: ["Sprint 1", "Sprint 2", "Sprint 3"],
          series: [{ name: "Done", values: [80, 90, 100], tone: "mint" }],
          unit: "%",
        }}
      />,
    );
    expect(screen.getByTestId("viz-chart-hero").textContent).toContain("Average");
    expect(screen.getByTestId("viz-chart-hero").textContent).toContain("90%");
    expect(screen.getByTestId("viz-chart-hero").textContent).not.toContain("270%");
    expect(pctHbarDom.querySelector('[role="list"]')).toBeTruthy();
    expect(pctHbarDom.querySelectorAll('[role="listitem"]')).toHaveLength(3);
    expect(pctHbarDom.querySelector('[class*="hbarSharePct"]')).toBeNull();
    unmountPct();

    // 5. Donut chart hero shows Top slice (never duplicates Total) and uses outline-safe chartInteractiveBoard
    const { container: donutDom } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Task Split",
          chart_type: "donut",
          categories: ["Open", "Done"],
          series: [{ name: "Value", values: [4, 12], tone: "mint" }],
          unit: "tasks",
        }}
      />,
    );
    expect(screen.getByTestId("viz-chart-hero").textContent).toContain("Top slice · Done");
    expect(screen.getByTestId("viz-chart-hero").textContent).toContain("75%");
    const slice = donutDom.querySelector('circle[tabindex="0"]');
    expect(slice?.getAttribute("class")).toContain("chartInteractiveBoard");
  });

  it("P0-2, P1-4, P1-10, P1-11, P2-7: ComparisonTableCard handles multi-badge/case-insensitive/empty facets, filtered CSV/MD export with deferred revoke, % & equal Bar-in-Cell", async () => {
    vi.useFakeTimers();

    const tablePayload = {
      kind: "viz_table" as const,
      version: 1 as const,
      title: "Báo cáo tiến độ",
      truncated: true,
      columns: [
        { key: "ws", label: "Workspace", kind: "badge" as const }, // Only 1 distinct value -> skipped!
        { key: "task", label: "Task" },
        { key: "pct", label: "Progress", align: "right" as const, kind: "number" as const },
        { key: "flat", label: "Weight", align: "right" as const, kind: "number" as const }, // All equal -> NO bar!
        { key: "center", label: "Rank", align: "center" as const, kind: "number" as const }, // Centered -> NO bar!
        { key: "status", label: "Status", kind: "badge" as const }, // Valid 2nd badge col with case variants + blank!
      ],
      rows: [
        [{ text: "Personal" }, { text: "Auth flow" }, { text: "40%" }, { text: "5" }, { text: "1" }, { text: "Open", tone: "info" as const }],
        [{ text: "Personal" }, { text: "Billing bug" }, { text: "20%" }, { text: "5" }, { text: "2" }, { text: "open" }],
        [{ text: "Personal" }, { text: "Docs sync" }, { text: "80%" }, { text: "5" }, { text: "3" }, { text: "Done", tone: "accent" as const }],
        [{ text: "Personal" }, { text: "Unassigned" }, { text: "10%" }, { text: "5" }, { text: "4" }, { text: "" }],
      ],
    };

    const { container } = render(<ComparisonTableCard payload={tablePayload} />);

    // Skips 1-value Workspace col and activates 2nd badge col (Status), merging Open/open + adding (Empty)
    expect(screen.getByRole("group", { name: "Filter Báo cáo tiến độ by Status" })).toBeTruthy();
    const openPill = screen.getByRole("button", { name: /Open\s*2/i });
    const emptyPill = screen.getByRole("button", { name: /\(Empty\)\s*1/i });
    expect(emptyPill).toBeTruthy();

    // Percentage Bar-in-Cell scales 40% against 100 (40.0%, NOT 50% or 100%), skips equal Weight & centered Rank
    const row0Cells = container.querySelectorAll("tbody tr:first-child td");
    const pctFill = row0Cells[2].querySelector('[class*="numBarFill"]') as HTMLElement;
    expect(pctFill?.style.width).toBe("40%");
    expect(row0Cells[3].querySelector('[class*="numBarFill"]')).toBeNull();
    expect(row0Cells[4].querySelector('[class*="numBarFill"]')).toBeNull();

    // Filter to Open (2 rows) -> truncated "+" preserved in header count badge ("2/4+")
    fireEvent.click(openPill);
    expect(screen.getByText("2/4+")).toBeTruthy();

    // Filtered CSV export emits ONLY the 2 filtered rows, UTF-8 BOM, Vietnamese filename, deferred revoke & removes <a> on click throw
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let capturedBlob: Blob | null = null;
    const createSpy = vi.fn((blob: Blob) => {
      capturedBlob = blob;
      return "blob:filtered-csv";
    });
    const revokeSpy = vi.fn();
    URL.createObjectURL = createSpy as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = revokeSpy;
    let downloadedName = "";
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloadedName = this.download;
      throw new Error("Simulated click failure");
    });

    try {
      fireEvent.click(screen.getByRole("button", { name: "Export Báo cáo tiến độ as CSV" }));
      // Detached <a> was still removed cleanly in finally & click error caught gracefully!
      expect(document.querySelector('a[href="blob:filtered-csv"]')).toBeNull();
      expect(downloadedName).toBe("bao-cao-tien-do.csv");
      // Revocation MUST be deferred (not called synchronously on click tick)
      expect(revokeSpy).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1500);
      expect(revokeSpy).toHaveBeenCalledWith("blob:filtered-csv");
      expect(capturedBlob).toBeTruthy();
      // Verify actual UTF-8 BOM bytes (EF BB BF) before Blob.text() strips them per WHATWG spec
      const bomBytes = Array.from(new Uint8Array(await capturedBlob!.arrayBuffer()).slice(0, 3));
      expect(bomBytes).toEqual([0xef, 0xbb, 0xbf]);
      const csvText = await capturedBlob!.text();
      expect(csvText).toContain("Auth flow");
      expect(csvText).toContain("Billing bug");
      expect(csvText).not.toContain("Docs sync");
    } finally {
      clickSpy.mockRestore();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("P2-1, P2-2, P2-6: KpiGridCard preserves flat sparkline geometry, avoids curved dot clipping, forwards rawTone & adds srOnly tone label", () => {
    const { container } = render(
      <KpiGridCard
        payload={{
          kind: "viz_kpi",
          version: 1,
          title: "Weekly Velocity",
          items: [
            { label: "Steady", value: "5", sparkline: [5, 5, 5] },
            { label: "Rising", value: "18", sparkline: [8, 12, 10, 15, 18], note: "4 overdue" },
          ],
        }}
        itemTones={["neutral", "info"]}
      />,
    );

    // Flat sparkline preserves exact pad=2 polyline coordinates
    expect(container.querySelector("polyline")?.getAttribute("points")).toBe("2.0,12.0 44.0,12.0 86.0,12.0");

    // Curved sparkline endpoint circle uses pad=3.5 (cx = 84.5, cy = 3.5 -> never clips 88x24 viewBox)
    const sparkSvgs = container.querySelectorAll('svg[class*="kpiSparkline"]');
    expect(sparkSvgs).toHaveLength(2);
    const risingCircle = sparkSvgs[1]?.querySelector("circle");
    expect(Number(risingCircle?.getAttribute("cx"))).toBeLessThanOrEqual(84.5);
    expect(Number(risingCircle?.getAttribute("cy"))).toBeGreaterThanOrEqual(3.5);
    // itemTones ("info") propagates to KpiSparkline stopColor style
    const risingStop = sparkSvgs[1]?.querySelector("stop") as SVGStopElement | null;
    expect(risingStop?.style.stopColor).toContain("var(--gc-info");
    // Tone-only KPI (no delta/trend) exposes srOnly label for screen readers
    expect(container.querySelector('[class*="srOnly"]')?.textContent).toContain("Info");
  });

  it("enforces vizCardsBoard.module.css zero-hardcoded-colors, zero-!important, opaque sticky thead, contrast, coarse targets, <420px tooltip hide, and reduced-motion contracts", () => {
    const css = readFileSync(resolve(__dirname, "../vizCardsBoard.module.css"), "utf8");
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");

    expect(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/.test(cssNoComments)).toBe(false);
    expect(cssNoComments).not.toContain("!important");
    expect(cssNoComments).not.toContain("backdrop-filter");
    // Opaque sticky thead over --gc-bg + separate border-collapse
    expect(cssNoComments).toMatch(/\.tableScrollSticky\s+table\s*\{[^}]*border-collapse:\s*separate/);
    expect(cssNoComments).toMatch(/\.tableScrollSticky\s+thead\s+th\s*\{[^}]*background-color:\s*var\(--gc-bg/);
    // Active facet count contrast fix (opacity: 1) & 9% numBarFill
    expect(cssNoComments).toMatch(/\.facetPillActive\s+\.facetCount\s*\{[^}]*opacity:\s*1/);
    expect(cssNoComments).toContain("9%, transparent");
    // Negative bar top origin & coarse pointer 28px touch targets
    expect(cssNoComments).toMatch(/\.barAnimatedNeg\s*\{[^}]*transform-origin:\s*center top/);
    expect(cssNoComments).toMatch(/@media\s*\(pointer:\s*coarse\)[\s\S]*min-height:\s*28px/);
    // <420px hides floatingTooltip to prevent obstructing 110px SVGs
    expect(cssNoComments).toMatch(/@container\s*\(max-width:\s*420px\)[\s\S]*\.floatingTooltip\s*\{[^}]*display:\s*none/);
    // Complete reduced-motion guard
    expect(cssNoComments).toContain("@media (prefers-reduced-motion: reduce)");
    expect(cssNoComments).toMatch(/prefers-reduced-motion:\s*reduce[\s\S]*\.chartHoverBand/);
    expect(cssNoComments).toMatch(/prefers-reduced-motion:\s*reduce[\s\S]*\.hbarRowBoard/);
    expect(cssNoComments).toMatch(/prefers-reduced-motion:\s*reduce[\s\S]*\.chartInteractiveBoard/);
    expect(cssNoComments).toMatch(/prefers-reduced-motion:\s*reduce[\s\S]*\.ringArc/);
    expect(cssNoComments).toMatch(/prefers-reduced-motion:\s*reduce[\s\S]*\.ringLegendFill/);
  });
});

describe("Gói 1 + 2: Stacked Bar, Progress Ring, OpenUI DataTable BoardUI Parity & /ui Dashboard Bridge", () => {
  it("validates stacked_bar and progress_ring payloads strictly in sanitizeToolUiPayload", () => {
    const validStack = sanitizeToolUiPayload({
      kind: "viz_chart",
      version: 1,
      title: "Task Breakdown",
      chart_type: "stacked_bar",
      categories: ["W1", "W2"],
      series: [
        { name: "Done", values: [6, 8], tone: "mint" },
        { name: "Open", values: [2, 0], tone: "sky" },
      ],
      unit: "tasks",
    });
    expect(validStack?.kind).toBe("viz_chart");

    expect(
      sanitizeToolUiPayload({
        kind: "viz_chart",
        version: 1,
        title: "Neg Stack",
        chart_type: "stacked_bar",
        categories: ["W1", "W2"],
        series: [{ name: "Done", values: [6, -1] }],
      }),
    ).toBeUndefined();

    const validSingleRing = sanitizeToolUiPayload({
      kind: "viz_chart",
      version: 1,
      title: "Sprint Goal",
      chart_type: "progress_ring",
      categories: ["Sprint 12"],
      series: [{ name: "Completion", values: [84], tone: "mint" }],
      unit: "%",
    });
    expect(validSingleRing?.kind).toBe("viz_chart");

    // Rejects >5 rings, multi-series ring, and negative ring values
    expect(
      sanitizeToolUiPayload({
        kind: "viz_chart",
        version: 1,
        title: "6 Rings",
        chart_type: "progress_ring",
        categories: ["A", "B", "C", "D", "E", "F"],
        series: [{ name: "Rate", values: [10, 20, 30, 40, 50, 60] }],
      }),
    ).toBeUndefined();
    expect(
      sanitizeToolUiPayload({
        kind: "viz_chart",
        version: 1,
        title: "Multi Ring",
        chart_type: "progress_ring",
        categories: ["A", "B"],
        series: [
          { name: "S1", values: [50, 60] },
          { name: "S2", values: [70, 80] },
        ],
      }),
    ).toBeUndefined();
    expect(
      sanitizeToolUiPayload({
        kind: "viz_chart",
        version: 1,
        title: "Neg Ring",
        chart_type: "progress_ring",
        categories: ["A"],
        series: [{ name: "S1", values: [-5] }],
      }),
    ).toBeUndefined();
  });

  it("renders stacked_bar with stacked segments, share+Total tooltip, legend toggle, and Total Data column", () => {
    const { container } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Weekly Workload",
          chart_type: "stacked_bar",
          categories: ["W1", "W2", "W3"],
          series: [
            { name: "Done", values: [6, 10, 0], tone: "mint" },
            { name: "Open", values: [4, 2, 0], tone: "sky" },
          ],
          unit: "tasks",
        }}
      />,
    );

    const hero = screen.getByTestId("viz-chart-hero");
    expect(hero.textContent).toContain("Total · 2 series");
    expect(hero.textContent).toContain("22 tasks");

    // Hover/focus W1 Done segment -> floating tooltip shows % shares + Total row
    const w1Done = screen.getByLabelText("Done · W1: 6 tasks (60% of 10 tasks)");
    fireEvent.focus(w1Done);
    const tip = screen.getByTestId("viz-floating-tooltip");
    expect(tip.textContent).toContain("W1");
    expect(tip.textContent).toContain("6 tasks");
    expect(tip.textContent).toContain("(60%)");
    expect(tip.textContent).toContain("Total");
    expect(tip.textContent).toContain("10 tasks");

    // Zero-only category W3 still provides a keyboard-focusable baseline stub
    expect(screen.getByLabelText("W3: 0 tasks")).toBeTruthy();

    // Toggling off "Open" legend recalculates hero Total to 16 tasks
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByTestId("viz-chart-hero").textContent).toContain("16 tasks");

    // Data view includes Total column
    fireEvent.click(screen.getByRole("button", { name: "Data" }));
    expect(screen.getByRole("columnheader", { name: "Total" })).toBeTruthy();
    expect(container.querySelector("tbody")?.textContent).toContain("12 tasks");
  });

  it("renders progress_ring with 1..5 concentric rings, clamped 120% overrun arc, and interactive center readout", () => {
    const { container, rerender } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "OKR Completion",
          chart_type: "progress_ring",
          categories: ["API", "UI", "Docs"],
          series: [{ name: "Completion", values: [80, 120, 0], tone: "mint" }],
          unit: "%",
        }}
      />,
    );

    const hero = screen.getByTestId("viz-chart-hero");
    expect(hero.textContent).toContain("Average · Completion");
    expect(hero.textContent).toContain("66.67%");
    expect(hero.textContent).toContain("Top");
    expect(hero.textContent).toContain("UI (120%)");

    // Overrun ring (120%) clamps visual arc to 100% while displaying real 120% value
    const uiArc = screen.getByLabelText("UI: 120%");
    const uiDash = uiArc.getAttribute("stroke-dasharray") ?? "";
    const [dashLen, gapLen] = uiDash.split(" ").map(Number);
    expect(dashLen).toBeGreaterThan(0);
    expect(gapLen).toBe(0);

    // Focus UI ring updates SVG center text to 120% / UI
    fireEvent.focus(uiArc);
    const ringSvg = screen.getByRole("group", { name: "OKR Completion" });
    expect(ringSvg.textContent).toContain("120%");
    expect(ringSvg.textContent).toContain("UI");

    // Single-ring mode shows goal-left status cleanly
    rerender(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Sprint 12",
          chart_type: "progress_ring",
          categories: ["Done"],
          series: [{ name: "Rate", values: [75] }],
          unit: "%",
        }}
      />,
    );
    expect(screen.getByTestId("viz-chart-hero").textContent).toContain("25% left");
  });

  it("upgrades OpenUI DataTable with badge facet pills, number Bar-in-Cell, filtered Copy Markdown, and sticky header + supports new OpenUI chart kinds", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    const openUiProgram = [
      'root = Canvas("Sprint Report", [ring, stack, tbl])',
      'ring = ChartBlock("progress_ring", [ChartPoint("API", 90, "mint"), ChartPoint("Web", 70, "sky")], "Goal Rings", "%")',
      'stack = MultiChartBlock("stacked_bar", ["W1", "W2"], [ChartSeries("Done", [5, 7], "mint"), ChartSeries("Open", [3, 1], "amber")], "Weekly Split", "tasks")',
      'tbl = DataTable([TableColumn("task", "Task"), TableColumn("status", "Status", "left", "badge"), TableColumn("pct", "Progress", "right", "number")], [' +
        '{"task": "Auth", "status": "Done", "pct": "100%"}, ' +
        '{"task": "UI", "status": "Open", "pct": "60%"}, ' +
        '{"task": "Docs", "status": "Done", "pct": "80%"}, ' +
        '{"task": "QA1", "status": "Open", "pct": "40%"}, ' +
        '{"task": "QA2", "status": "Open", "pct": "50%"}, ' +
        '{"task": "QA3", "status": "Done", "pct": "90%"}, ' +
        '{"task": "QA4", "status": "Open", "pct": "30%"}, ' +
        '{"task": "QA5", "status": "Done", "pct": "95%"}, ' +
        '{"task": "QA6", "status": "Open", "pct": "20%"}' +
        '], "Deliverables", true)',
    ].join("\n");

    const { container } = render(<ChatMarkdown>{`\`\`\`openui\n${openUiProgram}\n\`\`\``}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByTestId("openui-data-table")).toBeTruthy());

    // Both new chart types render inside OpenUI Canvas
    expect(screen.getByLabelText("API: 90%")).toBeTruthy();
    expect(screen.getByLabelText("Done · W1: 5 tasks (63% of 8 tasks)")).toBeTruthy();

    // Sticky scroll class active for >8 rows
    expect(container.querySelector('[class*="tableScrollSticky"]')).toBeTruthy();

    // Inline Bar-in-Cell rendered on kind="number" column
    expect(container.querySelectorAll('[class*="tableNumBarFill"]').length).toBeGreaterThanOrEqual(9);

    // Quick faceted filter pills rendered on kind="badge" column
    const facetBar = screen.getByRole("group", { name: "Filter Deliverables by Status" });
    expect(facetBar.textContent).toContain("Done");
    expect(facetBar.textContent).toContain("Open");

    // Click "Done" facet pill -> filters to 4/9 rows & Copy Markdown copies ONLY filtered rows
    fireEvent.click(screen.getByRole("button", { name: /^Done\s*4$/ }));
    expect(screen.getByTestId("openui-data-table").textContent).toContain("4/9");
    expect(screen.queryByText("QA6")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Copy Deliverables as Markdown" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedMd = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copiedMd).toContain("| Task | Status | Progress |");
    expect(copiedMd).toContain("| Auth | Done | 100% |");
    expect(copiedMd).not.toContain("QA6");

    // openuiToMarkdown serializes both new chart kinds (with spaced units + stacked Total row) and 4-arg TableColumn cleanly
    const fullMd = openuiToMarkdown(`\`\`\`openui\n${openUiProgram}\n\`\`\``);
    expect(fullMd).toContain("#### Goal Rings");
    expect(fullMd).toContain("- API: 90%");
    expect(fullMd).toContain("#### Weekly Split");
    expect(fullMd).toContain("| Done | 5 tasks | 7 tasks |");
    expect(fullMd).toContain("| **Total** | 8 tasks | 8 tasks |");
    expect(fullMd).toContain("#### Deliverables");
  });

  it("gracefully degrades negative values in OpenUI progress_ring and stacked_bar", async () => {
    const negProg = [
      'root = Canvas("Fallback", [r, s])',
      'r = ChartBlock("progress_ring", [ChartPoint("A", -5), ChartPoint("B", 20)], "Neg Ring")',
      's = MultiChartBlock("stacked_bar", ["X", "Y"], [ChartSeries("Diff", [-10, 20])], "Neg Stack")',
    ].join("\n");
    render(<ChatMarkdown>{`\`\`\`openui\n${negProg}\n\`\`\``}</ChatMarkdown>);
    await waitFor(() => expect(screen.getByText("Neg Ring")).toBeTruthy());
    expect(screen.getByText("Neg Stack")).toBeTruthy();
  });

  it("offers 1-click /ui Interactive Dashboard follow-up bridge when >= 2 GenUI data/viz cards exist and suppresses on single card, OpenUI Canvas, or HITL", () => {
    const kpiData = {
      kind: "viz_kpi" as const,
      version: 1 as const,
      title: "KPIs",
      items: [{ label: "Open", value: "4" }],
    };
    const chartData = {
      kind: "viz_chart" as const,
      version: 1 as const,
      title: "Chart",
      chart_type: "bar" as const,
      categories: ["A", "B"],
      series: [{ name: "S", values: [1, 2] }],
    };
    const navData = {
      kind: "ui_navigation" as const,
      version: 1 as const,
      target: "view" as const,
      view: "tasks" as const,
      label: "Open Tasks",
    };

    expect(textHasOpenUiCanvas("Hello\n```openui\nroot = Canvas(\"A\", [])\n```")).toBe(true);
    expect(textHasOpenUiCanvas("Just text")).toBe(false);

    // >= 2 data/viz cards -> eligible
    const twoCardsMsgs = [
      { role: "user", text: "Báo cáo tuần này của tôi" },
      {
        role: "agent",
        text: "Đây là báo cáo.",
        toolSteps: [
          { tool: "render_kpi", status: "done" as const, data: kpiData },
          { tool: "render_chart", status: "done" as const, data: chartData },
        ],
      },
    ];
    expect(canOfferDashboardBridge(twoCardsMsgs)).toBe(true);

    // Only 1 data card + 1 ui_navigation -> NOT eligible
    expect(
      canOfferDashboardBridge([
        { role: "user", text: "Show KPI" },
        {
          role: "agent",
          text: "Done.",
          toolSteps: [
            { tool: "render_kpi", status: "done" as const, data: kpiData },
            { tool: "open_ui", status: "done" as const, data: navData },
          ],
        },
      ]),
    ).toBe(false);

    // Already has OpenUI Canvas -> NOT eligible
    expect(
      canOfferDashboardBridge([
        { role: "user", text: "/ui dashboard" },
        {
          role: "agent",
          text: '```openui\nroot = Canvas("Dash", [])\n```',
          toolSteps: [
            { tool: "render_kpi", status: "done" as const, data: kpiData },
            { tool: "render_chart", status: "done" as const, data: chartData },
          ],
        },
      ]),
    ).toBe(false);

    // Active HITL question -> NOT eligible
    expect(
      canOfferDashboardBridge([
        { role: "user", text: "Report" },
        {
          role: "agent",
          text: "Pick one.",
          toolSteps: [
            { tool: "render_kpi", status: "done" as const, data: kpiData },
            { tool: "render_chart", status: "done" as const, data: chartData },
            {
              tool: "ask_user",
              status: "done" as const,
              data: {
                kind: "hitl_question" as const,
                version: 1 as const,
                question: "Which space?",
                mode: "single" as const,
                options: [
                  { id: "a", label: "Personal" },
                  { id: "b", label: "Team" },
                ],
                allow_custom: false,
              },
            },
          ],
        },
      ]),
    ).toBe(false);

    // Direct buildFollowUpSuggestions preserves default behavior when canCombineDashboard omitted
    const defaultEn = buildFollowUpSuggestions({ lastPayload: chartData, lang: "en" });
    expect(defaultEn.map((s) => s.title)).toEqual(["View as comparison table", "Top priorities"]);

    // CopilotFollowUpBar renders VI & EN bridge pill and sends /ui prompt on click
    const onSelect = vi.fn();
    const { rerender } = render(<CopilotFollowUpBar messages={twoCardsMsgs} onSelect={onSelect} />);
    const viBridge = screen.getByRole("button", { name: "Gộp thành Dashboard tương tác" });
    fireEvent.click(viBridge);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]?.[0]).toMatch(/^\/ui /);

    rerender(
      <CopilotFollowUpBar
        messages={[
          { role: "user", text: "Weekly status summary" },
          twoCardsMsgs[1],
        ]}
        onSelect={onSelect}
      />,
    );
    const enBridge = screen.getByRole("button", { name: "Combine into Interactive Dashboard" });
    expect(enBridge.getAttribute("title")).toBe("Combine into Interactive Dashboard");
    fireEvent.click(enBridge);
    expect(onSelect.mock.calls[1]?.[0]).toMatch(/^\/ui /);
  });

  it("enforces Pack 1 + 2 review fixes (P0-1 ReDoS, P1-2..P1-13, P2-2..P2-8)", async () => {
    // P0-1: linear-time textHasOpenUiCanvas & openuiToMarkdown handle adversarial "> " chains instantly
    const evilReDos = "> ".repeat(80) + "x\nopenui";
    const t0 = performance.now();
    expect(textHasOpenUiCanvas(evilReDos)).toBe(false);
    expect(openuiToMarkdown(evilReDos)).toBe(evilReDos);
    expect(performance.now() - t0).toBeLessThan(100);
    // Rejects inline spans & empty blocks (matches ChatMarkdown/genUiCardPlan)
    expect(textHasOpenUiCanvas("Inline ```openui foo``` text")).toBe(false);
    expect(textHasOpenUiCanvas("```openui\n   \n```")).toBe(false);

    // P2-2: cleanVizNum preserves exact integers > 9e9 (no 1e6 multiplication overflow)
    const bigIntChart = sanitizeToolUiPayload({
      kind: "viz_chart",
      version: 1,
      title: "Big Ints",
      chart_type: "bar",
      categories: ["A", "B"],
      series: [{ name: "Revenue", values: [999_999_999_999, 1_000_000_000_000] }],
    });
    expect(bigIntChart?.kind === "viz_chart" && bigIntChart.series[0].values).toEqual([
      999_999_999_999,
      1_000_000_000_000,
    ]);

    // P1-2: openuiToMarkdown caps progress_ring at 5 points and preserves numeric MultiChartBlock categories
    const mdCap = openuiToMarkdown(
      [
        "```openui",
        'root = Canvas("Caps", [r, m])',
        'r = ChartBlock("progress_ring", [ChartPoint("P1", 10), ChartPoint("P2", 20), ChartPoint("P3", 30), ChartPoint("P4", 40), ChartPoint("P5", 50), ChartPoint("P6", 60)], "Five Max", "%")',
        'm = MultiChartBlock("stacked_bar", [2024, "", 2026], [ChartSeries("A", [1, 99, 3]), ChartSeries("B", [2, 88, 4])], "Years", "h")',
        "```",
      ].join("\n"),
    );
    expect(mdCap).toContain("- P5: 50%");
    expect(mdCap).not.toContain("P6");
    expect(mdCap).toContain("| Series | 2024 | 2026 |");
    expect(mdCap).toContain("| A | 1 h | 3 h |");
    expect(mdCap).toContain("| **Total** | 3 h | 7 h |");

    // P1-5, P1-6, P2-5: stacked_bar stacks upward without overlapping below zeroY, wraps animation in <g>,
    // formats tiny positive share as (<1%), and avoids duplicate "%" in % tooltip
    const { container: stackContainer, rerender: rerenderStack } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Tiny Stack",
          chart_type: "stacked_bar",
          categories: ["C1", "C2"],
          series: [
            { name: "Tiny", values: [1, 1], tone: "amber" },
            { name: "Huge", values: [999, 999], tone: "mint" },
          ],
          unit: "tasks",
        }}
      />,
    );
    const tinySeg = screen.getByLabelText("Tiny · C1: 1 tasks (<1% of 1,000 tasks)");
    expect(tinySeg.getAttribute("stroke")).toBeNull();
    // Pointer tap does NOT cancel itself via onFocus+onClick race (P1-9)
    fireEvent.pointerDown(tinySeg);
    fireEvent.focus(tinySeg);
    fireEvent.click(tinySeg);
    const tinyTip = screen.getByTestId("viz-floating-tooltip");
    expect(tinyTip.textContent).toContain("(<1%)");
    // Path does not carry barAnimated individually; parent <g> does (P1-6)
    expect(tinySeg.getAttribute("class") ?? "").not.toContain("barAnimated");
    expect(stackContainer.querySelector('g[class*="barAnimated"]')).toBeTruthy();

    // % stacked_bar omits redundant "(60%)" beside "60%" and shows series name when 1 series active (P2-5)
    rerenderStack(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Pct Stack",
          chart_type: "stacked_bar",
          categories: ["Q1", "Q2"],
          series: [
            { name: "Done", values: [60, 70], tone: "mint" },
            { name: "Open", values: [40, 30], tone: "sky" },
          ],
          unit: "%",
        }}
      />,
    );
    fireEvent.focus(screen.getByLabelText("Done · Q1: 60% (60% of 100%)"));
    const pctTip = screen.getByTestId("viz-floating-tooltip");
    expect(pctTip.textContent).not.toContain("60% (60%)");
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByTestId("viz-chart-hero").textContent).toContain("Average · Done");
    cleanup();

    // P1-7, P1-8, P1-9, P2-6: progress_ring honors series[0].tone, uses 200x200 viewBox for 5 rings,
    // shows "<1% left" for 99.6%, and supports 1st pointer tap without focus/click race
    const { container: ringContainer, rerender: rerenderRing } = render(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Sky Ring",
          chart_type: "progress_ring",
          categories: ["Sprint"],
          series: [{ name: "Completion", values: [99.6], tone: "sky" }],
          unit: "%",
        }}
      />,
    );
    expect(screen.getByTestId("viz-chart-hero").textContent).toContain("<1% left");
    const skyArc = screen.getByLabelText("Sprint: 99.6%");
    expect(skyArc.getAttribute("stroke")).toBe("var(--gc-chart-sky)");
    expect(screen.getByRole("group", { name: "Sky Ring" }).getAttribute("viewBox")).toBe("0 0 200 200");
    // 1st pointer tap activates ring instead of canceling
    fireEvent.pointerDown(skyArc);
    fireEvent.focus(skyArc);
    fireEvent.click(skyArc);
    expect(screen.getByRole("button", { name: /Sprint/ }).className).toContain("donutLegendActive");

    // 5 rings render compact center classes and non-% scale context
    rerenderRing(
      <ChartCard
        payload={{
          kind: "viz_chart",
          version: 1,
          title: "Five NonPct",
          chart_type: "progress_ring",
          categories: ["Engineering", "Design", "QA", "Docs", "Ops"],
          series: [{ name: "Tasks", values: [12, 8, 6, 4, 2] }],
          unit: "tasks",
        }}
      />,
    );
    expect(screen.getByLabelText("Design: 8 tasks (67% of max 12 tasks)")).toBeTruthy();
    expect(ringContainer.querySelector('[class*="ringCenterValCompact"]')).toBeTruthy();
    cleanup();

    // P1-10, P1-11, P2-7: OpenUI DataTable badge negation tones, stale activeFacet auto-clear,
    // disabled CSV/Copy on 0 filtered rows, and execCommand clipboard fallback
    const negBadgeProg = (rowsJson: string) =>
      "```openui\n" +
      'root = Canvas("Tones", [tbl])\n' +
      `tbl = DataTable([TableColumn("name", "Name"), TableColumn("status", "Status", null, "badge")], ${rowsJson}, "Items", true)\n` +
      "```";
    const { rerender: rerenderTbl } = render(
      <ChatMarkdown>
        {negBadgeProg(
          '[{"name": "A", "status": "Incomplete"}, {"name": "B", "status": "Chưa xong"}, {"name": "C", "status": "Unblocked"}, {"name": "D", "status": "Không đạt"}, {"name": "E", "status": "Preview"}]',
        )}
      </ChatMarkdown>,
    );
    await waitFor(() => expect(screen.getByTestId("openui-data-table")).toBeTruthy());
    const tblEl = screen.getByTestId("openui-data-table");
    const badgeByText = (txt: string) =>
      Array.from(tblEl.querySelectorAll("tbody span")).find((el) => el.textContent === txt);
    expect(badgeByText("Incomplete")?.className).toContain("tableBadgeWarn");
    expect(badgeByText("Chưa xong")?.className).toContain("tableBadgeWarn");
    expect(badgeByText("Unblocked")?.className).toContain("tableBadgeAccent");
    expect(badgeByText("Không đạt")?.className).toContain("tableBadgeDanger");
    expect(badgeByText("Preview")?.className).toContain("tableBadgeMuted");

    // Select "Incomplete" facet, then update rows without "Incomplete" -> stale facet auto-clears (no empty trap!)
    fireEvent.click(screen.getByRole("button", { name: /^Incomplete\s*1$/ }));
    expect(tblEl.querySelector("tbody")?.textContent).not.toContain("Unblocked");
    rerenderTbl(
      <ChatMarkdown>
        {negBadgeProg('[{"name": "C", "status": "Unblocked"}, {"name": "D", "status": "Không đạt"}]')}
      </ChatMarkdown>,
    );
    await waitFor(() => expect(tblEl.querySelector("tbody")?.textContent).toContain("Unblocked"));

    // Zero filtered matches keep CSV & Copy buttons mounted in disabled state (no layout shift, P2-7)
    fireEvent.change(screen.getByLabelText("Filter Items"), { target: { value: "zzzzzz" } });
    expect((screen.getByRole("button", { name: "Export Items as CSV" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Copy Items as Markdown" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Filter Items"), { target: { value: "" } });

    // execCommand fallback works when navigator.clipboard is unavailable (P2-7)
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    const execSpy = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, "execCommand", { value: execSpy, configurable: true });
    fireEvent.click(screen.getByRole("button", { name: "Copy Items as Markdown" }));
    await waitFor(() => expect(execSpy).toHaveBeenCalledWith("copy"));
    cleanup();

    // P1-12, P1-13, P2-8: trailing open_ui doesn't break bridge, empty/pre-mutation/trailing-user don't false-trigger,
    // and isReadOnly omits "checklist" from /ui bridge prompt
    const kpiData = { kind: "viz_kpi" as const, version: 1 as const, title: "KPI", items: [{ label: "A", value: "1" }] };
    const chartData = { kind: "viz_chart" as const, version: 1 as const, title: "Chart", chart_type: "bar" as const, categories: ["X", "Y"], series: [{ name: "S", values: [1, 2] }] };
    const navData = { kind: "ui_navigation" as const, version: 1 as const, target: "view" as const, view: "tasks" as const, label: "Open Tasks" };

    const onSelect = vi.fn();
    render(
      <CopilotFollowUpBar
        isReadOnly
        messages={[
          { role: "user", text: "Show report and open tasks" },
          {
            role: "agent",
            text: "Summary ready.",
            toolSteps: [
              { tool: "render_kpi", status: "done", data: kpiData },
              { tool: "render_chart", status: "done", data: chartData },
              { tool: "open_ui", status: "done", data: navData },
            ],
          },
        ]}
        onSelect={onSelect}
      />,
    );
    const roBridge = screen.getByRole("button", { name: "Combine into Interactive Dashboard" });
    fireEvent.click(roBridge);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]?.[0]).toMatch(/^\/ui /);
    expect(onSelect.mock.calls[0]?.[0]).not.toMatch(/checklist/i);

    // Trailing user turn, empty cards, and pre-mutation lookup + mutation all return false (P1-13)
    expect(
      canOfferDashboardBridge([
        { role: "agent", text: "Done", toolSteps: [{ tool: "render_kpi", status: "done", data: kpiData }, { tool: "render_chart", status: "done", data: chartData }] },
        { role: "user", text: "Follow up failed" },
      ]),
    ).toBe(false);
    expect(
      canOfferDashboardBridge([
        {
          role: "agent",
          text: "Nothing found.",
          toolSteps: [
            { tool: "list_tasks", status: "done", data: { kind: "task_list", version: 1, workspace: "personal", total: 0, truncated: false, items: [] } },
            { tool: "list_meetings", status: "done", data: { kind: "meeting_list", version: 1, total: 0, truncated: false, items: [] } },
          ],
        },
      ]),
    ).toBe(false);
    expect(
      canOfferDashboardBridge([
        {
          role: "agent",
          text: "Marked task done.",
          toolSteps: [
            { tool: "list_tasks", status: "done", data: { kind: "task_list", version: 1, workspace: "personal", total: 1, truncated: false, items: [{ id: "task/a", path: "kg/entities/task/a.md", workspace: "personal", title: "A", status: "open", done: false }] } },
            { tool: "update_task", status: "done", data: { kind: "task_mutation", version: 1, action: "updated", id: "task/a", path: "kg/entities/task/a.md", workspace: "personal", title: "A", status: "done", done: true } },
          ],
        },
      ]),
    ).toBe(false);
  });
});
