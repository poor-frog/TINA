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
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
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
  });
});
