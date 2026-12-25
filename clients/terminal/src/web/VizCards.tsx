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
import { safeCsvFilename } from "./openui/openuiGuard";
import styles from "./ToolResultCards.module.css";
import ui from "./genUiCardsCompact.module.css";
import board from "./vizCardsBoard.module.css";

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
  const sign = v < 0 ? "-" : "";
  const abs = Math.abs(v);
  let absStr: string;
  if (abs >= 1_000_000_000) absStr = `${(abs / 1_000_000_000).toFixed(1).replace(/\.0$/, "")}B`;
  else if (abs >= 1_000_000) absStr = `${(abs / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  else if (Number.isInteger(abs)) absStr = abs.toLocaleString("en-US");
  else absStr = Number(abs.toFixed(2)).toLocaleString("en-US");
  if (!unit) return `${sign}${absStr}`;
  if (pos === "prefix") return `${sign}${unit}${absStr}`;
  return unit === "%" ? `${sign}${absStr}%` : `${sign}${absStr} ${unit}`;
}

function formatSeriesDelta(
  prev: number,
  cur: number,
  unit?: string,
  unitPos?: "prefix" | "suffix",
): { text: string; tone: "up" | "down" | "flat" } {
  const diff = cur - prev;
  if (diff === 0) return { text: "0%", tone: "flat" };
  if (prev !== 0) {
    const absPct = (Math.abs(diff) / Math.abs(prev)) * 100;
    const rounded = absPct.toFixed(1).replace(/\.0$/, "");
    if (rounded === "0") {
      return { text: diff > 0 ? "+<0.1%" : "-<0.1%", tone: diff > 0 ? "up" : "down" };
    }
    return { text: `${diff > 0 ? "+" : "-"}${rounded}%`, tone: diff > 0 ? "up" : "down" };
  }
  const formatted = formatChartValue(Math.abs(diff), unit, unitPos);
  return { text: `${diff > 0 ? "+" : "-"}${formatted}`, tone: diff > 0 ? "up" : "down" };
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

const STRUCTURED_NUM_RE =
  /^([+-])?\s*([$€£¥₫])?\s*([+-])?\s*(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d{1,3}(?:\.\d{3}){2,}(?:,\d+)?|\d{1,3}(?:\.\d{3})+,\d+|\d+(?:\.\d+)?)\s*(%|[₫$€£¥])?$/;

export function parseSortableNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const m = STRUCTURED_NUM_RE.exec(trimmed);
  if (!m) return null;
  const [, leadSign, prefixCur, innerSign, body, suffix] = m;
  if (leadSign && innerSign) return null;
  const sign = leadSign || innerSign || "";
  let normalized = body;
  if (/^\d{1,3}(?:\.\d{3}){2,}(?:,\d+)?$/.test(body) || /^\d{1,3}(?:\.\d{3})+,\d+$/.test(body)) {
    normalized = body.replace(/\./g, "").replace(",", ".");
  } else if (
    (prefixCur === "₫" || suffix === "₫") &&
    /^\d{1,3}(?:\.\d{3})+$/.test(body)
  ) {
    normalized = body.replace(/\./g, "");
  } else {
    normalized = body.replace(/,/g, "");
  }
  const n = Number(`${sign}${normalized}`);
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

const CSV_FORMULA_PREFIX_RE = /^[\s\x00-\x1f\x7f\u200b-\u200d\u2060\ufeff]*[=+\-@\t\r]/;
const PLAIN_FINITE_NUM_RE = /^[+-]?\d+(?:\.\d+)?$/;

/** Neutralize spreadsheet formula injection (OWASP CSV injection defense, blocking zero-width,
 *  NUL/C0 control chars, and tab-prefixed values) while keeping exact plain numbers numeric and
 *  RFC-4180 quoting special/whitespace-padded cells. */
export function sanitizeCsvCell(raw: string): string {
  const normalized = raw.replace(/\x00/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  let safe = normalized;
  if (CSV_FORMULA_PREFIX_RE.test(normalized) && !PLAIN_FINITE_NUM_RE.test(normalized)) {
    safe = `'${normalized}`;
  }
  if (/[,"\r\n\t]/.test(safe) || normalized !== normalized.trim()) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

/** Serialize a `viz_table` payload into an RFC-4180 CSV string with UTF-8 BOM (Vietnamese Excel
 *  compatibility) and OWASP formula-injection protection. */
export function tableToCsv(payload: UiVizTablePayload): string {
  const header = payload.columns.map((c) => sanitizeCsvCell(c.label)).join(",");
  const rows = payload.rows.map((row) =>
    payload.columns.map((_c, idx) => sanitizeCsvCell(row[idx]?.text ?? "")).join(","),
  );
  return `\uFEFF${[header, ...rows].join("\r\n")}\r\n`;
}

export function tableCsvFilename(title: string): string {
  return safeCsvFilename(title);
}

/** Build a smooth Fritsch-Carlson monotone cubic Bezier SVG path that never overshoots peaks or
 *  dips below zero baselines. Safely degrades to straight segments for <=2 points or zero dx. */
export function buildMonotoneCubicPath(points: ReadonlyArray<{ x: number; y: number }>): string {
  const n = points.length;
  if (n === 0) return "";
  if (n === 1) return `M ${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`;
  if (n === 2) {
    return `M ${points[0].x.toFixed(1)},${points[0].y.toFixed(1)} L ${points[1].x.toFixed(1)},${points[1].y.toFixed(1)}`;
  }

  const dx: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const dxi = points[i + 1].x - points[i].x;
    dx.push(dxi);
    slopes.push(Math.abs(dxi) > 1e-6 ? (points[i + 1].y - points[i].y) / dxi : 0);
  }

  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = slopes[0];
  tangents[n - 1] = slopes[n - 2];
  for (let i = 1; i < n - 1; i += 1) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      tangents[i] = 0;
    } else {
      tangents[i] = (slopes[i - 1] + slopes[i]) / 2;
    }
  }

  for (let i = 0; i < n - 1; i += 1) {
    const s = slopes[i];
    if (Math.abs(s) <= 1e-9) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const alpha = tangents[i] / s;
    const beta = tangents[i + 1] / s;
    const mag = alpha * alpha + beta * beta;
    if (mag > 9) {
      const tau = 3 / Math.sqrt(mag);
      tangents[i] = tau * alpha * s;
      tangents[i + 1] = tau * beta * s;
    }
  }

  const segs: string[] = [`M ${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`];
  for (let i = 0; i < n - 1; i += 1) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const step = dx[i];
    if (Math.abs(step) <= 1e-6) {
      segs.push(`L ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`);
      continue;
    }
    const c1x = p0.x + step / 3;
    const c1y = p0.y + (tangents[i] * step) / 3;
    const c2x = p1.x - step / 3;
    const c2y = p1.y - (tangents[i + 1] * step) / 3;
    segs.push(
      `C ${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p1.x.toFixed(1)},${p1.y.toFixed(1)}`,
    );
  }
  return segs.join(" ");
}

function roundedTopRectPath(x: number, y: number, w: number, h: number, radius: number): string {
  const r = Math.max(0, Math.min(radius, w / 2, h));
  if (r <= 0.1) {
    return `M ${x.toFixed(1)},${y.toFixed(1)} H ${(x + w).toFixed(1)} V ${(y + h).toFixed(1)} H ${x.toFixed(1)} Z`;
  }
  return [
    `M ${x.toFixed(1)},${(y + h).toFixed(1)}`,
    `V ${(y + r).toFixed(1)}`,
    `Q ${x.toFixed(1)},${y.toFixed(1)} ${(x + r).toFixed(1)},${y.toFixed(1)}`,
    `H ${(x + w - r).toFixed(1)}`,
    `Q ${(x + w).toFixed(1)},${y.toFixed(1)} ${(x + w).toFixed(1)},${(y + r).toFixed(1)}`,
    `V ${(y + h).toFixed(1)}`,
    "Z",
  ].join(" ");
}

function safeSvgId(rawId: string): string {
  return rawId.replace(/[^a-zA-Z0-9_-]/g, "");
}

type KpiResolvedTone =
  | "default"
  | "accent"
  | "info"
  | "warn"
  | "danger"
  | "positive"
  | "negative"
  | "neutral"
  | undefined;

function KpiSparkline({ values, tone }: { values: number[]; tone?: KpiResolvedTone }) {
  const rawGradId = useId();
  const gradId = `kpi-sp-${safeSvgId(rawGradId)}`;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const isFlat = max === min;
  const span = max - min || 1;
  const w = 88;
  const h = 24;
  // Preserve pad=2 on flat sparklines for exact horizontal geometry; give curved endpoints 3.5px clearance so dot never clips
  const pad = isFlat ? 2 : 3.5;
  const coords = values.map((v, i) => {
    const x = pad + (i / Math.max(1, values.length - 1)) * (w - pad * 2);
    const y = isFlat ? h / 2 : h - pad - ((v - min) / span) * (h - pad * 2);
    return { x, y };
  });
  const pts = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`);
  const last = coords[coords.length - 1];
  const linePath = isFlat ? "" : buildMonotoneCubicPath(coords);
  const areaPath = isFlat
    ? `${coords[0].x.toFixed(1)},${(h - pad).toFixed(1)} ${pts.join(" ")} ${last.x.toFixed(1)},${(h - pad).toFixed(1)}`
    : `${linePath} L ${last.x.toFixed(1)},${(h - pad).toFixed(1)} L ${coords[0].x.toFixed(1)},${(h - pad).toFixed(1)} Z`;
  const stroke =
    tone === "info"
      ? "var(--gc-info, var(--blue))"
      : tone === "negative" || tone === "danger"
        ? "var(--gc-danger)"
        : tone === "warn"
          ? "var(--gc-warn)"
          : tone === "neutral" || tone === "default"
            ? "var(--tw-text-3)"
            : "var(--gc-accent-strong)";
  return (
    <svg className={styles.kpiSparkline} viewBox={`0 0 ${w} ${h}`} aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" style={{ stopColor: stroke }} stopOpacity="0.28" />
          <stop offset="100%" style={{ stopColor: stroke }} stopOpacity="0" />
        </linearGradient>
      </defs>
      {isFlat ? (
        <>
          <polygon points={areaPath} fill={`url(#${gradId})`} />
          <polyline fill="none" stroke={stroke} strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" points={pts.join(" ")} />
        </>
      ) : (
        <>
          <path d={areaPath} fill={`url(#${gradId})`} />
          <path fill="none" stroke={stroke} strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" d={linePath} />
        </>
      )}
      {last && (
        <circle cx={last.x} cy={last.y} r="2.2" fill={stroke} stroke="var(--gc-bg)" strokeWidth="1" />
      )}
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
      className={`${styles.card} ${ui.card} ${board.card} ${isCollapsed ? ui.cardCollapsed : ""}`}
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
            const topBarTone =
              rawTone === "info"
                ? board.kpiAccentInfo
                : rawTone === "positive" || rawTone === "accent"
                  ? board.kpiAccentPositive
                  : rawTone === "negative" || rawTone === "danger"
                    ? board.kpiAccentDanger
                    : rawTone === "warn"
                      ? board.kpiAccentWarn
                      : "";
            const srToneLabel =
              !item.delta && !trendGlyph
                ? rawTone === "negative" || rawTone === "danger"
                  ? "Critical"
                  : rawTone === "warn"
                    ? "Warning"
                    : rawTone === "positive" || rawTone === "accent"
                      ? "Positive"
                      : rawTone === "info"
                        ? "Info"
                        : ""
                : "";
            return (
              <div key={`${item.label}-${idx}`} className={`${styles.kpiTile} ${ui.kpiTileCompact} ${board.kpiTileBoard}`}>
                {topBarTone && <span className={`${board.kpiTileAccentBar} ${topBarTone}`} aria-hidden="true" />}
                <span className={styles.kpiLabel}>{item.label}</span>
                <div className={styles.kpiValueRow}>
                  <span
                    className={`${styles.kpiValue} ${ui.kpiValueCompact}`}
                    style={valueAccent ? { color: valueAccent } : undefined}
                  >
                    {item.value}
                    {srToneLabel && <span className={board.srOnly}> ({srToneLabel})</span>}
                  </span>
                  {item.sparkline && item.sparkline.length >= 2 && (
                    <KpiSparkline values={item.sparkline} tone={rawTone} />
                  )}
                </div>
                {(item.delta || trendGlyph) && (
                  <span className={badgeTone}>
                    {trendGlyph && <span aria-hidden="true">{trendGlyph}</span>}
                    <span>{item.delta || item.trend}</span>
                  </span>
                )}
                {item.note && <span className={`${styles.kpiNote} ${board.kpiFooterBand}`}>{item.note}</span>}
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
  const [activeFacet, setActiveFacet] = useState<string | null>(null);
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
    setActiveFacet(null);
    setExpanded(false);
    setCollapsed(false);
    setCopied(false);
  }, [payloadKey]);

  // BoardUI Data Table: scan all badge columns and pick the first with 2..8 case-insensitive groups
  const facetInfo = useMemo(() => {
    if (payload.rows.length < 2) return null;
    for (let colIdx = 0; colIdx < payload.columns.length; colIdx += 1) {
      if (payload.columns[colIdx]?.kind !== "badge") continue;
      const counts = new Map<string, { key: string; label: string; count: number; tone?: UiVizCellTone }>();
      let emptyCount = 0;
      for (const row of payload.rows) {
        const cell = row[colIdx];
        const rawVal = cell?.text.trim() ?? "";
        if (!rawVal) {
          emptyCount += 1;
          continue;
        }
        const normKey = rawVal.toLowerCase();
        const existing = counts.get(normKey);
        if (existing) {
          existing.count += 1;
          if ((!existing.tone || existing.tone === "default") && cell?.tone && cell.tone !== "default") {
            existing.tone = cell.tone;
          }
        } else {
          counts.set(normKey, { key: normKey, label: rawVal, count: 1, tone: cell?.tone });
        }
      }
      const totalGroups = counts.size + (emptyCount > 0 ? 1 : 0);
      if (counts.size >= 2 && totalGroups <= 8) {
        const options = Array.from(counts.values());
        if (emptyCount > 0) {
          options.push({ key: "__empty__", label: "(Empty)", count: emptyCount, tone: "muted" });
        }
        return {
          colIdx,
          label: payload.columns[colIdx].label,
          options,
        };
      }
    }
    return null;
  }, [payload.columns, payload.rows]);

  // BoardUI Data Table: compute per-column positive scale for inline Bar-in-Cell backgrounds
  const numericColMax = useMemo(() => {
    const scaleByCol = new Map<number, number>();
    payload.columns.forEach((col, colIdx) => {
      if (col.kind !== "number" || col.align === "center") return;
      let maxVal = 0;
      let minVal = Number.POSITIVE_INFINITY;
      let positiveCount = 0;
      let hasNegative = false;
      let numericCount = 0;
      let percentCount = 0;
      for (const row of payload.rows) {
        const rawText = (row[colIdx]?.text ?? "").trim();
        const n = parseSortableNumber(rawText);
        if (n === null) continue;
        numericCount += 1;
        if (rawText.endsWith("%")) percentCount += 1;
        if (n < 0) {
          hasNegative = true;
          break;
        }
        if (n < minVal) minVal = n;
        if (n > maxVal) maxVal = n;
        if (n > 0) positiveCount += 1;
      }
      const isPercentScale = numericCount > 0 && percentCount === numericCount && maxVal <= 100;
      if (!hasNegative && positiveCount >= 2 && maxVal > 0 && (minVal < maxVal || isPercentScale)) {
        scaleByCol.set(colIdx, isPercentScale ? 100 : maxVal);
      }
    });
    return scaleByCol;
  }, [payload.columns, payload.rows]);

  const indexedRows = useMemo(
    () => payload.rows.map((cells, origIdx) => ({ cells, origIdx })),
    [payload.rows],
  );

  const processedRows = useMemo(() => {
    const q = filterText.trim().toLowerCase();
    let filtered = indexedRows;
    if (facetInfo && activeFacet !== null) {
      filtered = filtered.filter((r) => {
        const cellText = (r.cells[facetInfo.colIdx]?.text.trim() ?? "").toLowerCase();
        return activeFacet === "__empty__" ? cellText === "" : cellText === activeFacet;
      });
    }
    if (q) {
      filtered = filtered.filter((r) => r.cells.some((c) => c.text.toLowerCase().includes(q)));
    }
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
  }, [activeFacet, facetInfo, filterText, indexedRows, sortCol, sortDir]);

  const filteredPayload = useMemo<UiVizTablePayload>(
    () => ({
      ...payload,
      rows: processedRows.map((r) => r.cells),
    }),
    [payload, processedRows],
  );

  const visibleRows = expanded ? processedRows : processedRows.slice(0, DEFAULT_TABLE_ROWS);
  const useStickyHead = expanded && visibleRows.length > 8;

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
    if (processedRows.length === 0 || typeof navigator === "undefined" || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(tableToMarkdown(filteredPayload));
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

  const handleExportCsv = () => {
    if (
      processedRows.length === 0 ||
      typeof window === "undefined" ||
      typeof document === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function"
    ) {
      return;
    }
    const csv = tableToCsv(filteredPayload);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const revokeObjectURL = typeof URL.revokeObjectURL === "function" ? URL.revokeObjectURL.bind(URL) : null;
    let link: HTMLAnchorElement | null = null;
    try {
      link = document.createElement("a");
      link.href = url;
      link.download = tableCsvFilename(payload.title);
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
    } catch {
      /* ignore browser download refusal */
    } finally {
      link?.remove();
      let revoked = false;
      const revoke = () => {
        if (revoked) return;
        revoked = true;
        try {
          revokeObjectURL?.(url);
        } catch {
          /* ignore */
        }
      };
      window.setTimeout(revoke, 1500);
    }
  };

  const facetDotClass = (tone?: UiVizCellTone): string => {
    if (tone === "accent") return board.facetDotAccent;
    if (tone === "info") return board.facetDotInfo;
    if (tone === "warn") return board.facetDotWarn;
    if (tone === "danger") return board.facetDotDanger;
    return board.facetDotMuted;
  };

  return (
    <section
      className={`${styles.card} ${ui.card} ${board.card} ${collapsed ? ui.cardCollapsed : ""}`}
      aria-label={payload.title}
    >
      <header className={`${styles.header} ${ui.header} ${board.tableHeader} ${collapsed ? ui.headerCollapsed : ""}`}>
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
        <span className={`${styles.headerRight} ${board.tableHeaderActions}`}>
          <span className={styles.badge}>
            {activeFacet !== null || filterText.trim()
              ? `${processedRows.length}/${payload.rows.length}${payload.truncated ? "+" : ""}`
              : `${payload.rows.length}${payload.truncated ? "+" : ""}`}
          </span>
          <button
            type="button"
            className={`${styles.ghostBtn} ${board.actionBtnCompact}`}
            aria-label={`Export ${payload.title} as CSV`}
            title="Export CSV"
            disabled={processedRows.length === 0}
            onClick={handleExportCsv}
          >
            <WebIcon name="download" size={11} />
            <span className={board.tableActionLabel}>CSV</span>
          </button>
          <button
            type="button"
            className={`${styles.ghostBtn} ${board.actionBtnCompact}`}
            aria-label={`Copy ${payload.title} as Markdown`}
            title="Copy Markdown"
            disabled={processedRows.length === 0}
            onClick={() => void handleCopyMarkdown()}
          >
            <WebIcon name={copied ? "check" : "copy"} size={11} />
            <span className={board.tableActionLabel}>{copied ? "Copied" : "Copy"}</span>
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
          {facetInfo && (
            <div className={board.facetBar} role="group" aria-label={`Filter ${payload.title} by ${facetInfo.label}`}>
              <span className={board.facetLabel}>{facetInfo.label}:</span>
              <button
                type="button"
                className={`${board.facetPill} ${activeFacet === null ? board.facetPillActive : ""}`}
                aria-pressed={activeFacet === null}
                onClick={() => setActiveFacet(null)}
              >
                <span>All</span>
                <span className={board.facetCount}>{payload.rows.length}</span>
              </button>
              {facetInfo.options.map((opt) => {
                const selected = activeFacet === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    className={`${board.facetPill} ${selected ? board.facetPillActive : ""}`}
                    aria-pressed={selected}
                    onClick={() => setActiveFacet((cur) => (cur === opt.key ? null : opt.key))}
                  >
                    <span className={`${board.facetDot} ${facetDotClass(opt.tone)}`} aria-hidden="true" />
                    <span>{opt.label}</span>
                    <span className={board.facetCount}>{opt.count}</span>
                  </button>
                );
              })}
            </div>
          )}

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

      <div className={`${styles.vizTableWrap} ${useStickyHead ? board.tableScrollSticky : ""}`}>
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
                      const colScale = numericColMax.get(cIdx);
                      const numVal = colScale ? parseSortableNumber(cell.text) : null;
                      const barPct =
                        colScale && numVal !== null && numVal > 0
                          ? Math.min(100, Math.max(4, (numVal / colScale) * 100))
                          : 0;
                      return (
                        <td
                          key={col?.key ?? cIdx}
                          className={`${alignCls} ${ui.tableCellCompact} ${col?.kind === "number" ? styles.vizNumCell : ""}`}
                        >
                          {barPct > 0 ? (
                            <div className={`${board.numBarWrap} ${col?.align === "right" ? board.numBarWrapRight : ""}`}>
                              <span className={board.numBarTrack} aria-hidden="true">
                                <span
                                  className={`${board.numBarFill} ${col?.align !== "right" ? board.numBarFillLeft : ""}`}
                                  style={{ width: `${barPct.toFixed(1)}%` }}
                                />
                              </span>
                              <span className={`${cellToneClass(cell.tone, false)} ${board.numBarValue}`}>
                                {cell.text || "—"}
                              </span>
                            </div>
                          ) : isBadge && cell.text ? (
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

/** 3. Pure SVG Chart Card (`render_chart`: bar, horizontal_bar, stacked_bar, line, donut, progress_ring). */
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
  const rawSvgId = useId();
  const svgId = `vc-${safeSvgId(rawSvgId)}`;
  const [viewMode, setViewMode] = useState<"chart" | "data">("chart");
  const [hiddenSeries, setHiddenSeries] = useState<Record<number, boolean>>({});
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const pointerFocusRef = useRef(false);
  const payloadKey = useMemo(() => JSON.stringify(payload), [payload]);
  const prevKeyRef = useRef(payloadKey);

  const handlePointerDownFocusGuard = () => {
    pointerFocusRef.current = true;
  };
  const handleKeyboardFocus = (idx: number) => {
    if (pointerFocusRef.current) {
      pointerFocusRef.current = false;
      return;
    }
    setActiveIdx(idx);
  };
  const handleToggleClick = (idx: number) => {
    pointerFocusRef.current = false;
    setActiveIdx((cur) => (cur === idx ? null : idx));
  };

  useEffect(() => {
    if (prevKeyRef.current === payloadKey) return;
    prevKeyRef.current = payloadKey;
    setViewMode("chart");
    setHiddenSeries({});
    setActiveIdx(null);
    setCollapsed(false);
  }, [payloadKey]);

  const isCollapsed = collapsed && !embedded;

  const activeSeries = useMemo(() => {
    const mapped = payload.series.map((s, idx) => ({ ...s, origIdx: idx, color: toneColor(s.tone, idx) }));
    const visible = mapped.filter((s) => !hiddenSeries[s.origIdx]);
    return visible.length > 0 ? visible : mapped;
  }, [hiddenSeries, payload.series]);

  // Render-safe active index (prevents 1-frame stale crosshair/readout when payload shrinks)
  const safeActiveIdx =
    activeIdx !== null && activeIdx >= 0 && activeIdx < payload.categories.length ? activeIdx : null;

  // BoardUI Chart Metric Hero: headline stat + delta/peak/avg above the chart canvas
  const heroSummary = useMemo(() => {
    const cats = payload.categories;
    if (activeSeries.length === 0 || cats.length === 0) return null;

    if (payload.chart_type === "line") {
      const primary = activeSeries[0];
      const vals = primary.values;
      const pointCount = Math.min(vals.length, cats.length);
      if (pointCount === 0) return null;
      const lastIdx = pointCount - 1;
      const latest = vals[lastIdx] ?? 0;
      const prev = pointCount >= 2 ? vals[lastIdx - 1] : undefined;
      const delta =
        prev !== undefined ? formatSeriesDelta(prev, latest, payload.unit, payload.unit_position) : undefined;
      let sum = 0;
      let peakIdx = 0;
      for (let i = 0; i < pointCount; i += 1) {
        const v = vals[i] ?? 0;
        sum += v;
        if (v > (vals[peakIdx] ?? 0)) peakIdx = i;
      }
      const avg = sum / pointCount;
      const showSeriesSuffix = activeSeries.length > 1 && primary.name !== "Value";
      return {
        label: showSeriesSuffix
          ? `${primary.name} · ${cats[lastIdx]}`
          : `Latest · ${cats[lastIdx]}`,
        value: formatChartValue(latest, payload.unit, payload.unit_position),
        deltaText: delta?.text,
        deltaTone: delta?.tone ?? ("flat" as const),
        stats: [
          {
            label: showSeriesSuffix ? `Peak (${primary.name})` : "Peak",
            value: `${formatChartValue(vals[peakIdx] ?? 0, payload.unit, payload.unit_position)} (${cats[peakIdx]})`,
          },
          { label: "Avg", value: formatChartValue(avg, payload.unit, payload.unit_position) },
        ],
      };
    }

    if (payload.chart_type === "donut") {
      const primary = activeSeries[0];
      const vals = cats.map((_c, idx) => Math.max(0, primary.values[idx] ?? 0));
      const total = vals.reduce((a, b) => a + b, 0);
      const nonZeroCount = vals.filter((v) => v > 0).length;
      let topIdx = 0;
      for (let i = 1; i < vals.length; i += 1) {
        if (vals[i] > vals[topIdx]) topIdx = i;
      }
      const topVal = vals[topIdx] ?? 0;
      const topShare = total > 0 ? `${Math.round((topVal / total) * 100)}%` : undefined;
      const avg = total / cats.length;
      return {
        label: `Top slice · ${cats[topIdx]}`,
        value: formatChartValue(topVal, payload.unit, payload.unit_position),
        deltaText: topShare,
        deltaTone: "flat" as const,
        stats: [
          { label: "Slices", value: `${nonZeroCount}/${cats.length}` },
          { label: "Avg", value: formatChartValue(avg, payload.unit, payload.unit_position) },
        ],
      };
    }

    if (payload.chart_type === "progress_ring") {
      const primary = activeSeries[0];
      const ringCount = Math.min(5, cats.length);
      const vals = cats.slice(0, ringCount).map((_c, idx) => Math.max(0, primary.values[idx] ?? 0));
      const maxVal = Math.max(0, ...vals);
      const isPctScale = payload.unit === "%" || (!payload.unit && maxVal <= 100);
      if (ringCount === 1) {
        const v0 = vals[0] ?? 0;
        const rem = 100 - v0;
        const deltaText = isPctScale
          ? v0 >= 100
            ? "Goal met"
            : rem < 1
              ? "<1% left"
              : `${Math.round(rem)}% left`
          : undefined;
        return {
          label: cats[0],
          value: formatChartValue(v0, payload.unit, payload.unit_position),
          deltaText,
          deltaTone: (v0 >= 100 ? "up" : "flat") as "up" | "down" | "flat",
          stats: [{ label: "Rings", value: "1" }],
        };
      }
      const avg = vals.reduce((a, b) => a + b, 0) / ringCount;
      let topIdx = 0;
      let lowIdx = 0;
      for (let i = 1; i < vals.length; i += 1) {
        if (vals[i] > vals[topIdx]) topIdx = i;
        if (vals[i] < vals[lowIdx]) lowIdx = i;
      }
      return {
        label: primary.name !== "Value" ? `Average · ${primary.name}` : "Average",
        value: formatChartValue(avg, payload.unit, payload.unit_position),
        deltaText: undefined,
        deltaTone: "flat" as const,
        stats: [
          { label: "Top", value: `${cats[topIdx]} (${formatChartValue(vals[topIdx], payload.unit, payload.unit_position)})` },
          { label: "Low", value: `${cats[lowIdx]} (${formatChartValue(vals[lowIdx], payload.unit, payload.unit_position)})` },
        ],
      };
    }

    if (payload.chart_type === "stacked_bar") {
      const catTotals = cats.map((_c, idx) =>
        activeSeries.reduce((acc, s) => acc + Math.max(0, s.values[idx] ?? 0), 0),
      );
      const total = catTotals.reduce((a, b) => a + b, 0);
      const avg = total / cats.length;
      let topIdx = 0;
      for (let i = 1; i < catTotals.length; i += 1) {
        if (catTotals[i] > catTotals[topIdx]) topIdx = i;
      }
      if (payload.unit === "%") {
        const pctLabel =
          activeSeries.length === 1
            ? activeSeries[0].name === "Value"
              ? "Average"
              : `Average · ${activeSeries[0].name}`
            : `Avg Stack · ${activeSeries.length} series`;
        return {
          label: pctLabel,
          value: formatChartValue(avg, payload.unit, payload.unit_position),
          deltaText: undefined,
          deltaTone: "flat" as const,
          stats: [
            { label: "Top", value: `${cats[topIdx]} (${formatChartValue(catTotals[topIdx], payload.unit, payload.unit_position)})` },
            { label: "Categories", value: String(cats.length) },
          ],
        };
      }
      return {
        label:
          activeSeries.length === 1
            ? activeSeries[0].name === "Value"
              ? "Total"
              : `Total · ${activeSeries[0].name}`
            : `Total · ${activeSeries.length} series`,
        value: formatChartValue(total, payload.unit, payload.unit_position),
        deltaText: undefined,
        deltaTone: "flat" as const,
        stats: [
          { label: "Top", value: `${cats[topIdx]} (${formatChartValue(catTotals[topIdx], payload.unit, payload.unit_position)})` },
          { label: "Avg", value: formatChartValue(avg, payload.unit, payload.unit_position) },
        ],
      };
    }

    // Percentage bars/hbars must never sum percentages ("Total: 350%") — surface Avg + Top/Low instead
    if (payload.unit === "%") {
      const allSeriesVals = cats.map((_c, idx) => {
        const sSum = activeSeries.reduce((acc, s) => acc + (s.values[idx] ?? 0), 0);
        return sSum / activeSeries.length;
      });
      const avg = allSeriesVals.reduce((a, b) => a + b, 0) / cats.length;
      let topIdx = 0;
      let lowIdx = 0;
      for (let i = 1; i < allSeriesVals.length; i += 1) {
        if (allSeriesVals[i] > allSeriesVals[topIdx]) topIdx = i;
        if (allSeriesVals[i] < allSeriesVals[lowIdx]) lowIdx = i;
      }
      const seriesLabel =
        activeSeries.length === 1 && activeSeries[0].name !== "Value"
          ? `Average · ${activeSeries[0].name}`
          : "Average";
      return {
        label: seriesLabel,
        value: formatChartValue(avg, payload.unit, payload.unit_position),
        deltaText: undefined,
        deltaTone: "flat" as const,
        stats: [
          { label: "Top", value: `${cats[topIdx]} (${formatChartValue(allSeriesVals[topIdx], payload.unit, payload.unit_position)})` },
          { label: "Low", value: `${cats[lowIdx]} (${formatChartValue(allSeriesVals[lowIdx], payload.unit, payload.unit_position)})` },
        ],
      };
    }

    const catTotals = cats.map((_c, idx) =>
      activeSeries.reduce((acc, s) => acc + (s.values[idx] ?? 0), 0),
    );
    const total = catTotals.reduce((a, b) => a + b, 0);
    const avg = total / cats.length;
    let topIdx = 0;
    for (let i = 1; i < catTotals.length; i += 1) {
      if (catTotals[i] > catTotals[topIdx]) topIdx = i;
    }
    const label =
      activeSeries.length === 1
        ? activeSeries[0].name === "Value"
          ? "Total"
          : `Total · ${activeSeries[0].name}`
        : `Total · ${activeSeries.length} series`;
    return {
      label,
      value: formatChartValue(total, payload.unit, payload.unit_position),
      deltaText: undefined,
      deltaTone: "flat" as const,
      stats: [
        { label: "Top", value: `${cats[topIdx]} (${formatChartValue(catTotals[topIdx], payload.unit, payload.unit_position)})` },
        { label: "Avg", value: formatChartValue(avg, payload.unit, payload.unit_position) },
      ],
    };
  }, [activeSeries, payload.categories, payload.chart_type, payload.unit, payload.unit_position]);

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

    if (payload.chart_type === "progress_ring") {
      const s = payload.series[0];
      const ringCats = cats.slice(0, 5);
      const rawVals = ringCats.map((_c, idx) => Math.max(0, s.values[idx] ?? 0));
      const maxVal = Math.max(0, ...rawVals);
      const isPctScale = payload.unit === "%" || (!payload.unit && maxVal <= 100);
      const scaleMax = isPctScale ? 100 : maxVal > 0 ? maxVal : 1;
      const ringCount = ringCats.length;
      const baseToneIdx = s.tone ? Math.max(0, CHART_TONE_ORDER.indexOf(s.tone)) : 0;
      const ringConfig =
        ringCount <= 1
          ? { outerR: 78, strokeW: 15, step: 20 }
          : ringCount === 2
            ? { outerR: 82, strokeW: 13, step: 17 }
            : ringCount === 3
              ? { outerR: 84, strokeW: 11, step: 14.5 }
              : ringCount === 4
                ? { outerR: 86, strokeW: 9, step: 12.5 }
                : { outerR: 88, strokeW: 7.5, step: 10.8 };

      const rings = ringCats.map((cat, idx) => {
        const val = rawVals[idx] ?? 0;
        const rawPct = scaleMax > 0 ? (val / scaleMax) * 100 : 0;
        const fillPct = Math.min(100, Math.max(0, rawPct));
        const r = ringConfig.outerR - idx * ringConfig.step;
        const circ = 2 * Math.PI * r;
        const dash = (fillPct / 100) * circ;
        return {
          idx,
          cat,
          val,
          rawPct,
          fillPct,
          r,
          circ,
          dash,
          color: toneColor(pointTones?.[idx], baseToneIdx + idx),
        };
      });

      const avg = rawVals.reduce((a, b) => a + b, 0) / Math.max(1, ringCount);
      const focused = safeActiveIdx !== null && safeActiveIdx < rings.length ? rings[safeActiveIdx] : null;
      const center = formatDonutCenter(focused ? focused.val : avg, payload.unit, payload.unit_position);
      const maxSubChars = ringCount >= 4 ? 8 : 10;
      const trimSub = (raw: string) =>
        raw.length > maxSubChars ? `${raw.slice(0, Math.max(1, maxSubChars - 1))}…` : raw;
      const idleSub =
        ringCount === 1
          ? trimSub(!isPctScale && payload.unit && payload.unit !== "%" ? payload.unit : ringCats[0])
          : !isPctScale && payload.unit && payload.unit !== "%"
            ? trimSub(`Avg ${payload.unit}`)
            : "Avg";
      const centerSub = focused ? trimSub(focused.cat) : idleSub;

      return (
        <div className={`${styles.donutWrap} ${board.ringWrap}`}>
          <svg
            className={`${styles.donutSvg} ${board.ringSvg}`}
            viewBox="0 0 200 200"
            role="group"
            aria-label={payload.title}
            onMouseLeave={() => setActiveIdx(null)}
          >
            {rings.map((ring) => (
              <circle
                key={`track-${ring.idx}`}
                cx="100"
                cy="100"
                r={ring.r}
                fill="none"
                stroke="var(--gc-border-soft)"
                strokeWidth={ringConfig.strokeW}
              />
            ))}
            <g transform="rotate(-90 100 100)">
              {rings.map((ring) => {
                const isActive = safeActiveIdx === ring.idx;
                const dimmed = safeActiveIdx !== null && !isActive;
                const hasArc = ring.fillPct > 0;
                const scaleHint =
                  !isPctScale && ringCount > 1
                    ? ` (${Math.round(ring.fillPct)}% of max ${formatChartValue(scaleMax, payload.unit, payload.unit_position)})`
                    : "";
                return (
                  <circle
                    key={`arc-${ring.idx}`}
                    cx="100"
                    cy="100"
                    r={ring.r}
                    fill="none"
                    stroke={ring.color}
                    strokeWidth={isActive ? ringConfig.strokeW + 1.5 : ringConfig.strokeW}
                    strokeLinecap="round"
                    strokeDasharray={
                      hasArc
                        ? `${ring.dash.toFixed(2)} ${Math.max(0, ring.circ - ring.dash).toFixed(2)}`
                        : `0.5 ${ring.circ.toFixed(2)}`
                    }
                    strokeOpacity={hasArc ? (dimmed ? 0.28 : 0.96) : dimmed ? 0.15 : 0.35}
                    className={`${board.chartInteractiveBoard} ${board.ringArc}`}
                    tabIndex={0}
                    aria-label={`${ring.cat}: ${formatChartValue(ring.val, payload.unit, payload.unit_position)}${scaleHint}`}
                    onPointerDown={handlePointerDownFocusGuard}
                    onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(ring.idx); }}
                    onClick={() => handleToggleClick(ring.idx)}
                    onFocus={() => handleKeyboardFocus(ring.idx)}
                    onBlur={() => setActiveIdx(null)}
                  />
                );
              })}
            </g>
            <text
              x="100"
              y={ringCount >= 4 ? "97" : "96"}
              textAnchor="middle"
              className={`${styles.donutCenterVal} ${center.small ? styles.donutCenterValSm : ""} ${ringCount >= 4 ? board.ringCenterValCompact : ""}`}
            >
              {center.main}
            </text>
            <text
              x="100"
              y={ringCount >= 4 ? "112" : "113"}
              textAnchor="middle"
              className={`${styles.donutCenterLbl} ${ringCount >= 4 ? board.ringCenterLblCompact : ""}`}
            >
              {centerSub}
            </text>
          </svg>
          <div className={styles.donutLegend}>
            {rings.map((ring) => (
              <button
                key={ring.idx}
                type="button"
                className={`${styles.donutLegendItem} ${board.ringLegendItem} ${safeActiveIdx === ring.idx ? styles.donutLegendActive : ""}`}
                onPointerDown={handlePointerDownFocusGuard}
                onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(ring.idx); }}
                onMouseLeave={() => setActiveIdx(null)}
                onClick={() => handleToggleClick(ring.idx)}
                onFocus={() => handleKeyboardFocus(ring.idx)}
                onBlur={() => setActiveIdx(null)}
              >
                <span className={styles.legendDot} style={{ background: ring.color }} aria-hidden="true" />
                <span className={styles.truncate}>{ring.cat}</span>
                <span className={board.ringLegendRight}>
                  <span className={board.ringLegendBar} aria-hidden="true">
                    <span
                      className={board.ringLegendFill}
                      style={{ width: `${ring.fillPct.toFixed(1)}%`, background: ring.color }}
                    />
                  </span>
                  <span className={styles.donutLegendVal}>
                    {formatChartValue(ring.val, payload.unit, payload.unit_position)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      );
    }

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
      const focused = safeActiveIdx !== null ? slices[safeActiveIdx] : null;
      const center = formatDonutCenter(focused ? focused.val : total, payload.unit, payload.unit_position);
      return (
        <div className={styles.donutWrap}>
          <svg
            className={styles.donutSvg}
            viewBox="0 0 160 160"
            role="group"
            aria-label={payload.title}
            onMouseLeave={() => setActiveIdx(null)}
          >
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
                    strokeWidth={safeActiveIdx === sl.idx ? 22 : 18}
                    strokeDasharray={`${sl.dash.toFixed(2)} ${Math.max(0, circ - sl.dash).toFixed(2)}`}
                    strokeDashoffset={(-sl.offset).toFixed(2)}
                    className={board.chartInteractiveBoard}
                    tabIndex={0}
                    aria-label={`${sl.cat}: ${formatChartValue(sl.val, payload.unit, payload.unit_position)} (${sl.pct.toFixed(1)}%)`}
                    onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(sl.idx); }}
                    onClick={() => setActiveIdx((cur) => (cur === sl.idx ? null : sl.idx))}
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
                className={`${styles.donutLegendItem} ${safeActiveIdx === sl.idx ? styles.donutLegendActive : ""}`}
                onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(sl.idx); }}
                onMouseLeave={() => setActiveIdx(null)}
                onClick={() => setActiveIdx((cur) => (cur === sl.idx ? null : sl.idx))}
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
      const singlePositiveTotal =
        activeSeries.length === 1 && !hasNegative && payload.unit !== "%"
          ? activeSeries[0].values.reduce((acc, v) => acc + Math.max(0, v), 0)
          : 0;
      return (
        <div className={styles.hbarList} role="list" aria-label={payload.title}>
          {cats.map((cat, cIdx) => {
            const rowAria = `${cat}: ${activeSeries
              .map((s) => `${s.name} ${formatChartValue(s.values[cIdx] ?? 0, payload.unit, payload.unit_position)}`)
              .join(", ")}`;
            return (
              <div
                key={`${cat}-${cIdx}`}
                role="listitem"
                className={`${styles.hbarRow} ${board.hbarRowBoard} ${safeActiveIdx === cIdx ? styles.hbarRowActive : ""}`}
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
                      const sharePct =
                        singlePositiveTotal > 0 ? Math.round((Math.max(0, val) / singlePositiveTotal) * 100) : null;
                      return (
                        <span
                          key={s.origIdx}
                          className={`${styles.hbarValItem} ${val < 0 ? styles.vizToneDanger : ""}`}
                        >
                          {activeSeries.length > 1 && (
                            <span className={styles.legendDot} style={{ background: s.color }} aria-hidden="true" />
                          )}
                          <span>{formatChartValue(val, payload.unit, payload.unit_position)}</span>
                          {sharePct !== null && <span className={board.hbarSharePct}>{sharePct}%</span>}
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

    // Vertical grouped bar, stacked bar, OR smooth cubic-Bezier gradient area line chart
    const W = 520;
    const H = 200;
    const isStacked = payload.chart_type === "stacked_bar";
    const stackedCatTotals = isStacked
      ? cats.map((_c, cIdx) => activeSeries.reduce((acc, s) => acc + Math.max(0, s.values[cIdx] ?? 0), 0))
      : [];
    const allVals = activeSeries.flatMap((s) => s.values);
    const minRaw = isStacked ? 0 : Math.min(0, ...allVals);
    const maxRaw = isStacked ? Math.max(0, ...stackedCatTotals) : Math.max(0, ...allVals);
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
    const showZeroBaseline = !isStacked && yMin < 0 && yMax > 0;
    const slotW = plotW / Math.max(1, cats.length);
    const maxLabelChars = Math.max(4, Math.min(10, Math.floor(slotW / 6.2)));
    const formatXLabel = (cat: string) =>
      cat.length > maxLabelChars ? `${cat.slice(0, Math.max(1, maxLabelChars - 1))}…` : cat;

    // Shared BoardUI Floating Smart Tooltip: flips at 50% and clamps within [2%, 50%] so values never clip
    const renderFloatingTooltip = (anchorX: number) => {
      if (safeActiveIdx === null) return null;
      const anchorPct = (anchorX / W) * 100;
      const placeLeft = anchorPct > 50;
      const posStyle = placeLeft
        ? { right: `${Math.min(50, Math.max(2, 100 - anchorPct + 2.5)).toFixed(1)}%` }
        : { left: `${Math.min(50, Math.max(2, anchorPct + 2.5)).toFixed(1)}%` };

      const stackTotal = isStacked ? stackedCatTotals[safeActiveIdx] ?? 0 : 0;
      let subText = "";
      let subToneCls = "";
      if (payload.chart_type === "line" && activeSeries.length === 1 && safeActiveIdx > 0) {
        const cur = activeSeries[0].values[safeActiveIdx] ?? 0;
        const prev = activeSeries[0].values[safeActiveIdx - 1] ?? 0;
        const delta = formatSeriesDelta(prev, cur, payload.unit, payload.unit_position);
        subText = delta.text;
        subToneCls =
          delta.tone === "up"
            ? board.tooltipSubUp
            : delta.tone === "down"
              ? board.tooltipSubDown
              : "";
      } else if (
        payload.chart_type === "bar" &&
        activeSeries.length === 1 &&
        payload.unit !== "%" &&
        !allVals.some((v) => v < 0)
      ) {
        const sum = activeSeries[0].values.reduce((a, b) => a + Math.max(0, b), 0);
        if (sum > 0) {
          const pct = ((activeSeries[0].values[safeActiveIdx] ?? 0) / sum) * 100;
          subText = `${pct.toFixed(0)}%`;
        }
      }

      return (
        <div className={board.floatingTooltip} style={posStyle} aria-hidden="true" data-testid="viz-floating-tooltip">
          <div className={board.tooltipHead}>
            <span className={board.tooltipTitle}>{cats[safeActiveIdx]}</span>
            {subText && <span className={`${board.tooltipSub} ${subToneCls}`}>{subText}</span>}
          </div>
          <div className={board.tooltipRows}>
            {activeSeries.map((s) => {
              const rawVal = s.values[safeActiveIdx] ?? 0;
              const val = isStacked ? Math.max(0, rawVal) : rawVal;
              const rawSharePct =
                isStacked && stackTotal > 0 && activeSeries.length > 1 && payload.unit !== "%"
                  ? (val / stackTotal) * 100
                  : null;
              const shareText =
                rawSharePct !== null
                  ? val > 0 && rawSharePct < 0.5
                    ? " (<1%)"
                    : ` (${Math.round(rawSharePct)}%)`
                  : "";
              const dotColor =
                activeSeries.length === 1 && pointTones?.[safeActiveIdx]
                  ? toneColor(pointTones[safeActiveIdx], safeActiveIdx)
                  : s.color;
              return (
                <div key={s.origIdx} className={board.tooltipRow}>
                  <span className={board.tooltipSeries}>
                    <span className={styles.legendDot} style={{ background: dotColor }} />
                    <span>{s.name}</span>
                  </span>
                  <span className={board.tooltipVal}>
                    {formatChartValue(val, payload.unit, payload.unit_position)}
                    {shareText && <span className={board.tooltipShare}>{shareText}</span>}
                  </span>
                </div>
              );
            })}
            {isStacked && activeSeries.length > 1 && (
              <div className={`${board.tooltipRow} ${board.tooltipTotalRow}`}>
                <span className={board.tooltipSeries}>Total</span>
                <span className={board.tooltipVal}>
                  {formatChartValue(stackTotal, payload.unit, payload.unit_position)}
                </span>
              </div>
            )}
          </div>
        </div>
      );
    };

    if (payload.chart_type === "line") {
      const lineInset = Math.min(20, plotW * 0.08);
      const lineSpanW = Math.max(1, plotW - lineInset * 2);
      const xOf = (idx: number) =>
        cats.length <= 1 ? padL + plotW / 2 : padL + lineInset + (idx / (cats.length - 1)) * lineSpanW;
      const hitHalf = cats.length <= 1 ? plotW / 2 : lineSpanW / (cats.length - 1) / 2;
      const zeroOffsetPct = Math.min(100, Math.max(0, ((zeroY - padT) / Math.max(1, plotH)) * 100));
      const peakOpacity = activeSeries.length === 1 ? "0.28" : "0.14";
      return (
        <div className={board.chartStage}>
          <svg
            className={styles.chartSvg}
            viewBox={`0 0 ${W} ${H}`}
            role="group"
            aria-label={payload.title}
            onMouseLeave={() => setActiveIdx(null)}
          >
            <defs>
              {activeSeries.map((s) => (
                <linearGradient
                  key={s.origIdx}
                  id={`${svgId}-lg-${s.origIdx}`}
                  gradientUnits="userSpaceOnUse"
                  x1="0"
                  y1={padT}
                  x2="0"
                  y2={padT + plotH}
                >
                  {yMax <= 0 ? (
                    <>
                      <stop offset="0%" style={{ stopColor: s.color }} stopOpacity="0.01" />
                      <stop offset="100%" style={{ stopColor: s.color }} stopOpacity={peakOpacity} />
                    </>
                  ) : showZeroBaseline ? (
                    <>
                      <stop offset="0%" style={{ stopColor: s.color }} stopOpacity={peakOpacity} />
                      <stop offset={`${zeroOffsetPct.toFixed(1)}%`} style={{ stopColor: s.color }} stopOpacity="0.01" />
                      <stop offset="100%" style={{ stopColor: s.color }} stopOpacity={peakOpacity} />
                    </>
                  ) : (
                    <>
                      <stop offset="0%" style={{ stopColor: s.color }} stopOpacity={peakOpacity} />
                      <stop offset="100%" style={{ stopColor: s.color }} stopOpacity="0.01" />
                    </>
                  )}
                </linearGradient>
              ))}
            </defs>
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
            {safeActiveIdx !== null && (
              <line
                x1={xOf(safeActiveIdx)}
                x2={xOf(safeActiveIdx)}
                y1={padT}
                y2={padT + plotH}
                className={styles.chartCrosshair}
              />
            )}
            {/* Full-column hover/tap hit zones painted BEFORE points so <circle> stays interactive on top */}
            {cats.map((_cat, i) => {
              const cx = xOf(i);
              const hx = Math.max(padL, cx - hitHalf);
              const hw = Math.min(W - padR, cx + hitHalf) - hx;
              return (
                <rect
                  key={`hit-${i}`}
                  x={hx}
                  y={padT}
                  width={Math.max(4, hw)}
                  height={plotH}
                  className={board.chartHitColumn}
                  onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(i); }}
                  onClick={() => setActiveIdx((cur) => (cur === i ? null : i))}
                />
              );
            })}
            {activeSeries.map((s) => {
              const coords = s.values.map((v, i) => ({ x: xOf(i), y: yOf(v) }));
              const lineD = buildMonotoneCubicPath(coords);
              const areaD =
                coords.length >= 2
                  ? `${lineD} L ${coords[coords.length - 1].x.toFixed(1)},${zeroY.toFixed(1)} L ${coords[0].x.toFixed(1)},${zeroY.toFixed(1)} Z`
                  : "";
              return (
                <g key={s.origIdx} className={board.lineAnimated}>
                  {areaD && <path d={areaD} fill={`url(#${svgId}-lg-${s.origIdx})`} className={board.linePathNoPointer} />}
                  <path
                    fill="none"
                    stroke={s.color}
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d={lineD}
                    className={board.linePathNoPointer}
                  />
                  {s.values.map((v, i) => (
                    <g key={i}>
                      {safeActiveIdx === i && (
                        <circle
                          cx={xOf(i)}
                          cy={yOf(v)}
                          r={8.5}
                          fill={s.color}
                          fillOpacity="0.18"
                          className={board.lineDotHalo}
                        />
                      )}
                      <circle
                        cx={xOf(i)}
                        cy={yOf(v)}
                        r={safeActiveIdx === i ? 4.8 : 3.2}
                        fill={s.color}
                        stroke="var(--gc-bg)"
                        strokeWidth="1.6"
                        className={board.chartInteractiveBoard}
                        tabIndex={0}
                        aria-label={`${s.name} · ${cats[i]}: ${formatChartValue(v, payload.unit, payload.unit_position)}`}
                        onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(i); }}
                        onClick={() => setActiveIdx((cur) => (cur === i ? null : i))}
                        onFocus={() => setActiveIdx(i)}
                        onBlur={() => setActiveIdx(null)}
                      />
                    </g>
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
          {safeActiveIdx !== null && renderFloatingTooltip(xOf(safeActiveIdx))}
        </div>
      );
    }

    if (isStacked) {
      const groupW = plotW / Math.max(1, cats.length);
      const barW = Math.max(12, Math.min(44, groupW * 0.54));

      return (
        <div className={board.chartStage}>
          <svg
            className={styles.chartSvg}
            viewBox={`0 0 ${W} ${H}`}
            role="group"
            aria-label={payload.title}
            onMouseLeave={() => setActiveIdx(null)}
          >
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
            {cats.map((cat, cIdx) => {
              const colLeft = padL + cIdx * groupW;
              const barX = colLeft + (groupW - barW) / 2;
              const isHovered = safeActiveIdx === cIdx;
              const catTotal = stackedCatTotals[cIdx] ?? 0;

              const nonZeroSeries = activeSeries
                .map((s) => ({ s, val: Math.max(0, s.values[cIdx] ?? 0) }))
                .filter((entry) => entry.val > 0);
              const minSegH = nonZeroSeries.length > 0 ? Math.min(2, plotH / nonZeroSeries.length) : 2;
              let cum = 0;
              let cursorY = zeroY;
              const segments: Array<{
                origIdx: number;
                name: string;
                val: number;
                color: string;
                yTop: number;
                yBottom: number;
                h: number;
              }> = [];
              nonZeroSeries.forEach(({ s, val }, idx) => {
                cum += val;
                const remainingUpper = nonZeroSeries.length - 1 - idx;
                const reservedTop = padT + remainingUpper * minSegH;
                const idealTop = yOf(cum);
                const maxTop = Math.max(reservedTop, cursorY - minSegH);
                const yTop = Math.max(reservedTop, Math.min(idealTop, maxTop));
                const h = Math.max(0.5, cursorY - yTop);
                segments.push({
                  origIdx: s.origIdx,
                  name: s.name,
                  val,
                  color: s.color,
                  yTop,
                  yBottom: cursorY,
                  h,
                });
                cursorY = yTop;
              });

              return (
                <g key={cIdx}>
                  {isHovered && (
                    <rect
                      x={colLeft + 2}
                      y={padT}
                      width={Math.max(4, groupW - 4)}
                      height={plotH}
                      rx={6}
                      className={board.chartHoverBand}
                    />
                  )}
                  <rect
                    x={colLeft}
                    y={padT}
                    width={groupW}
                    height={plotH}
                    className={board.chartHitColumn}
                    onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(cIdx); }}
                    onClick={() => handleToggleClick(cIdx)}
                  />
                  {segments.length === 0 ? (
                    <rect
                      x={barX}
                      y={zeroY - 1.5}
                      width={barW}
                      height={1.5}
                      rx={0.75}
                      fill="var(--gc-border)"
                      className={board.chartInteractiveBoard}
                      tabIndex={0}
                      aria-label={`${cat}: ${formatChartValue(0, payload.unit, payload.unit_position)}`}
                      onPointerDown={handlePointerDownFocusGuard}
                      onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(cIdx); }}
                      onClick={() => handleToggleClick(cIdx)}
                      onFocus={() => handleKeyboardFocus(cIdx)}
                      onBlur={() => setActiveIdx(null)}
                    />
                  ) : (
                    <g className={board.barAnimated}>
                      {segments.map((seg, segIdx) => {
                        const isTop = segIdx === segments.length - 1;
                        const prevSeg = segIdx > 0 ? segments[segIdx - 1] : null;
                        const rawShare = catTotal > 0 ? (seg.val / catTotal) * 100 : 0;
                        const shareLabel = seg.val > 0 && rawShare < 0.5 ? "<1%" : `${Math.round(rawShare)}%`;
                        return (
                          <g key={seg.origIdx}>
                            <path
                              d={roundedTopRectPath(barX, seg.yTop, barW, seg.h, isTop ? 3.5 : 0)}
                              fill={seg.color}
                              fillOpacity={safeActiveIdx === null || isHovered ? 0.94 : 0.42}
                              className={board.chartInteractiveBoard}
                              tabIndex={0}
                              aria-label={`${seg.name} · ${cat}: ${formatChartValue(seg.val, payload.unit, payload.unit_position)} (${shareLabel} of ${formatChartValue(catTotal, payload.unit, payload.unit_position)})`}
                              onPointerDown={handlePointerDownFocusGuard}
                              onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(cIdx); }}
                              onClick={() => handleToggleClick(cIdx)}
                              onFocus={() => handleKeyboardFocus(cIdx)}
                              onBlur={() => setActiveIdx(null)}
                            />
                            {prevSeg && seg.h >= 3 && prevSeg.h >= 3 && (
                              <line
                                x1={barX}
                                x2={barX + barW}
                                y1={seg.yBottom}
                                y2={seg.yBottom}
                                stroke="var(--gc-bg)"
                                strokeWidth="1"
                                className={board.linePathNoPointer}
                              />
                            )}
                          </g>
                        );
                      })}
                    </g>
                  )}
                  <text
                    x={colLeft + groupW / 2}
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
          {safeActiveIdx !== null && renderFloatingTooltip(padL + safeActiveIdx * groupW + groupW / 2)}
        </div>
      );
    }

    // Grouped vertical bar chart with BoardUI column hover band + directional rise + floating tooltip
    const groupW = plotW / Math.max(1, cats.length);
    const innerPad = Math.min(14, groupW * 0.18);
    const availW = Math.max(8, groupW - innerPad * 2);
    const barGap = activeSeries.length > 1 ? 3 : 0;
    const barW = Math.max(4, Math.min(34, (availW - barGap * (activeSeries.length - 1)) / activeSeries.length));
    const totalGroupBarsW = barW * activeSeries.length + barGap * (activeSeries.length - 1);

    return (
      <div className={board.chartStage}>
        <svg
          className={styles.chartSvg}
          viewBox={`0 0 ${W} ${H}`}
          role="group"
          aria-label={payload.title}
          onMouseLeave={() => setActiveIdx(null)}
        >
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
            const colLeft = padL + cIdx * groupW;
            const groupStart = colLeft + (groupW - totalGroupBarsW) / 2;
            const isHovered = safeActiveIdx === cIdx;
            return (
              <g key={cIdx}>
                {isHovered && (
                  <rect
                    x={colLeft + 2}
                    y={padT}
                    width={Math.max(4, groupW - 4)}
                    height={plotH}
                    rx={6}
                    className={board.chartHoverBand}
                  />
                )}
                <rect
                  x={colLeft}
                  y={padT}
                  width={groupW}
                  height={plotH}
                  className={board.chartHitColumn}
                  onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(cIdx); }}
                  onClick={() => setActiveIdx((cur) => (cur === cIdx ? null : cIdx))}
                />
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
                      rx={3.5}
                      fill={barFill}
                      fillOpacity={safeActiveIdx === null || isHovered ? 0.94 : 0.42}
                      className={`${board.chartInteractiveBoard} ${board.barAnimated} ${v < 0 ? board.barAnimatedNeg : ""}`}
                      tabIndex={0}
                      aria-label={`${s.name} · ${cat}: ${formatChartValue(v, payload.unit, payload.unit_position)}`}
                      onMouseEnter={() => { if (canHoverPointer()) setActiveIdx(cIdx); }}
                      onClick={() => setActiveIdx((cur) => (cur === cIdx ? null : cIdx))}
                      onFocus={() => setActiveIdx(cIdx)}
                      onBlur={() => setActiveIdx(null)}
                    />
                  );
                })}
                <text
                  x={colLeft + groupW / 2}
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
        {safeActiveIdx !== null && renderFloatingTooltip(padL + safeActiveIdx * groupW + groupW / 2)}
      </div>
    );
  };

  return (
    <section
      className={`${styles.card} ${ui.card} ${board.card} ${isCollapsed ? ui.cardCollapsed : ""}`}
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
                className={`${styles.vizModeBtn} ${board.vizModeBtnBoard} ${viewMode === "chart" ? styles.vizModeBtnActive : ""}`}
                aria-pressed={viewMode === "chart"}
                onClick={() => setViewMode("chart")}
              >
                Chart
              </button>
              <button
                type="button"
                className={`${styles.vizModeBtn} ${board.vizModeBtnBoard} ${viewMode === "data" ? styles.vizModeBtnActive : ""}`}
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
        <>
          {heroSummary && (
            <div className={board.metricHero} data-testid="viz-chart-hero">
              <div className={board.metricHeroPrimary}>
                <span className={board.metricHeroLabel}>{heroSummary.label}</span>
                <span className={board.metricHeroValueRow}>
                  <span className={board.metricHeroValue}>{heroSummary.value}</span>
                  {heroSummary.deltaText && (
                    <span
                      className={`${styles.badge} ${
                        heroSummary.deltaTone === "down"
                          ? styles.badgeDanger
                          : heroSummary.deltaTone === "flat"
                            ? styles.badgeMuted
                            : ""
                      }`}
                    >
                      {heroSummary.deltaText}
                    </span>
                  )}
                </span>
              </div>
              <div className={board.metricHeroStats}>
                {heroSummary.stats.map((st) => (
                  <span key={st.label} className={board.metricHeroStatItem}>
                    <span>{st.label}</span>
                    <strong>{st.value}</strong>
                  </span>
                ))}
              </div>
            </div>
          )}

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

            {payload.chart_type !== "donut" &&
              payload.chart_type !== "horizontal_bar" &&
              payload.chart_type !== "progress_ring" && (
              <div className={styles.chartReadout} role="status">
                {safeActiveIdx !== null ? (
                  <>
                    <span className={styles.chartReadoutCat}>{payload.categories[safeActiveIdx]}</span>
                    {activeSeries.map((s) => {
                      const dotColor =
                        activeSeries.length === 1 && pointTones?.[safeActiveIdx]
                          ? toneColor(pointTones[safeActiveIdx], safeActiveIdx)
                          : s.color;
                      return (
                        <span key={s.origIdx} className={styles.chartReadoutItem}>
                          <span className={styles.legendDot} style={{ background: dotColor }} aria-hidden="true" />
                          <span>{s.name}:</span>
                          <strong>{formatChartValue(s.values[safeActiveIdx] ?? 0, payload.unit, payload.unit_position)}</strong>
                        </span>
                      );
                    })}
                    {payload.chart_type === "stacked_bar" && activeSeries.length > 1 && (
                      <span className={styles.chartReadoutItem}>
                        <span>Total:</span>
                        <strong>
                          {formatChartValue(
                            activeSeries.reduce((acc, s) => acc + Math.max(0, s.values[safeActiveIdx] ?? 0), 0),
                            payload.unit,
                            payload.unit_position,
                          )}
                        </strong>
                      </span>
                    )}
                  </>
                ) : (
                  <span className={styles.chartReadoutHint}>Hover or focus a point to inspect values</span>
                )}
              </div>
            )}
          </div>
        </>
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
                {payload.chart_type === "stacked_bar" && payload.series.length > 1 && (
                  <th scope="col" className={styles.vizAlignRight}>Total</th>
                )}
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
                  {payload.chart_type === "stacked_bar" && payload.series.length > 1 && (
                    <td className={`${styles.vizAlignRight} ${ui.tableCellCompact} ${styles.vizNumCell}`}>
                      <strong>
                        {formatChartValue(
                          payload.series.reduce((acc, s) => acc + Math.max(0, s.values[cIdx] ?? 0), 0),
                          payload.unit,
                          payload.unit_position,
                        )}
                      </strong>
                    </td>
                  )}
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
  chart_type: z.enum(["bar", "horizontal_bar", "stacked_bar", "line", "donut", "progress_ring"]),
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
      description: "Display a responsive pure-SVG chart (bar, horizontal_bar, stacked_bar, line, donut, or progress_ring).",
      parameters: VIZ_CHART_SCHEMA,
      render: SafeChartComponent,
      agentId: "tina",
      followUp: false,
    },
    [],
  );
  return null;
}
