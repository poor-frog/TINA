"use client";
/** VizCards — GenUI Level 2 visual components (KPI grid, comparison/data table, pure SVG charts)
 *  registered via CopilotKit v2 `useComponent` (`followUp: false`) and rendered from strictly
 *  server-validated, secret-redacted `ToolUiPayload` projections. Zero external charting deps. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useComponent } from "@copilotkit/react-core/v2/headless";
import { z } from "zod";
import {
  sanitizeToolUiPayload,
  type UiVizCellTone,
  type UiVizChartPayload,
  type UiVizChartTone,
  type UiVizKpiPayload,
  type UiVizTablePayload,
} from "../surfaces/chatMeta";
import { WebIcon } from "./Icons";
import styles from "./ToolResultCards.module.css";
import ui from "./genUiCardsCompact.module.css";

function canHoverPointer(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return !window.matchMedia("(hover: none)").matches;
}

const DEFAULT_TABLE_ROWS = 5;

const CHART_TONE_ORDER: readonly UiVizChartTone[] = ["mint", "sky", "indigo", "amber", "rose", "violet"];
const CHART_TONE_VAR: Record<UiVizChartTone, string> = {
  mint: "var(--gc-chart-mint)",
  sky: "var(--gc-chart-sky)",
  indigo: "var(--gc-chart-indigo)",
  amber: "var(--gc-chart-amber)",
  rose: "var(--gc-chart-rose)",
  violet: "var(--gc-chart-violet)",
};

function toneColor(tone: UiVizChartTone | undefined, fallbackIdx: number): string {
  const key = tone && CHART_TONE_VAR[tone] ? tone : CHART_TONE_ORDER[fallbackIdx % CHART_TONE_ORDER.length];
  return CHART_TONE_VAR[key];
}

function formatChartValue(v: number, unit?: string, pos?: "prefix" | "suffix"): string {
  const abs = Math.abs(v);
  let numStr: string;
  if (abs >= 1_000_000_000) numStr = `${(v / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  else if (abs >= 1_000_000) numStr = `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  else if (Number.isInteger(v)) numStr = v.toLocaleString("en-US");
  else numStr = Number(v.toFixed(2)).toLocaleString("en-US");
  if (!unit) return numStr;
  if (pos === "prefix") return `${unit}${numStr}`;
  return unit === "%" ? `${numStr}%` : `${numStr} ${unit}`;
}

function formatAxisTick(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  if (abs >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (abs >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return Number.isInteger(v) ? String(v) : String(Number(v.toFixed(1)));
}

function formatDonutCenter(v: number, unit?: string, pos?: "prefix" | "suffix"): { main: string; sub: string; small: boolean } {
  const compact = formatAxisTick(v);
  const shortPrefix = unit && pos === "prefix" && unit.length <= 2 ? unit : "";
  const shortSuffix = unit === "%" ? "%" : "";
  const main = `${shortPrefix}${compact}${shortSuffix}`;
  const sub = unit && !shortPrefix && !shortSuffix ? unit : "Total";
  return { main, sub, small: main.length > 6 };
}

function parseSortableNumber(raw: string): number | null {
  const cleaned = raw.replace(/[,\s$€£¥₫%]/g, "").trim();
  if (!cleaned || !/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function cellToneClass(tone?: UiVizCellTone, asBadge?: boolean): string {
  if (asBadge) {
    if (tone === "accent") return styles.badge;
    if (tone === "info") return `${styles.badge} ${styles.badgeInfo}`;
    if (tone === "warn") return `${styles.badge} ${styles.badgeWarn}`;
    if (tone === "danger") return `${styles.badge} ${styles.badgeDanger}`;
    return `${styles.badge} ${styles.badgeMuted}`;
  }
  if (tone === "accent") return styles.vizToneAccent;
  if (tone === "info") return styles.vizToneInfo;
  if (tone === "warn") return styles.vizToneWarn;
  if (tone === "danger") return styles.vizToneDanger;
  if (tone === "muted") return styles.vizToneMuted;
  return "";
}

function escapeMdCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function tableToMarkdown(payload: UiVizTablePayload): string {
  const header = `| ${payload.columns.map((c) => escapeMdCell(c.label)).join(" | ")} |`;
  const sep = `| ${payload.columns
    .map((c) => (c.align === "right" ? "---:" : c.align === "center" ? ":---:" : "---"))
    .join(" | ")} |`;
  const body = payload.rows.map((row) => `| ${row.map((cell) => escapeMdCell(cell.text)).join(" | ")} |`);
  return [header, sep, ...body].join("\n");
}

function KpiSparkline({ values, tone }: { values: number[]; tone?: UiVizKpiPayload["items"][number]["tone"] }) {
  const min = Math.min(...values);
  const max = Math.max(...values);
  const isFlat = max === min;
  const span = max - min || 1;
  const w = 88;
  const h = 24;
  const pad = 2;
  const pts = values.map((v, i) => {
    const x = pad + (i / Math.max(1, values.length - 1)) * (w - pad * 2);
    const y = isFlat ? h / 2 : h - pad - ((v - min) / span) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const stroke =
    tone === "negative"
      ? "var(--gc-danger)"
      : tone === "warn"
        ? "var(--gc-warn)"
        : tone === "neutral"
          ? "var(--tw-text-3)"
          : "var(--gc-accent-strong)";
  return (
    <svg className={styles.kpiSparkline} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <polyline fill="none" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" points={pts.join(" ")} />
    </svg>
  );
}

/** 1. KPI Metrics Grid Card (`render_kpi`). */
export function KpiGridCard({
  payload,
  embedded = false,
  hideHeader = false,
  itemTones,
}: {
  payload: UiVizKpiPayload;
  embedded?: boolean;
  hideHeader?: boolean;
  itemTones?: Array<"default" | "accent" | "info" | "warn" | "danger" | "positive" | "negative" | "neutral" | undefined>;
}) {
  const bodyId = useId();
  const [collapsed, setCollapsed] = useState(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevKeyRef = useRef(payloadKey);
  useEffect(() => {
    if (prevKeyRef.current === payloadKey) return;
    prevKeyRef.current = payloadKey;
    setCollapsed(false);
  }, [payloadKey]);

  const isCollapsed = collapsed && !embedded && !hideHeader;

  return (
    <section
      className={`${styles.card} ${ui.card} ${isCollapsed ? ui.cardCollapsed : ""}`}
      style={embedded ? { boxShadow: "none", borderRadius: 10 } : undefined}
      aria-label={payload.title}
    >
      {!hideHeader && (
        <header className={`${styles.header} ${ui.header} ${isCollapsed ? ui.headerCollapsed : ""}`}>
          <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
            <span className={ui.headerIconPlain} aria-hidden="true">
              <WebIcon name="chart" size={13} />
            </span>
            <span className={styles.vizHeaderStack}>
              <span className={styles.truncate}>{payload.title}</span>
              {payload.subtitle && (
                <span className={styles.vizSubtitle} title={payload.subtitle}>
                  {payload.subtitle}
                </span>
              )}
            </span>
          </span>
          <span className={styles.headerRight}>
            <span className={styles.badge}>{payload.items.length}</span>
            {!embedded && (
              <button
                type="button"
                className={ui.collapseBtn}
                aria-expanded={!isCollapsed}
                aria-controls={isCollapsed ? undefined : bodyId}
                aria-label={isCollapsed ? `Expand ${payload.title}` : `Collapse ${payload.title}`}
                onClick={() => setCollapsed((c) => !c)}
              >
                <WebIcon name={isCollapsed ? "chevronDown" : "chevronUp"} size={12} />
              </button>
            )}
          </span>
        </header>
      )}
      {!isCollapsed && (
        <div id={bodyId} className={`${styles.kpiGrid} ${ui.kpiGridCompact}`}>
          {payload.items.map((item, idx) => {
            const rawTone = itemTones?.[idx] ?? item.tone;
            const badgeTone =
              rawTone === "info"
                ? `${styles.badge} ${styles.badgeInfo}`
                : rawTone === "positive" || rawTone === "accent"
                  ? styles.badge
                  : rawTone === "negative" || rawTone === "danger"
                    ? `${styles.badge} ${styles.badgeDanger}`
                    : rawTone === "warn"
                      ? `${styles.badge} ${styles.badgeWarn}`
                      : `${styles.badge} ${styles.badgeMuted}`;
            const valueAccent =
              !item.delta && !item.trend
                ? rawTone === "info"
                  ? "var(--gc-info, var(--blue))"
                  : rawTone === "positive" || rawTone === "accent"
                    ? "var(--gc-accent-strong)"
                    : rawTone === "negative" || rawTone === "danger"
                      ? "var(--gc-danger)"
                      : rawTone === "warn"
                        ? "var(--gc-warn)"
                        : undefined
                : undefined;
            const trendGlyph = item.trend === "up" ? "↑" : item.trend === "down" ? "↓" : item.trend === "flat" ? "→" : "";
            return (
              <div key={`${item.label}-${idx}`} className={`${styles.kpiTile} ${ui.kpiTileCompact}`}>
                <span className={styles.kpiLabel}>{item.label}</span>
                <div className={styles.kpiValueRow}>
                  <span
                    className={`${styles.kpiValue} ${ui.kpiValueCompact}`}
                    style={valueAccent ? { color: valueAccent } : undefined}
                  >
                    {item.value}
                  </span>
                  {item.sparkline && item.sparkline.length >= 2 && (
                    <KpiSparkline values={item.sparkline} tone={item.tone} />
                  )}
                </div>
                {(item.delta || trendGlyph) && (
                  <span className={badgeTone}>
                    {trendGlyph && <span aria-hidden="true">{trendGlyph}</span>}
                    <span>{item.delta || item.trend}</span>
                  </span>
                )}
                {item.note && <span className={styles.kpiNote}>{item.note}</span>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

/** 2. Interactive Comparison / Data Table Card (`render_table`). */
export function ComparisonTableCard({ payload }: { payload: UiVizTablePayload }) {
  const bodyId = useId();
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [filterText, setFilterText] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevKeyRef = useRef(payloadKey);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (prevKeyRef.current === payloadKey) return;
    prevKeyRef.current = payloadKey;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setSortCol(null);
    setSortDir("asc");
    setFilterText("");
    setExpanded(false);
    setCollapsed(false);
    setCopied(false);
  }, [payloadKey]);

  const indexedRows = useMemo(
    () => payload.rows.map((cells, origIdx) => ({ cells, origIdx })),
    [payload.rows],
  );

  const processedRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    const filtered = q
      ? indexedRows.filter((r) => r.cells.some((c) => c.text.toLowerCase().includes(q)))
      : indexedRows;
    if (sortCol === null) return filtered;
    const colIdx = sortCol;
    const dir = sortDir === "asc" ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const aText = a.cells[colIdx]?.text ?? "";
      const bText = b.cells[colIdx]?.text ?? "";
      const aNum = parseSortableNumber(aText);
      const bNum = parseSortableNumber(bText);
      if (aNum !== null && bNum !== null) return (aNum - bNum) * dir;
      // Strict weak ordering: finite numbers always sort ahead of non-numeric/empty cells.
      if (aNum !== null) return -1;
      if (bNum !== null) return 1;
      return aText.localeCompare(bText, undefined, { numeric: true, sensitivity: "base" }) * dir;
    });
  }, [filterText, indexedRows, sortCol, sortDir]);

  const visibleRows = expanded ? processedRows : processedRows.slice(0, DEFAULT_TABLE_ROWS);

  const toggleSort = (colIdx: number) => {
    if (sortCol !== colIdx) {
      setSortCol(colIdx);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
    }
  };

  const handleCopyMarkdown = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(tableToMarkdown(payload));
      setCopied(true);
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        setCopied(false);
      }, 1800);
    } catch {
      /* ignore clipboard refusal */
    }
  };

  return (
    <section
      className={`${styles.card} ${ui.card} ${collapsed ? ui.cardCollapsed : ""}`}
      aria-label={payload.title}
    >
      <header className={`${styles.header} ${ui.header} ${collapsed ? ui.headerCollapsed : ""}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name="list" size={13} />
          </span>
          <span className={styles.vizHeaderStack}>
            <span className={styles.truncate}>{payload.title}</span>
            {payload.subtitle && (
              <span className={styles.vizSubtitle} title={payload.subtitle}>
                {payload.subtitle}
              </span>
            )}
          </span>
        </span>
        <span className={styles.headerRight}>
          <span className={styles.badge}>
            {payload.rows.length}
            {payload.truncated ? "+" : ""}
          </span>
          <button
            type="button"
            className={styles.ghostBtn}
            aria-label={`Copy ${payload.title} as Markdown`}
            onClick={() => void handleCopyMarkdown()}
          >
            <WebIcon name={copied ? "check" : "copy"} size={11} />
            <span>{copied ? "Copied" : "Copy"}</span>
          </button>
          <button
            type="button"
            className={ui.collapseBtn}
            aria-expanded={!collapsed}
            aria-controls={collapsed ? undefined : bodyId}
            aria-label={collapsed ? `Expand ${payload.title}` : `Collapse ${payload.title}`}
            onClick={() => setCollapsed((c) => !c)}
          >
            <WebIcon name={collapsed ? "chevronDown" : "chevronUp"} size={12} />
          </button>
        </span>
      </header>

      {!collapsed && (
        <div id={bodyId}>
          {payload.rows.length > DEFAULT_TABLE_ROWS && (
        <div className={styles.vizFilterBar}>
          <WebIcon name="search" size={12} />
          <input
            type="search"
            className={styles.vizFilterInput}
            value={filterText}
            placeholder="Filter rows…"
            aria-label={`Filter rows in ${payload.title}`}
            onChange={(e) => setFilterText(e.target.value)}
          />
        </div>
      )}

      <div className={styles.vizTableWrap}>
        <table className={styles.vizTable}>
          <thead>
            <tr>
              {payload.columns.map((col, colIdx) => {
                const isSorted = sortCol === colIdx;
                const alignCls =
                  col.align === "right"
                    ? styles.vizAlignRight
                    : col.align === "center"
                      ? styles.vizAlignCenter
                      : styles.vizAlignLeft;
                return (
                  <th
                    key={col.key}
                    scope="col"
                    className={alignCls}
                    aria-sort={isSorted ? (sortDir === "asc" ? "ascending" : "descending") : "none"}
                  >
                    <button
                      type="button"
                      className={`${styles.vizSortBtn} ${alignCls}`}
                      onClick={() => toggleSort(colIdx)}
                    >
                      <span>{col.label}</span>
                      <span className={styles.vizSortGlyph} aria-hidden="true">
                        {isSorted ? (sortDir === "asc" ? "↑" : "↓") : "↕"}
                      </span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 ? (
              <tr>
                <td colSpan={payload.columns.length} className={styles.vizTableEmpty}>
                  No matching rows.
                </td>
              </tr>
            ) : (
              visibleRows.map(({ cells, origIdx }) => {
                const isHighlight = payload.highlight_row === origIdx;
                return (
                  <tr key={origIdx} className={isHighlight ? styles.vizRowHighlight : undefined}>
                    {cells.map((cell, cIdx) => {
                      const col = payload.columns[cIdx];
                      const alignCls =
                        col?.align === "right"
                          ? styles.vizAlignRight
                          : col?.align === "center"
                            ? styles.vizAlignCenter
                            : styles.vizAlignLeft;
                      const isBadge = col?.kind === "badge";
                      return (
                        <td
                          key={col?.key ?? cIdx}
                          className={`${alignCls} ${ui.tableCellCompact} ${col?.kind === "number" ? styles.vizNumCell : ""}`}
                        >
                          {isBadge && cell.text ? (
                            <span className={cellToneClass(cell.tone, true)}>{cell.text}</span>
                          ) : (
                            <span className={cellToneClass(cell.tone, false)}>{cell.text || "—"}</span>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {processedRows.length > DEFAULT_TABLE_ROWS && (
        <button
          type="button"
          className={`${styles.expandToggle} ${ui.expandToggleCompact}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((e) => !e)}
        >
          <span>{expanded ? "Show less" : `Show all (${processedRows.length})`}</span>
          <WebIcon name={expanded ? "chevronUp" : "chevronDown"} size={12} />
        </button>
      )}

      {(payload.footnote || payload.truncated) && (
        <footer className={styles.footer}>
          <span>{payload.footnote || `Showing first ${payload.rows.length} rows.`}</span>
        </footer>
      )}
        </div>
      )}
    </section>
  );
}

/** 3. Pure SVG Chart Card (`render_chart`: bar, horizontal_bar, line, donut). */
export function ChartCard({
  payload,
  embedded = false,
  pointTones,
}: {
  payload: UiVizChartPayload;
  embedded?: boolean;
  pointTones?: Array<UiVizChartTone | undefined>;
}) {
  const bodyId = useId();
  const [viewMode, setViewMode] = useState<"chart" | "data">("chart");
  const [hiddenSeries, setHiddenSeries] = useState<Record<number, boolean>>({});
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevKeyRef = useRef(payloadKey);

  useEffect(() => {
    if (prevKeyRef.current === payloadKey) return;
    prevKeyRef.current = payloadKey;
    setViewMode("chart");
    setHiddenSeries({});
    setActiveIdx(null);
    setCollapsed(false);
  }, [payloadKey]);

  const isCollapsed = collapsed && !embedded;

  const activeSeries = useMemo(
    () =>
      payload.series
        .map((s, idx) => ({ ...s, origIdx: idx, color: toneColor(s.tone, idx) }))
        .filter((s) => !hiddenSeries[s.origIdx]),
    [hiddenSeries, payload.series],
  );

  const toggleSeries = (idx: number) => {
    setHiddenSeries((prev) => {
      const next = { ...prev, [idx]: !prev[idx] };
      const remaining = payload.series.filter((_s, i) => !next[i]).length;
      if (remaining === 0) return prev;
      return next;
    });
  };

  const renderSvg = () => {
    const cats = payload.categories;

    if (payload.chart_type === "donut") {
      const s = payload.series[0];
      const total = s.values.reduce((acc, v) => acc + Math.max(0, v), 0) || 1;
      const nonZeroCount = s.values.filter((v) => v > 0).length;
      const radius = 58;
      const circ = 2 * Math.PI * radius;
      let offset = 0;
      const slices = cats.map((cat, idx) => {
        const val = Math.max(0, s.values[idx] ?? 0);
        const pct = (val / total) * 100;
        const dash = (val / total) * circ;
        const slice = {
          idx,
          cat,
          val,
          pct,
          dash: Math.max(0, dash - (nonZeroCount > 1 && dash > 2 ? 1.8 : 0)),
          offset,
          color: toneColor(pointTones?.[idx], idx),
        };
        offset += dash;
        return slice;
      });
      const focused = activeIdx !== null ? slices[activeIdx] : null;
      const center = formatDonutCenter(focused ? focused.val : total, payload.unit, payload.unit_position);
      return (
        <div className={styles.donutWrap}>
          <svg className={styles.donutSvg} viewBox="0 0 160 160" role="group" aria-label={payload.title}>
            <circle cx="80" cy="80" r={radius} fill="none" stroke="var(--gc-border-soft)" strokeWidth="18" />
            <g transform="rotate(-90 80 80)">
              {slices
                .filter((sl) => sl.val > 0)
                .map((sl) => (
                  <circle
                    key={sl.idx}
                    cx="80"
                    cy="80"
                    r={radius}
                    fill="none"
                    stroke={sl.color}
                    strokeWidth={activeIdx === sl.idx ? 22 : 18}
                    strokeDasharray={`${sl.dash.toFixed(2)} ${Math.max(0, circ - sl.dash).toFixed(2)}`}
                    strokeDashoffset={(-sl.offset).toFixed(2)}
                    className={styles.chartInteractive}
                    tabIndex={0}
                    aria-label={`${sl.cat}: ${formatChartValue(sl.val, payload.unit, payload.unit_position)} (${sl.pct.toFixed(1)}%)`}
                    onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(sl.idx); }}
                    onMouseLeave={() => setActiveIdx(null)}
                    onFocus={() => setActiveIdx(sl.idx)}
                    onBlur={() => setActiveIdx(null)}
                  />
                ))}
            </g>
            <text
              x="80"
              y="76"
              textAnchor="middle"
              className={`${styles.donutCenterVal} ${center.small ? styles.donutCenterValSm : ""}`}
            >
              {center.main}
            </text>
            <text x="80" y="93" textAnchor="middle" className={styles.donutCenterLbl}>
              {focused ? `${focused.pct.toFixed(1)}%` : center.sub}
            </text>
          </svg>
          <div className={styles.donutLegend}>
            {slices.map((sl) => (
              <button
                key={sl.idx}
                type="button"
                className={`${styles.donutLegendItem} ${activeIdx === sl.idx ? styles.donutLegendActive : ""}`}
                onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(sl.idx); }}
                onMouseLeave={() => setActiveIdx(null)}
                onFocus={() => setActiveIdx(sl.idx)}
                onBlur={() => setActiveIdx(null)}
              >
                <span className={styles.legendDot} style={{ background: sl.color }} aria-hidden="true" />
                <span className={styles.truncate}>{sl.cat}</span>
                <span className={styles.donutLegendVal}>
                  {formatChartValue(sl.val, payload.unit, payload.unit_position)} · {sl.pct.toFixed(0)}%
                </span>
              </button>
            ))}
          </div>
        </div>
      );
    }

    if (payload.chart_type === "horizontal_bar") {
      const allVals = activeSeries.flatMap((s) => s.values);
      const hasNegative = allVals.some((v) => v < 0);
      const minRaw = Math.min(0, ...allVals);
      const maxRaw = Math.max(0, ...allVals);
      const range = maxRaw - minRaw || 1;
      const zeroPct = hasNegative ? (-minRaw / range) * 100 : 0;
      const maxPos = Math.max(0, ...allVals) || 1;
      return (
        <div className={styles.hbarList} role="img" aria-label={payload.title}>
          {cats.map((cat, cIdx) => {
            const rowAria = `${cat}: ${activeSeries
              .map((s) => `${s.name} ${formatChartValue(s.values[cIdx] ?? 0, payload.unit, payload.unit_position)}`)
              .join(", ")}`;
            return (
              <div
                key={`${cat}-${cIdx}`}
                className={`${styles.hbarRow} ${activeIdx === cIdx ? styles.hbarRowActive : ""}`}
                tabIndex={0}
                aria-label={rowAria}
                onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(cIdx); }}
                onMouseLeave={() => setActiveIdx(null)}
                onFocus={() => setActiveIdx(cIdx)}
                onBlur={() => setActiveIdx(null)}
              >
                <div className={styles.hbarHead}>
                  <span className={styles.hbarLabel}>{cat}</span>
                  <span className={styles.hbarVals}>
                    {activeSeries.map((s) => {
                      const val = s.values[cIdx] ?? 0;
                      return (
                        <span
                          key={s.origIdx}
                          className={`${styles.hbarValItem} ${val < 0 ? styles.vizToneDanger : ""}`}
                        >
                          {activeSeries.length > 1 && (
                            <span className={styles.legendDot} style={{ background: s.color }} aria-hidden="true" />
                          )}
                          <span>{formatChartValue(val, payload.unit, payload.unit_position)}</span>
                        </span>
                      );
                    })}
                  </span>
                </div>
                <div className={styles.hbarTracks}>
                  {activeSeries.map((s) => {
                    const val = s.values[cIdx] ?? 0;
                    if (hasNegative) {
                      const rawPct = (Math.abs(val) / range) * 100;
                      const widthPct = val === 0 ? 0 : Math.min(100, Math.max(1.5, rawPct));
                      const leftPct = val < 0 ? Math.max(0, zeroPct - widthPct) : zeroPct;
                      const barColor = val < 0 && activeSeries.length === 1 ? "var(--gc-danger)" : s.color;
                      return (
                        <div key={s.origIdx} className={`${styles.hbarTrack} ${styles.hbarTrackDiverge}`}>
                          <span
                            className={styles.hbarZeroLine}
                            style={{ left: `${zeroPct.toFixed(2)}%` }}
                            aria-hidden="true"
                          />
                          <div
                            className={`${styles.hbarFill} ${styles.hbarFillDiverge} ${val < 0 ? styles.hbarFillNeg : ""}`}
                            style={{
                              left: `${leftPct.toFixed(2)}%`,
                              width: `${widthPct.toFixed(2)}%`,
                              background: barColor,
                            }}
                          />
                        </div>
                      );
                    }
                    const pct = Math.min(100, Math.max(2, (val / maxPos) * 100));
                    const barColor =
                      activeSeries.length === 1 && pointTones?.[cIdx]
                        ? toneColor(pointTones[cIdx], cIdx)
                        : s.color;
                    return (
                      <div key={s.origIdx} className={styles.hbarTrack}>
                        <div
                          className={styles.hbarFill}
                          style={{
                            transform: `translateX(${(val === 0 ? 0 : pct) - 100}%)`,
                            background: barColor,
                          }}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      );
    }

    // Vertical grouped bar OR line chart
    const W = 520;
    const H = 200;
    const allVals = activeSeries.flatMap((s) => s.values);
    const minRaw = Math.min(0, ...allVals);
    const maxRaw = Math.max(0, ...allVals);
    const yMin = minRaw;
    const yMax = maxRaw === minRaw ? minRaw + 1 : maxRaw;
    const ticks = [yMin, yMin + (yMax - yMin) * 0.5, yMax];
    const maxTickChars = Math.max(...ticks.map((t) => formatAxisTick(t).length));
    const padL = Math.max(52, Math.min(72, Math.ceil(maxTickChars * 6.5 + 14)));
    const padR = 22;
    const padT = 14;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const ySpan = yMax - yMin || 1;
    const yOf = (v: number) => padT + plotH - ((v - yMin) / ySpan) * plotH;
    const zeroY = yOf(0);
    const showZeroBaseline = yMin < 0 && yMax > 0;
    const slotW = plotW / Math.max(1, cats.length);
    const maxLabelChars = Math.max(4, Math.min(10, Math.floor(slotW / 6.2)));
    const formatXLabel = (cat: string) =>
      cat.length > maxLabelChars ? `${cat.slice(0, Math.max(1, maxLabelChars - 1))}…` : cat;

    if (payload.chart_type === "line") {
      const lineInset = Math.min(20, plotW * 0.08);
      const lineSpanW = Math.max(1, plotW - lineInset * 2);
      const xOf = (idx: number) =>
        padL + lineInset + (idx / Math.max(1, cats.length - 1)) * lineSpanW;
      return (
        <svg className={styles.chartSvg} viewBox={`0 0 ${W} ${H}`} role="group" aria-label={payload.title}>
          {ticks.map((t, i) => {
            const y = yOf(t);
            return (
              <g key={i}>
                <line x1={padL} x2={W - padR} y1={y} y2={y} className={styles.chartGridLine} />
                <text x={padL - 8} y={y + 3.5} textAnchor="end" className={styles.chartAxisText}>
                  {formatAxisTick(t)}
                </text>
              </g>
            );
          })}
          {showZeroBaseline && (
            <line x1={padL} x2={W - padR} y1={zeroY} y2={zeroY} className={styles.chartZeroLine} />
          )}
          {activeIdx !== null && (
            <line
              x1={xOf(activeIdx)}
              x2={xOf(activeIdx)}
              y1={padT}
              y2={padT + plotH}
              className={styles.chartCrosshair}
            />
          )}
          {activeSeries.map((s) => {
            const pts = s.values.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(" ");
            const areaPts =
              activeSeries.length === 1
                ? `${xOf(0).toFixed(1)},${zeroY.toFixed(1)} ${pts} ${xOf(cats.length - 1).toFixed(1)},${zeroY.toFixed(1)}`
                : "";
            return (
              <g key={s.origIdx}>
                {areaPts && <polygon points={areaPts} fill={s.color} fillOpacity="0.11" />}
                <polyline
                  fill="none"
                  stroke={s.color}
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={pts}
                />
                {s.values.map((v, i) => (
                  <circle
                    key={i}
                    cx={xOf(i)}
                    cy={yOf(v)}
                    r={activeIdx === i ? 5 : 3.4}
                    fill={s.color}
                    stroke="var(--gc-bg)"
                    strokeWidth="1.5"
                    className={styles.chartInteractive}
                    tabIndex={0}
                    aria-label={`${s.name} · ${cats[i]}: ${formatChartValue(v, payload.unit, payload.unit_position)}`}
                    onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(i); }}
                    onMouseLeave={() => setActiveIdx(null)}
                    onFocus={() => setActiveIdx(i)}
                    onBlur={() => setActiveIdx(null)}
                  />
                ))}
              </g>
            );
          })}
          {cats.map((cat, i) => (
            <text key={i} x={xOf(i)} y={H - 10} textAnchor="middle" className={styles.chartAxisText}>
              {formatXLabel(cat)}
            </text>
          ))}
        </svg>
      );
    }

    // Grouped vertical bar chart
    const groupW = plotW / cats.length;
    const innerPad = Math.min(14, groupW * 0.18);
    const availW = Math.max(8, groupW - innerPad * 2);
    const barGap = activeSeries.length > 1 ? 3 : 0;
    const barW = Math.max(4, Math.min(34, (availW - barGap * (activeSeries.length - 1)) / activeSeries.length));
    const totalGroupBarsW = barW * activeSeries.length + barGap * (activeSeries.length - 1);

    return (
      <svg className={styles.chartSvg} viewBox={`0 0 ${W} ${H}`} role="group" aria-label={payload.title}>
        {ticks.map((t, i) => {
          const y = yOf(t);
          return (
            <g key={i}>
              <line x1={padL} x2={W - padR} y1={y} y2={y} className={styles.chartGridLine} />
              <text x={padL - 8} y={y + 3.5} textAnchor="end" className={styles.chartAxisText}>
                {formatAxisTick(t)}
              </text>
            </g>
          );
        })}
        {showZeroBaseline && (
          <line x1={padL} x2={W - padR} y1={zeroY} y2={zeroY} className={styles.chartZeroLine} />
        )}
        {cats.map((cat, cIdx) => {
          const groupStart = padL + cIdx * groupW + (groupW - totalGroupBarsW) / 2;
          return (
            <g key={cIdx}>
              {activeSeries.map((s, sPos) => {
                const v = s.values[cIdx] ?? 0;
                const yVal = yOf(v);
                const top = Math.min(yVal, zeroY);
                const h = Math.max(v === 0 ? 1 : 2, Math.abs(zeroY - yVal));
                const x = groupStart + sPos * (barW + barGap);
                const barFill =
                  activeSeries.length === 1 && pointTones?.[cIdx]
                    ? toneColor(pointTones[cIdx], cIdx)
                    : s.color;
                return (
                  <rect
                    key={s.origIdx}
                    x={x}
                    y={top}
                    width={barW}
                    height={h}
                    rx={3}
                    fill={barFill}
                    fillOpacity={activeIdx === null || activeIdx === cIdx ? 0.92 : 0.45}
                    className={styles.chartInteractive}
                    tabIndex={0}
                    aria-label={`${s.name} · ${cat}: ${formatChartValue(v, payload.unit, payload.unit_position)}`}
                    onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(cIdx); }}
                    onMouseLeave={() => setActiveIdx(null)}
                    onFocus={() => setActiveIdx(cIdx)}
                    onBlur={() => setActiveIdx(null)}
                  />
                );
              })}
              <text
                x={padL + cIdx * groupW + groupW / 2}
                y={H - 10}
                textAnchor="middle"
                className={styles.chartAxisText}
              >
                {formatXLabel(cat)}
              </text>
            </g>
          );
        })}
      </svg>
    );
  };

  return (
    <section
      className={`${styles.card} ${ui.card} ${isCollapsed ? ui.cardCollapsed : ""}`}
      style={embedded ? { boxShadow: "none", borderRadius: 10 } : undefined}
      aria-label={payload.title}
    >
      <header className={`${styles.header} ${ui.header} ${isCollapsed ? ui.headerCollapsed : ""}`}>
        <span className={`${styles.headerTitle} ${ui.headerTitle}`}>
          <span className={ui.headerIconPlain} aria-hidden="true">
            <WebIcon name="chart" size={13} />
          </span>
          <span className={styles.vizHeaderStack}>
            <span className={styles.truncate}>{payload.title}</span>
            {payload.subtitle && (
              <span className={styles.vizSubtitle} title={payload.subtitle}>
                {payload.subtitle}
              </span>
            )}
          </span>
        </span>
        <span className={styles.headerRight}>
          {!isCollapsed && (
            <span className={styles.vizModeSwitch} role="group" aria-label="Chart display mode">
              <button
                type="button"
                className={`${styles.vizModeBtn} ${viewMode === "chart" ? styles.vizModeBtnActive : ""}`}
                aria-pressed={viewMode === "chart"}
                onClick={() => setViewMode("chart")}
              >
                Chart
              </button>
              <button
                type="button"
                className={`${styles.vizModeBtn} ${viewMode === "data" ? styles.vizModeBtnActive : ""}`}
                aria-pressed={viewMode === "data"}
                onClick={() => setViewMode("data")}
              >
                Data
              </button>
            </span>
          )}
          {!embedded && (
            <button
              type="button"
              className={ui.collapseBtn}
              aria-expanded={!isCollapsed}
              aria-controls={isCollapsed ? undefined : bodyId}
              aria-label={isCollapsed ? `Expand ${payload.title}` : `Collapse ${payload.title}`}
              onClick={() => setCollapsed((c) => !c)}
            >
              <WebIcon name={isCollapsed ? "chevronDown" : "chevronUp"} size={12} />
            </button>
          )}
        </span>
      </header>

      {!isCollapsed && (
        <div id={bodyId}>
          {viewMode === "chart" ? (
        <div className={styles.chartBody}>
          {payload.series.length > 1 && (
            <div className={styles.chartLegend}>
              {payload.series.map((s, idx) => {
                const hidden = Boolean(hiddenSeries[idx]);
                return (
                  <button
                    key={`${s.name}-${idx}`}
                    type="button"
                    className={`${styles.chartLegendBtn} ${hidden ? styles.chartLegendHidden : ""}`}
                    aria-pressed={!hidden}
                    onClick={() => toggleSeries(idx)}
                  >
                    <span className={styles.legendDot} style={{ background: toneColor(s.tone, idx) }} aria-hidden="true" />
                    <span>{s.name}</span>
                  </button>
                );
              })}
            </div>
          )}

          {renderSvg()}

          {payload.chart_type !== "donut" && payload.chart_type !== "horizontal_bar" && (
            <div className={styles.chartReadout} role="status">
              {activeIdx !== null ? (
                <>
                  <span className={styles.chartReadoutCat}>{payload.categories[activeIdx]}</span>
                  {activeSeries.map((s) => (
                    <span key={s.origIdx} className={styles.chartReadoutItem}>
                      <span className={styles.legendDot} style={{ background: s.color }} aria-hidden="true" />
                      <span>{s.name}:</span>
                      <strong>{formatChartValue(s.values[activeIdx] ?? 0, payload.unit, payload.unit_position)}</strong>
                    </span>
                  ))}
                </>
              ) : (
                <span className={styles.chartReadoutHint}>Hover or focus a point to inspect values</span>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className={styles.vizTableWrap}>
          <table className={styles.vizTable}>
            <thead>
              <tr>
                <th scope="col" className={styles.vizAlignLeft}>Category</th>
                {payload.series.map((s, idx) => (
                  <th key={`${s.name}-${idx}`} scope="col" className={styles.vizAlignRight}>
                    {s.name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {payload.categories.map((cat, cIdx) => (
                <tr key={`${cat}-${cIdx}`}>
                  <td className={`${styles.vizAlignLeft} ${ui.tableCellCompact}`}>{cat}</td>
                  {payload.series.map((s, sIdx) => (
                    <td key={sIdx} className={`${styles.vizAlignRight} ${ui.tableCellCompact} ${styles.vizNumCell}`}>
                      {formatChartValue(s.values[cIdx] ?? 0, payload.unit, payload.unit_position)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
        </div>
      )}
    </section>
  );
}

/* ── CopilotKit v2 `useComponent` registration (strictly sanitized props, followUp: false) ── */
const VIZ_KPI_SCHEMA = z.object({
  kind: z.literal("viz_kpi"),
  version: z.literal(1),
  title: z.string(),
  subtitle: z.string().optional(),
  items: z.array(
    z.object({
      label: z.string(),
      value: z.string(),
      delta: z.string().optional(),
      trend: z.enum(["up", "down", "flat"]).optional(),
      tone: z.enum(["positive", "negative", "neutral", "warn"]).optional(),
      note: z.string().optional(),
      sparkline: z.array(z.number()).optional(),
    }),
  ),
});

const VIZ_TABLE_SCHEMA = z.object({
  kind: z.literal("viz_table"),
  version: z.literal(1),
  title: z.string(),
  subtitle: z.string().optional(),
  columns: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      align: z.enum(["left", "right", "center"]).optional(),
      kind: z.enum(["text", "number", "badge"]).optional(),
    }),
  ),
  rows: z.array(
    z.array(
      z.object({
        text: z.string(),
        tone: z.enum(["default", "accent", "info", "warn", "danger", "muted"]).optional(),
      }),
    ),
  ),
  highlight_row: z.number().optional(),
  footnote: z.string().optional(),
  truncated: z.boolean().optional(),
});

const VIZ_CHART_SCHEMA = z.object({
  kind: z.literal("viz_chart"),
  version: z.literal(1),
  title: z.string(),
  subtitle: z.string().optional(),
  chart_type: z.enum(["bar", "horizontal_bar", "line", "donut"]),
  categories: z.array(z.string()),
  series: z.array(
    z.object({
      name: z.string(),
      values: z.array(z.number()),
      tone: z.enum(["mint", "sky", "indigo", "amber", "rose", "violet"]).optional(),
    }),
  ),
  unit: z.string().optional(),
  unit_position: z.enum(["prefix", "suffix"]).optional(),
});

function SafeKpiComponent(props: z.infer<typeof VIZ_KPI_SCHEMA>) {
  const clean = sanitizeToolUiPayload(props);
  if (!clean || clean.kind !== "viz_kpi") return null;
  return <KpiGridCard payload={clean} />;
}

function SafeTableComponent(props: z.infer<typeof VIZ_TABLE_SCHEMA>) {
  const clean = sanitizeToolUiPayload(props);
  if (!clean || clean.kind !== "viz_table") return null;
  return <ComparisonTableCard payload={clean} />;
}

function SafeChartComponent(props: z.infer<typeof VIZ_CHART_SCHEMA>) {
  const clean = sanitizeToolUiPayload(props);
  if (!clean || clean.kind !== "viz_chart") return null;
  return <ChartCard payload={clean} />;
}

/** Registers TINA's Level-2 GenUI visual components into CopilotKit v2 via `useComponent`.
 *  Must be mounted inside `<CopilotKitContext.Provider>` (`TinaCopilotProvider`). */
export function TinaVisualComponentsRegistry() {
  useComponent(
    {
      name: "render_kpi",
      description: "Display a structured KPI metrics grid card.",
      parameters: VIZ_KPI_SCHEMA,
      render: SafeKpiComponent,
      agentId: "tina",
      followUp: false,
    },
    [],
  );
  useComponent(
    {
      name: "render_table",
      description: "Display an interactive sortable and filterable comparison table.",
      parameters: VIZ_TABLE_SCHEMA,
      render: SafeTableComponent,
      agentId: "tina",
      followUp: false,
    },
    [],
  );
  useComponent(
    {
      name: "render_chart",
      description: "Display a responsive pure-SVG chart (bar, horizontal_bar, line, or donut).",
      parameters: VIZ_CHART_SCHEMA,
      render: SafeChartComponent,
      agentId: "tina",
      followUp: false,
    },
    [],
  );
  return null;
}
