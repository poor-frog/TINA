"use client";
/** TINA Hybrid Intelligent UI component catalog (`@openuidev/react-lang` + Zod 4).
 *  Component names, positional prop order, and allowlisted actions mirror
 *  `core/agent/llm/openui_prompt.py` 1:1. Zero raw HTML, zero `@OpenUrl`, single-step actions only. */
import "./disableDevtools";
import { createContext, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  createLibrary,
  defineAction,
  defineComponent,
  useIsStreaming,
  useTriggerAction,
  type ActionPlan,
} from "@openuidev/react-lang";
import { z } from "zod/v4";
import type { UiVizChartPayload, UiVizChartTone, UiVizKpiPayload } from "../../surfaces/chatMeta";
import { WebIcon } from "../Icons";
import { ChartCard, KpiGridCard } from "../VizCards";
import {
  isDestructiveFollowUpPrompt,
  safeText,
  validateOpenUiEntityTarget,
  validateOpenUiMeetingTarget,
  validateOpenUiViewTarget,
} from "./openuiGuard";
import styles from "./openui.module.css";

export interface TinaOpenUiRuntimeContextValue {
  interactive: boolean;
  allowFollowUp: boolean;
  onEntityClick?: (path: string, slug?: string) => void;
  onMeetingClick?: (meetingId: number, seekMs?: number) => void;
}

export const TinaOpenUiRuntimeContext = createContext<TinaOpenUiRuntimeContextValue>({
  interactive: true,
  allowFollowUp: true,
});

/* ── Allowlisted Actions (explicitly excludes arbitrary external @OpenUrl / @ToAssistant) ─── */
const OpenEntityAction = defineAction({
  name: "OpenEntity",
  description: "Open a workspace Markdown page by relative path and optional workspace slug.",
  params: z.object({
    path: z.string(),
    slug: z.string().nullable().optional(),
  }),
});

const OpenMeetingAction = defineAction({
  name: "OpenMeeting",
  description: "Open a TINA meeting workspace by integer meetingId and optional seekMs.",
  params: z.object({
    meetingId: z.number(),
    seekMs: z.number().nullable().optional(),
  }),
});

const OpenViewAction = defineAction({
  name: "OpenView",
  description: "Navigate to a core TINA view.",
  params: z.object({
    view: z.enum(["home", "tasks", "knowledge", "ask", "meetings", "routines"]),
  }),
});

const CopyTextAction = defineAction({
  name: "CopyText",
  description: "Copy plain text to the user's clipboard.",
  params: z.object({
    text: z.string(),
  }),
});

const AskFollowUpAction = defineAction({
  name: "AskFollowUp",
  description: "Send a literal read-only follow-up prompt into the active chat conversation.",
  params: z.object({
    prompt: z.string(),
  }),
});

const ALLOWED_ACTION_NAME_SET = new Set([
  "OpenEntity",
  "OpenMeeting",
  "OpenView",
  "CopyText",
  "AskFollowUp",
]);

const FORBIDDEN_COL_KEYS = new Set(["__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty"]);

type KpiInputTone = "default" | "accent" | "info" | "warn" | "danger" | "positive" | "negative" | "neutral";

function mapKpiTone(raw: unknown): UiVizKpiPayload["items"][number]["tone"] | undefined {
  switch (raw) {
    case "accent":
    case "positive":
      return "positive";
    case "danger":
    case "negative":
      return "negative";
    case "warn":
      return "warn";
    case "default":
    case "info":
    case "neutral":
      return "neutral";
    default:
      return undefined;
  }
}

const AllowedActionSchema = z.union([
  OpenEntityAction.ref,
  OpenMeetingAction.ref,
  OpenViewAction.ref,
  CopyTextAction.ref,
  AskFollowUpAction.ref,
]);

/* ── Leaf & Data Components ───────────────────────────────────────────────── */
const TextBlock = defineComponent({
  name: "TextBlock",
  description: "Compact paragraph or summary highlight inside a layout container.",
  props: z.object({
    text: z.string(),
    tone: z.enum(["default", "muted", "accent"]).nullable().optional(),
  }),
  component: ({ props }) => {
    const text = safeText(props.text, 4_000);
    if (!text) return null;
    const toneCls =
      props.tone === "muted"
        ? styles.textMuted
        : props.tone === "accent"
          ? styles.textAccent
          : "";
    return <p className={`${styles.textBlock} ${toneCls}`}>{text}</p>;
  },
});

const Callout = defineComponent({
  name: "Callout",
  description: "Highlighted notice or takeaway banner with semantic tone.",
  props: z.object({
    title: z.string(),
    body: z.string(),
    tone: z.enum(["info", "success", "warning", "danger"]).nullable().optional(),
  }),
  component: ({ props }) => {
    const title = safeText(props.title, 200);
    const body = safeText(props.body, 2_000);
    if (!title && !body) return null;
    const toneCls =
      props.tone === "success"
        ? styles.calloutSuccess
        : props.tone === "warning"
          ? styles.calloutWarning
          : props.tone === "danger"
            ? styles.calloutDanger
            : "";
    return (
      <div className={`${styles.callout} ${toneCls}`} role="note">
        {title && <span className={styles.calloutTitle}>{title}</span>}
        {body && <span className={styles.calloutBody}>{body}</span>}
      </div>
    );
  },
});

const TimelineItem = defineComponent({
  name: "TimelineItem",
  description: "Single milestone entry in a Timeline.",
  props: z.object({
    label: z.string(),
    title: z.string(),
    detail: z.string().nullable().optional(),
    status: z.enum(["done", "active", "upcoming", "blocked"]).nullable().optional(),
  }),
  component: () => null,
});

const Timeline = defineComponent({
  name: "Timeline",
  description: "Vertical milestone or schedule timeline.",
  props: z.object({
    items: z.array(TimelineItem.ref),
    title: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 20) : [];
    const items = rawItems
      .map((node) => {
        const p = (node?.props ?? {}) as Record<string, unknown>;
        const label = safeText(p.label, 60).trim();
        const title = safeText(p.title, 160).trim();
        const detail = safeText(p.detail, 600).trim();
        const status =
          p.status === "done" || p.status === "active" || p.status === "upcoming" || p.status === "blocked"
            ? p.status
            : undefined;
        if (!label && !title) return null;
        return { label, title, detail, status };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (items.length === 0) return null;
    const sectionTitle = safeText(props.title, 120).trim();
    return (
      <div className={styles.sectionWrap}>
        {sectionTitle && <span className={styles.sectionLabel}>{sectionTitle}</span>}
        <ol className={styles.timeline}>
          {items.map((p, idx) => {
            const dotCls =
              p.status === "done"
                ? styles.tlDotDone
                : p.status === "active"
                  ? styles.tlDotActive
                  : p.status === "blocked"
                    ? styles.tlDotBlocked
                    : "";
            return (
              <li key={`${p.label}-${p.title}-${idx}`} className={styles.tlItem}>
                <span className={styles.tlRail} aria-hidden="true">
                  <span className={`${styles.tlDot} ${dotCls}`} />
                  {idx < items.length - 1 && <span className={styles.tlLine} />}
                </span>
                <div className={styles.tlContent}>
                  <div className={styles.tlTop}>
                    {p.label && <span className={styles.tlTag}>{p.label}</span>}
                    {p.title && <span className={styles.tlTitle}>{p.title}</span>}
                  </div>
                  {p.detail && <span className={styles.tlDetail}>{p.detail}</span>}
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    );
  },
});

const KpiItem = defineComponent({
  name: "KpiItem",
  description: "Single KPI metric inside a KpiRow.",
  props: z.object({
    label: z.string(),
    value: z.union([z.string(), z.number()]),
    delta: z.string().nullable().optional(),
    tone: z.enum(["default", "accent", "info", "warn", "danger", "positive", "negative", "neutral"]).nullable().optional(),
  }),
  component: () => null,
});

const KpiRow = defineComponent({
  name: "KpiRow",
  description: "Grid of 1 to 6 KPI metric tiles reusing TINA's KPI presentation.",
  props: z.object({
    items: z.array(KpiItem.ref),
    title: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 6) : [];
    const items: UiVizKpiPayload["items"] = [];
    const itemTones: Array<KpiInputTone | undefined> = [];
    for (const node of rawItems) {
      const p = (node?.props ?? {}) as Record<string, unknown>;
      const label = safeText(p.label, 60).trim();
      const value = safeText(p.value, 40).trim();
      if (!label || !value) continue;
      const delta = safeText(p.delta, 40).trim() || undefined;
      const rawTone = typeof p.tone === "string" ? (p.tone as KpiInputTone) : undefined;
      const mappedTone = mapKpiTone(rawTone);
      items.push({
        label,
        value,
        ...(delta ? { delta } : {}),
        ...(mappedTone ? { tone: mappedTone } : {}),
      });
      itemTones.push(rawTone);
    }
    if (items.length === 0) return null;
    const explicitTitle = safeText(props.title, 120).trim();
    const payload: UiVizKpiPayload = {
      kind: "viz_kpi",
      version: 1,
      title: explicitTitle || "Key Metrics",
      items,
    };
    return (
      <KpiGridCard
        payload={payload}
        embedded
        hideHeader={!explicitTitle}
        itemTones={itemTones}
      />
    );
  },
});

const TableColumn = defineComponent({
  name: "TableColumn",
  description: "Column specification for DataTable.",
  props: z.object({
    key: z.string(),
    label: z.string(),
    align: z.enum(["left", "right", "center"]).nullable().optional(),
  }),
  component: () => null,
});

function parseSortableNum(raw: string): number | null {
  const cleaned = raw.replace(/[,\s$€£¥₫%]/g, "").trim();
  if (!cleaned || !/^[+-]?\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function DataTableView({
  title,
  columns,
  rows,
  searchable,
  truncatedNote,
}: {
  title?: string;
  columns: Array<{ key: string; label: string; align?: "left" | "right" | "center" }>;
  rows: Array<Record<string, string>>;
  searchable: boolean;
  truncatedNote?: string;
}) {
  const [query, setQuery] = useState("");
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  // Reset sort/filter state cleanly when columns change (e.g. branch switch or regenerated table)
  const colSig = useMemo(() => columns.map((c) => c.key).join("\x00"), [columns]);
  const prevColSigRef = useRef(colSig);
  useEffect(() => {
    if (prevColSigRef.current === colSig) return;
    prevColSigRef.current = colSig;
    setQuery("");
    setSortCol(null);
    setSortDir("asc");
  }, [colSig]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base = q
      ? rows.filter((row) =>
          columns.some((c) => {
            const cell = Object.hasOwn(row, c.key) ? row[c.key] : "";
            return cell.toLowerCase().includes(q);
          }),
        )
      : rows;
    if (!sortCol) return base;
    const colKey = sortCol;
    const dir = sortDir === "asc" ? 1 : -1;
    // Pair-by-pair strict weak ordering: numeric cells compare numerically (even if some cells say "N/A"),
    // non-numeric/empty cells order consistently after numbers.
    return [...base].sort((a, b) => {
      const va = (Object.hasOwn(a, colKey) ? a[colKey] : "").trim();
      const vb = (Object.hasOwn(b, colKey) ? b[colKey] : "").trim();
      if (!va && !vb) return 0;
      if (!va) return 1;
      if (!vb) return -1;
      const na = parseSortableNum(va);
      const nb = parseSortableNum(vb);
      if (na !== null && nb !== null) return (na - nb) * dir;
      if (na !== null) return -1;
      if (nb !== null) return 1;
      return va.localeCompare(vb, undefined, { numeric: true, sensitivity: "base" }) * dir;
    });
  }, [columns, query, rows, sortCol, sortDir]);

  const toggleSort = (key: string) => {
    if (sortCol !== key) {
      setSortCol(key);
      setSortDir("asc");
    } else if (sortDir === "asc") {
      setSortDir("desc");
    } else {
      setSortCol(null);
      setSortDir("asc");
    }
  };

  const emptyMessage = query.trim() ? "No matching rows." : "No rows.";

  return (
    <div className={styles.tableBox} data-testid="openui-data-table">
      {(title || searchable) && (
        <div className={styles.tableBar}>
          <span className={styles.tableTitle}>{title || "Table"}</span>
          {searchable && (
            <label className={styles.tableSearch}>
              <WebIcon name="search" size={12} />
              <input
                type="search"
                className={styles.tableSearchInput}
                value={query}
                placeholder="Filter rows…"
                aria-label={`Filter ${title || "table"}`}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
          )}
        </div>
      )}
      <div className={styles.tableScroll}>
        <table className={styles.table}>
          <thead>
            <tr>
              {columns.map((col) => {
                const isSorted = sortCol === col.key;
                const ariaSort = isSorted ? (sortDir === "asc" ? "ascending" : "descending") : "none";
                return (
                  <th
                    key={col.key}
                    scope="col"
                    aria-sort={ariaSort}
                    style={{ textAlign: col.align ?? "left" }}
                  >
                    <button
                      type="button"
                      className={styles.tableSortBtn}
                      onClick={() => toggleSort(col.key)}
                    >
                      <span>{col.label}</span>
                      {isSorted ? (
                        <WebIcon name={sortDir === "asc" ? "chevronUp" : "chevronDown"} size={11} />
                      ) : (
                        <span className={styles.sortGlyph} aria-hidden="true">↕</span>
                      )}
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={columns.length} className={styles.tableEmpty}>
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              filtered.map((row, rIdx) => (
                <tr key={rIdx}>
                  {columns.map((col) => (
                    <td key={col.key} style={{ textAlign: col.align ?? "left" }}>
                      {Object.hasOwn(row, col.key) ? row[col.key] : ""}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
      {truncatedNote && <div className={styles.tableFoot}>{truncatedNote}</div>}
    </div>
  );
}

const MAX_TABLE_COLS = 8;
const MAX_TABLE_ROWS = 50;

const DataTable = defineComponent({
  name: "DataTable",
  description: "Client-side searchable and sortable structured comparison table.",
  props: z.object({
    columns: z.array(TableColumn.ref),
    rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()]))),
    title: z.string().nullable().optional(),
    searchable: z.boolean().nullable().optional(),
  }),
  component: ({ props }) => {
    const allCols = Array.isArray(props.columns) ? props.columns : [];
    const colsTruncated = allCols.length > MAX_TABLE_COLS;
    const rawCols = allCols.slice(0, MAX_TABLE_COLS);
    const columns: Array<{ key: string; label: string; align?: "left" | "right" | "center" }> = [];
    const seen = new Set<string>();
    for (let i = 0; i < rawCols.length; i += 1) {
      const p = (rawCols[i]?.props ?? {}) as Record<string, unknown>;
      const rawKey = safeText(p.key, 32).trim();
      if (!rawKey || FORBIDDEN_COL_KEYS.has(rawKey)) continue;
      if (seen.has(rawKey)) continue;
      seen.add(rawKey);
      const label = safeText(p.label, 48).trim() || rawKey;
      const align =
        p.align === "left" || p.align === "right" || p.align === "center" ? p.align : undefined;
      columns.push({ key: rawKey, label, align });
    }
    if (columns.length === 0) return null;

    const allRows = Array.isArray(props.rows) ? props.rows : [];
    const rowsTruncated = allRows.length > MAX_TABLE_ROWS;
    const rawRows = allRows.slice(0, MAX_TABLE_ROWS);
    const rows = rawRows
      .filter((r) => Boolean(r) && typeof r === "object" && !Array.isArray(r))
      .map((r) => {
        const out = Object.create(null) as Record<string, string>;
        for (const col of columns) {
          const val = Object.hasOwn(r, col.key) ? r[col.key] : undefined;
          out[col.key] = safeText(val, 240);
        }
        return out;
      });

    const notes: string[] = [];
    if (rowsTruncated) notes.push(`Showing first ${MAX_TABLE_ROWS} of ${allRows.length} rows`);
    if (colsTruncated) notes.push(`first ${MAX_TABLE_COLS} of ${allCols.length} columns`);
    const truncatedNote = notes.length > 0 ? `${notes.join(" · ")}.` : undefined;

    return (
      <DataTableView
        title={safeText(props.title, 120).trim() || undefined}
        columns={columns}
        rows={rows}
        searchable={Boolean(props.searchable)}
        truncatedNote={truncatedNote}
      />
    );
  },
});

const ChartPoint = defineComponent({
  name: "ChartPoint",
  description: "Single numeric point in a ChartBlock series.",
  props: z.object({
    label: z.string(),
    value: z.union([z.number(), z.string()]),
    tone: z.enum(["mint", "sky", "indigo", "amber", "rose", "violet"]).nullable().optional(),
  }),
  component: () => null,
});

const VALID_CHART_TONES = new Set<UiVizChartTone>(["mint", "sky", "indigo", "amber", "rose", "violet"]);

const ChartBlock = defineComponent({
  name: "ChartBlock",
  description: "Bar, horizontal bar, line, or donut chart reusing TINA's SVG ChartCard.",
  props: z.object({
    kind: z.enum(["bar", "horizontal_bar", "line", "donut"]),
    series: z.array(ChartPoint.ref),
    title: z.string().nullable().optional(),
    unit: z.string().nullable().optional(),
    unitPosition: z.enum(["prefix", "suffix"]).nullable().optional(),
  }),
  component: ({ props }) => {
    const rawSeries = Array.isArray(props.series) ? props.series.slice(0, 12) : [];
    const categories: string[] = [];
    const values: number[] = [];
    const pointTones: Array<UiVizChartTone | undefined> = [];
    let primaryTone: UiVizChartTone | undefined;

    for (const node of rawSeries) {
      const p = (node?.props ?? {}) as Record<string, unknown>;
      const label = safeText(p.label, 48).trim();
      const rawVal = typeof p.value === "number" ? p.value : typeof p.value === "string" ? Number(p.value.trim()) : NaN;
      if (!label || !Number.isFinite(rawVal)) continue;
      const tone = typeof p.tone === "string" && VALID_CHART_TONES.has(p.tone as UiVizChartTone)
        ? (p.tone as UiVizChartTone)
        : undefined;
      categories.push(label);
      values.push(rawVal);
      pointTones.push(tone);
      if (!primaryTone && tone) primaryTone = tone;
    }
    if (categories.length === 0) return null;

    // Donut requires all values >= 0 and positive sum; degrade gracefully to horizontal_bar otherwise.
    let chartType = props.kind;
    if (chartType === "donut") {
      const validDonut = values.every((v) => v >= 0) && values.some((v) => v > 0);
      if (!validDonut) chartType = "horizontal_bar";
    }
    // Single-point line has no segment; render as horizontal_bar for clean readability.
    if (chartType === "line" && categories.length === 1) {
      chartType = "horizontal_bar";
    }

    const title = safeText(props.title, 120).trim() || "Chart";
    const unit = safeText(props.unit, 16).trim() || undefined;
    const unitPos = props.unitPosition === "prefix" || props.unitPosition === "suffix" ? props.unitPosition : undefined;

    const payload: UiVizChartPayload = {
      kind: "viz_chart",
      version: 1,
      chart_type: chartType,
      title,
      categories,
      series: [{ name: "Value", values, ...(primaryTone ? { tone: primaryTone } : {}) }],
      ...(unit ? { unit } : {}),
      ...(unitPos ? { unit_position: unitPos } : {}),
    };
    return <ChartCard payload={payload} embedded pointTones={pointTones} />;
  },
});

const EntityItem = defineComponent({
  name: "EntityItem",
  description: "Clickable reference chip for a workspace page, person, company, task, or meeting.",
  props: z.object({
    label: z.string(),
    kind: z.enum(["person", "company", "meeting", "task", "topic", "note"]),
    path: z.string().nullable().optional(),
    slug: z.string().nullable().optional(),
    meetingId: z.number().nullable().optional(),
  }),
  component: () => null,
});

const EntityList = defineComponent({
  name: "EntityList",
  description: "Row of clickable entity and meeting chips.",
  props: z.object({
    items: z.array(EntityItem.ref),
    title: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const rt = useContext(TinaOpenUiRuntimeContext);
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 16) : [];
    const items = rawItems
      .map((node) => {
        const p = (node?.props ?? {}) as Record<string, unknown>;
        const label = safeText(p.label, 120).trim();
        if (!label) return null;
        const kind = safeText(p.kind, 24).trim();
        const meetingTarget = validateOpenUiMeetingTarget(p.meetingId);
        const entityTarget = validateOpenUiEntityTarget(p.path, p.slug);
        return { label, kind, meetingTarget, entityTarget };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (items.length === 0) return null;
    const sectionTitle = safeText(props.title, 120).trim();

    return (
      <div className={styles.sectionWrap}>
        {sectionTitle && <span className={styles.sectionLabel}>{sectionTitle}</span>}
        <div className={styles.chipRow}>
          {items.map((p, idx) => {
            // Prefer meetingId on meeting chips, otherwise prefer validated entity path.
            const useMeeting =
              p.kind === "meeting"
                ? Boolean(p.meetingTarget && rt.onMeetingClick)
                : Boolean(!p.entityTarget && p.meetingTarget && rt.onMeetingClick);
            const useEntity = !useMeeting && Boolean(p.entityTarget && rt.onEntityClick);
            const clickable = useMeeting || useEntity;
            return (
              <button
                key={`${p.label}-${idx}`}
                type="button"
                className={styles.entityChip}
                disabled={!clickable}
                onClick={() => {
                  if (useMeeting && p.meetingTarget) {
                    rt.onMeetingClick?.(p.meetingTarget.meetingId, p.meetingTarget.seekMs);
                  } else if (useEntity && p.entityTarget) {
                    rt.onEntityClick?.(p.entityTarget.path, p.entityTarget.slug);
                  }
                }}
              >
                <span>{p.label}</span>
                {p.kind && <span className={styles.entityKind}>{p.kind}</span>}
              </button>
            );
          })}
        </div>
      </div>
    );
  },
});

const ActionButton = defineComponent({
  name: "ActionButton",
  description: "Clickable button bound to exactly one allowlisted action.",
  props: z.object({
    label: z.string(),
    action: AllowedActionSchema,
    variant: z.enum(["primary", "secondary"]).nullable().optional(),
  }),
  component: ({ props }) => {
    const triggerAction = useTriggerAction();
    const isStreaming = useIsStreaming();
    const rt = useContext(TinaOpenUiRuntimeContext);
    const label = safeText(props.label, 80).trim();
    const plan = props.action as unknown as ActionPlan | undefined;
    const steps = Array.isArray(plan?.steps) ? plan.steps : [];

    // Fail closed: require EXACTLY ONE allowlisted custom action (no multi-step bundling,
    // no built-in @OpenUrl / @ToAssistant / @Set / @Reset / @Run).
    if (!label || steps.length !== 1) return null;
    const step = steps[0];
    if (
      !step ||
      step.type !== "custom_action" ||
      typeof step.name !== "string" ||
      !ALLOWED_ACTION_NAME_SET.has(step.name)
    ) {
      return null;
    }

    const params = ((step as { params?: Record<string, unknown> }).params ?? {}) as Record<string, unknown>;
    let targetValid = true;
    let tooltip: string | undefined;

    if (step.name === "OpenEntity") {
      targetValid = validateOpenUiEntityTarget(params.path, params.slug) !== null;
    } else if (step.name === "OpenMeeting") {
      targetValid = validateOpenUiMeetingTarget(params.meetingId, params.seekMs) !== null;
    } else if (step.name === "OpenView") {
      targetValid = validateOpenUiViewTarget(params.view) !== null;
    } else if (step.name === "CopyText") {
      targetValid = safeText(params.text, 8_000).length > 0;
    } else if (step.name === "AskFollowUp") {
      const promptText = safeText(params.prompt, 400).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
      if (!promptText || isDestructiveFollowUpPrompt(promptText) || !rt.allowFollowUp) {
        return null;
      }
      tooltip = `Send follow-up: "${promptText}"`;
    }

    const isFollowUp = step.name === "AskFollowUp";
    const disabled = isStreaming || !targetValid || (isFollowUp && !rt.interactive);
    return (
      <button
        type="button"
        disabled={disabled}
        title={tooltip}
        className={`${styles.actionBtn} ${props.variant === "primary" ? styles.actionBtnPrimary : ""}`}
        onClick={() => {
          if (disabled || !plan) return;
          void triggerAction(label, undefined, plan);
        }}
      >
        <span>{label}</span>
      </button>
    );
  },
});

const ActionBar = defineComponent({
  name: "ActionBar",
  description: "Horizontal row of safe action buttons.",
  props: z.object({
    actions: z.array(ActionButton.ref),
  }),
  component: ({ props, renderNode }) => {
    const items = Array.isArray(props.actions) ? props.actions.slice(0, 6) : [];
    if (items.length === 0) return null;
    return <div className={styles.actionBar}>{renderNode(items)}</div>;
  },
});

/* ── Bounded Container Hierarchy (prevents infinite recursion by construction) ── */
const LeafBlockSchema = z.union([
  TextBlock.ref,
  Callout.ref,
  Timeline.ref,
  KpiRow.ref,
  DataTable.ref,
  ChartBlock.ref,
  EntityList.ref,
  ActionBar.ref,
]);

const Stack = defineComponent({
  name: "Stack",
  description: "Vertical or wrapping horizontal container.",
  props: z.object({
    children: z.array(LeafBlockSchema),
    direction: z.enum(["vertical", "horizontal"]).nullable().optional(),
    gap: z.enum(["sm", "md"]).nullable().optional(),
  }),
  component: ({ props, renderNode }) => (
    <div
      className={`${styles.stack} ${props.direction === "horizontal" ? styles.stackRow : ""} ${props.gap === "sm" ? styles.gapSm : ""}`}
    >
      {renderNode(props.children)}
    </div>
  ),
});

const Grid = defineComponent({
  name: "Grid",
  description: "Responsive 2-column or 3-column grid (collapses to 1 column in narrow panels).",
  props: z.object({
    children: z.array(LeafBlockSchema),
    columns: z.union([z.literal(2), z.literal(3)]).nullable().optional(),
  }),
  component: ({ props, renderNode }) => (
    <div className={`${styles.grid} ${props.columns === 3 ? styles.gridCols3 : ""}`}>
      {renderNode(props.children)}
    </div>
  ),
});

const AccordionItem = defineComponent({
  name: "AccordionItem",
  description: "Single collapsible section inside an Accordion.",
  props: z.object({
    title: z.string(),
    children: z.array(LeafBlockSchema),
    subtitle: z.string().nullable().optional(),
    defaultOpen: z.boolean().nullable().optional(),
  }),
  component: () => null,
});

function AccordionView({
  items,
  renderNode,
}: {
  items: Array<{ title: string; subtitle?: string; defaultOpen?: boolean; children: unknown }>;
  renderNode: (value: unknown) => React.ReactNode;
}) {
  const baseId = useId();
  const sig = useMemo(() => items.map((i) => i.title).join("\x00"), [items]);
  const [openMap, setOpenMap] = useState<Record<number, boolean>>(() => {
    const init: Record<number, boolean> = {};
    items.forEach((it, idx) => {
      if (it.defaultOpen) init[idx] = true;
    });
    return init;
  });

  const prevSigRef = useRef(sig);
  useEffect(() => {
    if (prevSigRef.current === sig) return;
    prevSigRef.current = sig;
    const init: Record<number, boolean> = {};
    items.forEach((it, idx) => {
      if (it.defaultOpen) init[idx] = true;
    });
    setOpenMap(init);
  }, [items, sig]);

  return (
    <div className={styles.accordion} data-testid="openui-accordion">
      {items.map((item, idx) => {
        const isOpen = Boolean(openMap[idx]);
        const triggerId = `${baseId}-acc-t-${idx}`;
        const panelId = `${baseId}-acc-p-${idx}`;
        return (
          <div key={`${item.title}-${idx}`} className={styles.accItem}>
            <button
              id={triggerId}
              type="button"
              className={styles.accTrigger}
              aria-expanded={isOpen}
              aria-controls={panelId}
              onClick={() => setOpenMap((prev) => ({ ...prev, [idx]: !prev[idx] }))}
            >
              <span className={styles.accHeadText}>
                <span className={styles.accTitle}>{item.title}</span>
                {item.subtitle && <span className={styles.accSubtitle}>{item.subtitle}</span>}
              </span>
              <WebIcon name={isOpen ? "chevronUp" : "chevronDown"} size={13} />
            </button>
            {isOpen && (
              <div
                id={panelId}
                role="region"
                aria-labelledby={triggerId}
                className={styles.accBody}
              >
                {renderNode(item.children)}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

const Accordion = defineComponent({
  name: "Accordion",
  description: "Stateful collapsible sections.",
  props: z.object({
    items: z.array(AccordionItem.ref),
  }),
  component: ({ props, renderNode }) => {
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 12) : [];
    const parsed = rawItems
      .map((node) => {
        const p = (node?.props ?? {}) as Record<string, unknown>;
        const title = safeText(p.title, 160).trim();
        if (!title) return null;
        const subtitle = safeText(p.subtitle, 200).trim() || undefined;
        return {
          title,
          subtitle,
          defaultOpen: p.defaultOpen === true,
          children: p.children,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (parsed.length === 0) return null;
    return <AccordionView items={parsed} renderNode={renderNode} />;
  },
});

const TabContentSchema = z.union([LeafBlockSchema, Stack.ref, Grid.ref, Accordion.ref]);

const TabItem = defineComponent({
  name: "TabItem",
  description: "Single tab pane inside Tabs.",
  props: z.object({
    label: z.string(),
    children: z.array(TabContentSchema),
    badge: z.string().nullable().optional(),
  }),
  component: () => null,
});

function TabsView({
  items,
  renderNode,
}: {
  items: Array<{ label: string; badge?: string; children: unknown }>;
  renderNode: (value: unknown) => React.ReactNode;
}) {
  const baseId = useId();
  const sig = useMemo(() => items.map((i) => i.label).join("\x00"), [items]);
  const [activeIdx, setActiveIdx] = useState(0);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const prevSigRef = useRef(sig);
  useEffect(() => {
    if (prevSigRef.current === sig) return;
    prevSigRef.current = sig;
    setActiveIdx(0);
  }, [sig]);

  const safeIdx = activeIdx < items.length ? activeIdx : 0;
  const active = items[safeIdx];

  const handleKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (items.length <= 1) return;
    let next: number | null = null;
    if (e.key === "ArrowRight") next = (idx + 1) % items.length;
    else if (e.key === "ArrowLeft") next = (idx - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    if (next !== null) {
      e.preventDefault();
      setActiveIdx(next);
      tabRefs.current[next]?.focus();
    }
  };

  return (
    <div className={styles.tabsRoot} data-testid="openui-tabs">
      <div className={styles.tabList} role="tablist">
        {items.map((item, idx) => {
          const selected = idx === safeIdx;
          const tabId = `${baseId}-tab-${idx}`;
          const panelId = `${baseId}-panel-${idx}`;
          return (
            <button
              key={`${item.label}-${idx}`}
              ref={(el) => { tabRefs.current[idx] = el; }}
              id={tabId}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              className={`${styles.tabBtn} ${selected ? styles.tabBtnActive : ""}`}
              onClick={() => setActiveIdx(idx)}
              onKeyDown={(e) => handleKeyDown(e, idx)}
            >
              <span>{item.label}</span>
              {item.badge && <span className={styles.tabBadge}>{item.badge}</span>}
            </button>
          );
        })}
      </div>
      {active && (
        <div
          id={`${baseId}-panel-${safeIdx}`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${safeIdx}`}
          className={styles.tabPanel}
        >
          {renderNode(active.children)}
        </div>
      )}
    </div>
  );
}

const Tabs = defineComponent({
  name: "Tabs",
  description: "Stateful client-side tabbed view switching between groups of blocks.",
  props: z.object({
    items: z.array(TabItem.ref),
  }),
  component: ({ props, renderNode }) => {
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 8) : [];
    const parsed = rawItems
      .map((node) => {
        const p = (node?.props ?? {}) as Record<string, unknown>;
        const label = safeText(p.label, 80).trim();
        if (!label) return null;
        const badge = safeText(p.badge, 16).trim() || undefined;
        return { label, badge, children: p.children };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (parsed.length === 0) return null;
    return <TabsView items={parsed} renderNode={renderNode} />;
  },
});

const CanvasChildSchema = z.union([LeafBlockSchema, Stack.ref, Grid.ref, Accordion.ref, Tabs.ref]);

const Canvas = defineComponent({
  name: "Canvas",
  description: "Root container for an interactive Intelligent UI view inside TINA chat.",
  props: z.object({
    title: z.string(),
    children: z.array(CanvasChildSchema),
    subtitle: z.string().nullable().optional(),
    badge: z.string().nullable().optional(),
  }),
  component: ({ props, renderNode }) => {
    const isStreaming = useIsStreaming();
    const title = safeText(props.title, 160).trim() || "Interactive View";
    const subtitle = safeText(props.subtitle, 240).trim();
    const badge = safeText(props.badge, 32).trim();
    return (
      <section className={styles.canvas} aria-label={title} data-testid="openui-canvas">
        <header className={styles.canvasHead}>
          <div className={styles.canvasHeadText}>
            <span className={styles.canvasTitle}>{title}</span>
            {subtitle && <span className={styles.canvasSubtitle}>{subtitle}</span>}
          </div>
          <div className={styles.canvasMeta}>
            {badge && <span className={styles.badge}>{badge}</span>}
            {isStreaming && <span className={`${styles.badge} ${styles.badgeMuted}`}>Updating…</span>}
          </div>
        </header>
        <div className={styles.canvasBody}>{renderNode(props.children)}</div>
      </section>
    );
  },
});

const ALL_COMPONENTS = [
  Canvas,
  Stack,
  Grid,
  Tabs,
  TabItem,
  Accordion,
  AccordionItem,
  TextBlock,
  Callout,
  Timeline,
  TimelineItem,
  KpiRow,
  KpiItem,
  DataTable,
  TableColumn,
  ChartBlock,
  ChartPoint,
  EntityList,
  EntityItem,
  ActionBar,
  ActionButton,
] as const;

const ALL_ACTIONS = [
  OpenEntityAction,
  OpenMeetingAction,
  OpenViewAction,
  CopyTextAction,
  AskFollowUpAction,
] as const;

export const TINA_OPENUI_COMPONENT_NAMES: readonly string[] = ALL_COMPONENTS.map((c) => c.name);
export const TINA_OPENUI_ACTION_NAMES: readonly string[] = ALL_ACTIONS.map((a) => a.name);

export const tinaOpenUiLibrary = createLibrary({
  root: "Canvas",
  components: [...ALL_COMPONENTS],
  actions: [...ALL_ACTIONS],
});
