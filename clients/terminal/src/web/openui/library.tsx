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
import type {
  UiNavigationView,
  UiVizChartPayload,
  UiVizChartTone,
  UiVizKpiPayload,
} from "../../surfaces/chatMeta";
import { WebIcon } from "../Icons";
import { ChartCard, KpiGridCard, parseSortableNumber } from "../VizCards";
import { VALID_TASK_PRIORITIES, isSafeTaskPath, isValidIsoDate, resolveTaskWorkspaceTarget } from "../taskMutations";
import {
  RoutineDraftFormView,
  TaskChecklistView,
  TaskDraftFormView,
  type OpenUiFormStateStore,
  type TaskChecklistItemModel,
} from "./OpenUiForms";
import {
  copyTextWithFallback,
  dataTableToCsv,
  isDestructiveFollowUpPrompt,
  safeCsvFilename,
  safeText,
  validateOpenUiEntityTarget,
  validateOpenUiMeetingTarget,
  validateOpenUiViewTarget,
} from "./openuiGuard";
import styles from "./openui.module.css";

export interface TinaOpenUiRuntimeContextValue {
  interactive: boolean;
  allowFollowUp: boolean;
  canSave?: boolean;
  canMutate?: boolean;
  tainted?: boolean;
  defaultWorkspaceSlug?: string;
  isExpanded?: boolean;
  formStore?: OpenUiFormStateStore;
  copyCanvasState?: "idle" | "copied";
  saveCanvasState?: "idle" | "saving" | "saved";
  onEntityClick?: (path: string, slug?: string) => void;
  onMeetingClick?: (meetingId: number, seekMs?: number, autoPlay?: boolean) => void;
  onOpenView?: (view: UiNavigationView) => void;
  onWorkspaceMutated?: () => void;
  onCopyCanvas?: () => void;
  onSaveCanvas?: () => void;
  onExpandCanvas?: (triggerEl: HTMLButtonElement | null) => void;
}

export const TinaOpenUiRuntimeContext = createContext<TinaOpenUiRuntimeContextValue>({
  interactive: true,
  allowFollowUp: true,
});

const OpenUiSlotPrefixContext = createContext<string>("");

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
const MAX_CHART_VALUE_ABS = 1e12;

/** Strict numeric parser rejecting empty/blank strings (`""`), NaN, Infinity, and > 1e12 SVG overflow magnitudes. */
function parseStrictFiniteNum(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && Math.abs(raw) <= MAX_CHART_VALUE_ABS ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const num = Number(trimmed);
    return Number.isFinite(num) && Math.abs(num) <= MAX_CHART_VALUE_ABS ? num : null;
  }
  return null;
}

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
    kind: z.enum(["text", "number", "badge"]).nullable().optional(),
  }),
  component: () => null,
});

type OpenUiTableColKind = "text" | "number" | "badge";
type OpenUiBadgeTone = "accent" | "info" | "warn" | "danger" | "muted";

const AUTO_FACET_COL_RE =
  /^(?:status|state|priority|stage|category|type|severity|risk|trạng\s*thái|ưu\s*tiên|mức\s*độ|nhóm|loại)$/i;

const BADGE_NEGATED_DANGER_RE =
  /(?:^|[\s/_-])(?:unhealthy|không\s+đạt|thất\s+bại)(?=$|[\s/_-])/i;
const BADGE_NEGATED_WARN_RE =
  /(?:^|[\s/_-])(?:incomplete|not\s+done|not\s+completed?|unresolved|chưa\s+hoàn\s+thành|chưa\s+xong)(?=$|[\s/_-])/i;
const BADGE_NEGATED_MUTED_RE = /(?:^|[\s/_-])(?:inactive|disabled|archived)(?=$|[\s/_-])/i;
const BADGE_RELIEF_ACCENT_RE = /(?:^|[\s/_-])(?:unblocked|no\s+errors?)(?=$|[\s/_-])/i;
const BADGE_RELIEF_INFO_RE = /(?:^|[\s/_-])(?:nâng\s+cao)(?=$|[\s/_-])/i;
const BADGE_DANGER_RE =
  /(?:^|[\s/_-])(?:urgent|critical|overdue|blocked|failed|fail|errors?|high|danger|quá\s+hạn|khẩn(?:\s+cấp)?|ưu\s+tiên\s+cao|cao|lỗi|bị\s+chặn|chặn)(?=$|[\s/_-])/i;
const BADGE_WARN_RE =
  /(?:^|[\s/_-])(?:warn(?:ing)?|medium|pending|in\s+review|review|at\s+risk|delayed|waiting|trung\s+bình|đang\s+chờ|chờ|cảnh\s+báo|rủi\s+ro)(?=$|[\s/_-])/i;
const BADGE_ACCENT_RE =
  /(?:^|[\s/_-])(?:done|completed?|passed|resolved|active|healthy|on\s+track|shipped|hoàn\s+thành|đã\s+xong|xong|đạt)(?=$|[\s/_-])/i;
const BADGE_INFO_RE =
  /(?:^|[\s/_-])(?:open|in\s+progress|to\s*do|planned|upcoming|info|scheduled|đang\s+mở|đang\s+làm|kế\s+hoạch)(?=$|[\s/_-])/i;

function inferOpenUiBadgeTone(raw: string): OpenUiBadgeTone {
  const s = raw.trim().toLowerCase();
  if (!s) return "muted";
  if (BADGE_NEGATED_DANGER_RE.test(s)) return "danger";
  if (BADGE_NEGATED_WARN_RE.test(s)) return "warn";
  if (BADGE_NEGATED_MUTED_RE.test(s)) return "muted";
  if (BADGE_RELIEF_ACCENT_RE.test(s)) return "accent";
  if (BADGE_RELIEF_INFO_RE.test(s)) return "info";
  if (BADGE_DANGER_RE.test(s)) return "danger";
  if (BADGE_WARN_RE.test(s)) return "warn";
  if (BADGE_ACCENT_RE.test(s)) return "accent";
  if (BADGE_INFO_RE.test(s)) return "info";
  return "muted";
}

function escapeOpenUiMdCell(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function dataTableToMarkdown(
  columns: ReadonlyArray<{ key: string; label: string; align?: "left" | "right" | "center" }>,
  rows: ReadonlyArray<Record<string, string>>,
): string {
  const header = `| ${columns.map((c) => escapeOpenUiMdCell(c.label)).join(" | ")} |`;
  const sep = `| ${columns
    .map((c) => (c.align === "right" ? "---:" : c.align === "center" ? ":---:" : "---"))
    .join(" | ")} |`;
  const body = rows.map(
    (row) => `| ${columns.map((c) => escapeOpenUiMdCell(Object.hasOwn(row, c.key) ? row[c.key] : "")).join(" | ")} |`,
  );
  return [header, sep, ...body].join("\n");
}

function DataTableView({
  title,
  columns,
  rows,
  searchable,
  truncatedNote,
}: {
  title?: string;
  columns: Array<{ key: string; label: string; align?: "left" | "right" | "center"; kind?: OpenUiTableColKind }>;
  rows: Array<Record<string, string>>;
  searchable: boolean;
  truncatedNote?: string;
}) {
  const [query, setQuery] = useState("");
  const [activeFacet, setActiveFacet] = useState<string | null>(null);
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  // Reset sort/filter state cleanly when columns change (e.g. branch switch or regenerated table)
  const colSig = useMemo(() => columns.map((c) => `${c.key}:${c.kind ?? ""}`).join("\x00"), [columns]);
  const prevColSigRef = useRef(colSig);
  useEffect(() => {
    if (prevColSigRef.current === colSig) return;
    prevColSigRef.current = colSig;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setQuery("");
    setActiveFacet(null);
    setSortCol(null);
    setSortDir("asc");
    setCopied(false);
  }, [colSig]);

  // BoardUI Data Table: scan explicit `kind="badge"` columns first, then fall back to non-first status/priority columns
  const facetInfo = useMemo(() => {
    if (rows.length < 2) return null;
    const scanCandidates = [
      ...columns.map((col, idx) => ({ col, idx, explicit: true })).filter((c) => c.col.kind === "badge"),
      ...columns
        .map((col, idx) => ({ col, idx, explicit: false }))
        .filter(
          (c) =>
            c.idx > 0 &&
            !c.col.kind &&
            (AUTO_FACET_COL_RE.test(c.col.label.trim()) || AUTO_FACET_COL_RE.test(c.col.key.trim())),
        ),
    ];
    for (const cand of scanCandidates) {
      const counts = new Map<string, { key: string; label: string; count: number; tone: OpenUiBadgeTone }>();
      let emptyCount = 0;
      let tooLong = false;
      for (const row of rows) {
        const rawVal = (Object.hasOwn(row, cand.col.key) ? row[cand.col.key] : "").trim();
        if (!rawVal) {
          emptyCount += 1;
          continue;
        }
        if (!cand.explicit && rawVal.length > 24) {
          tooLong = true;
          break;
        }
        const normKey = rawVal.toLowerCase();
        const existing = counts.get(normKey);
        if (existing) {
          existing.count += 1;
        } else {
          counts.set(normKey, { key: normKey, label: rawVal, count: 1, tone: inferOpenUiBadgeTone(rawVal) });
        }
      }
      if (tooLong) continue;
      const totalGroups = counts.size + (emptyCount > 0 ? 1 : 0);
      const maxGroups = cand.explicit ? 8 : 6;
      if (counts.size >= 2 && totalGroups <= maxGroups) {
        const options = Array.from(counts.values());
        if (emptyCount > 0) {
          options.push({ key: "__empty__", label: "(Empty)", count: emptyCount, tone: "muted" });
        }
        return {
          colKey: cand.col.key,
          label: cand.col.label,
          options,
        };
      }
    }
    return null;
  }, [columns, rows]);

  // BoardUI Data Table: per-column positive scale for inline Bar-in-Cell backgrounds on `kind="number"` columns
  const numericColMax = useMemo(() => {
    const scaleByKey = new Map<string, number>();
    for (const col of columns) {
      if (col.kind !== "number" || col.align === "center") continue;
      let maxVal = 0;
      let minVal = Number.POSITIVE_INFINITY;
      let positiveCount = 0;
      let hasNegative = false;
      let numericCount = 0;
      let percentCount = 0;
      for (const row of rows) {
        const rawText = (Object.hasOwn(row, col.key) ? row[col.key] : "").trim();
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
        scaleByKey.set(col.key, isPercentScale ? 100 : maxVal);
      }
    }
    return scaleByKey;
  }, [columns, rows]);

  // Render-safe facet selection: auto-clear if streaming/data updates drop the selected option
  const effectiveFacet = useMemo(() => {
    if (!facetInfo || activeFacet === null) return null;
    return facetInfo.options.some((opt) => opt.key === activeFacet) ? activeFacet : null;
  }, [activeFacet, facetInfo]);

  useEffect(() => {
    if (activeFacet !== effectiveFacet) {
      setActiveFacet(effectiveFacet);
    }
  }, [activeFacet, effectiveFacet]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let base = rows;
    if (facetInfo && effectiveFacet !== null) {
      base = base.filter((row) => {
        const cell = (Object.hasOwn(row, facetInfo.colKey) ? row[facetInfo.colKey] : "").trim().toLowerCase();
        return effectiveFacet === "__empty__" ? cell === "" : cell === effectiveFacet;
      });
    }
    if (q) {
      base = base.filter((row) =>
        columns.some((c) => {
          const cell = Object.hasOwn(row, c.key) ? row[c.key] : "";
          return cell.toLowerCase().includes(q);
        }),
      );
    }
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
      const na = parseSortableNumber(va);
      const nb = parseSortableNumber(vb);
      if (na !== null && nb !== null) return (na - nb) * dir;
      if (na !== null) return -1;
      if (nb !== null) return 1;
      return va.localeCompare(vb, undefined, { numeric: true, sensitivity: "base" }) * dir;
    });
  }, [columns, effectiveFacet, facetInfo, query, rows, sortCol, sortDir]);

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

  const emptyMessage = query.trim() || effectiveFacet !== null ? "No matching rows." : "No rows.";
  const useStickyHead = filtered.length > 8;

  const handleCopyMarkdown = async () => {
    if (filtered.length === 0) return;
    const ok = await copyTextWithFallback(dataTableToMarkdown(columns, filtered));
    if (!ok) return;
    setCopied(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1800);
  };

  const handleExportCsv = () => {
    if (
      typeof document === "undefined" ||
      typeof URL === "undefined" ||
      typeof URL.createObjectURL !== "function" ||
      filtered.length === 0
    ) {
      return;
    }
    const csv = dataTableToCsv(columns, filtered);
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const revokeObjectURL = typeof URL.revokeObjectURL === "function" ? URL.revokeObjectURL.bind(URL) : null;
    let a: HTMLAnchorElement | null = null;
    try {
      a = document.createElement("a");
      a.href = url;
      a.download = safeCsvFilename(title);
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
    } catch {
      /* ignore browser download refusal */
    } finally {
      a?.remove();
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
      if (typeof window !== "undefined") {
        window.setTimeout(revoke, 1500);
      } else {
        revoke();
      }
    }
  };

  const facetDotCls = (tone: OpenUiBadgeTone) =>
    tone === "accent"
      ? styles.tableFacetDotAccent
      : tone === "info"
        ? styles.tableFacetDotInfo
        : tone === "warn"
          ? styles.tableFacetDotWarn
          : tone === "danger"
            ? styles.tableFacetDotDanger
            : styles.tableFacetDotMuted;

  const badgeToneCls = (tone: OpenUiBadgeTone) =>
    tone === "accent"
      ? styles.tableBadgeAccent
      : tone === "info"
        ? styles.tableBadgeInfo
        : tone === "warn"
          ? styles.tableBadgeWarn
          : tone === "danger"
            ? styles.tableBadgeDanger
            : styles.tableBadgeMuted;

  return (
    <div className={styles.tableBox} data-testid="openui-data-table">
      {(title || searchable || rows.length > 0) && (
        <div className={styles.tableBar}>
          <span className={styles.tableTitleGroup}>
            <span className={styles.tableTitle}>{title || "Table"}</span>
            {rows.length > 0 && (
              <span className={styles.tableCountBadge}>
                {effectiveFacet !== null || query.trim() ? `${filtered.length}/${rows.length}` : String(rows.length)}
              </span>
            )}
          </span>
          <div className={styles.tableBarActions}>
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
            {rows.length > 0 && (
              <>
                <button
                  type="button"
                  className={styles.toolIconBtn}
                  aria-label={`Export ${title || "table"} as CSV`}
                  title="Export CSV"
                  disabled={filtered.length === 0}
                  onClick={handleExportCsv}
                >
                  <WebIcon name="download" size={11} />
                  <span>CSV</span>
                </button>
                <button
                  type="button"
                  className={styles.toolIconBtn}
                  aria-label={`Copy ${title || "table"} as Markdown`}
                  title="Copy Markdown"
                  disabled={filtered.length === 0}
                  onClick={() => void handleCopyMarkdown()}
                >
                  <WebIcon name={copied ? "check" : "copy"} size={11} />
                  <span>{copied ? "Copied" : "Copy"}</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}
      {facetInfo && (
        <div
          className={styles.tableFacetBar}
          role="group"
          aria-label={`Filter ${title || "table"} by ${facetInfo.label}`}
        >
          <span className={styles.tableFacetLabel}>{facetInfo.label}:</span>
          <button
            type="button"
            className={`${styles.tableFacetPill} ${effectiveFacet === null ? styles.tableFacetPillActive : ""}`}
            aria-pressed={effectiveFacet === null}
            onClick={() => setActiveFacet(null)}
          >
            <span>All</span>
            <span className={styles.tableFacetCount}>{rows.length}</span>
          </button>
          {facetInfo.options.map((opt) => {
            const selected = effectiveFacet === opt.key;
            return (
              <button
                key={opt.key}
                type="button"
                className={`${styles.tableFacetPill} ${selected ? styles.tableFacetPillActive : ""}`}
                aria-pressed={selected}
                onClick={() => setActiveFacet((cur) => (cur === opt.key ? null : opt.key))}
              >
                <span className={`${styles.tableFacetDot} ${facetDotCls(opt.tone)}`} aria-hidden="true" />
                <span>{opt.label}</span>
                <span className={styles.tableFacetCount}>{opt.count}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className={`${styles.tableScroll} ${useStickyHead ? styles.tableScrollSticky : ""}`}>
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
                  {columns.map((col) => {
                    const cellText = Object.hasOwn(row, col.key) ? row[col.key] : "";
                    const colScale = numericColMax.get(col.key);
                    const numVal = colScale ? parseSortableNumber(cellText) : null;
                    const barPct =
                      colScale && numVal !== null && numVal > 0
                        ? Math.min(100, Math.max(4, (numVal / colScale) * 100))
                        : 0;
                    const isBadge = col.kind === "badge" || facetInfo?.colKey === col.key;
                    return (
                      <td
                        key={col.key}
                        className={col.kind === "number" ? styles.tableNumCell : undefined}
                        style={{ textAlign: col.align ?? "left" }}
                      >
                        {barPct > 0 ? (
                          <div
                            className={`${styles.tableNumBarWrap} ${col.align === "right" ? styles.tableNumBarWrapRight : ""}`}
                          >
                            <span className={styles.tableNumBarTrack} aria-hidden="true">
                              <span
                                className={`${styles.tableNumBarFill} ${col.align !== "right" ? styles.tableNumBarFillLeft : ""}`}
                                style={{ width: `${barPct.toFixed(1)}%` }}
                              />
                            </span>
                            <span className={styles.tableNumBarVal}>{cellText}</span>
                          </div>
                        ) : isBadge && cellText.trim() ? (
                          <span className={`${styles.tableBadge} ${badgeToneCls(inferOpenUiBadgeTone(cellText))}`}>
                            {cellText}
                          </span>
                        ) : (
                          cellText
                        )}
                      </td>
                    );
                  })}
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
    const columns: Array<{ key: string; label: string; align?: "left" | "right" | "center"; kind?: OpenUiTableColKind }> = [];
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
      const kind =
        p.kind === "text" || p.kind === "number" || p.kind === "badge" ? p.kind : undefined;
      columns.push({ key: rawKey, label, align, kind });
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
  description: "Bar, horizontal bar, line, donut, or progress ring chart reusing TINA's SVG ChartCard.",
  props: z.object({
    kind: z.enum(["bar", "horizontal_bar", "line", "donut", "progress_ring"]),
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
      const rawVal = parseStrictFiniteNum(p.value);
      if (!label || rawVal === null) continue;
      const tone = typeof p.tone === "string" && VALID_CHART_TONES.has(p.tone as UiVizChartTone)
        ? (p.tone as UiVizChartTone)
        : undefined;
      categories.push(label);
      values.push(rawVal);
      pointTones.push(tone);
      if (!primaryTone && tone) primaryTone = tone;
    }
    if (categories.length === 0) return null;

    // Donut & progress_ring require non-negative values; degrade gracefully to horizontal_bar otherwise.
    let chartType: UiVizChartPayload["chart_type"] = props.kind;
    if (chartType === "donut") {
      const validDonut = values.every((v) => v >= 0) && values.some((v) => v > 0);
      if (!validDonut) chartType = "horizontal_bar";
    } else if (chartType === "progress_ring") {
      if (!values.every((v) => v >= 0)) chartType = "horizontal_bar";
    }
    // Single-point line has no segment; render as horizontal_bar for clean readability.
    if (chartType === "line" && categories.length === 1) {
      chartType = "horizontal_bar";
    }

    const finalCategories = chartType === "progress_ring" ? categories.slice(0, 5) : categories;
    const finalValues = chartType === "progress_ring" ? values.slice(0, 5) : values;
    const finalTones = chartType === "progress_ring" ? pointTones.slice(0, 5) : pointTones;

    const title = safeText(props.title, 120).trim() || "Chart";
    const unit = safeText(props.unit, 16).trim() || undefined;
    const unitPos = props.unitPosition === "prefix" || props.unitPosition === "suffix" ? props.unitPosition : undefined;

    const payload: UiVizChartPayload = {
      kind: "viz_chart",
      version: 1,
      chart_type: chartType,
      title,
      categories: finalCategories,
      series: [{ name: "Value", values: finalValues, ...(primaryTone ? { tone: primaryTone } : {}) }],
      ...(unit ? { unit } : {}),
      ...(unitPos ? { unit_position: unitPos } : {}),
    };
    return <ChartCard payload={payload} embedded pointTones={finalTones} />;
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

/* ── Stage 2A Domain & Multi-Series Components ────────────────────────────── */
const CompareOption = defineComponent({
  name: "CompareOption",
  description: "Single option card inside CompareCards.",
  props: z.object({
    title: z.string(),
    verdict: z.string().nullable().optional(),
    pros: z.array(z.string()),
    cons: z.array(z.string()),
    recommended: z.boolean().nullable().optional(),
  }),
  component: () => null,
});

const CompareCards = defineComponent({
  name: "CompareCards",
  description: "Side-by-side comparison of 2 to 3 options with pros, cons, and optional recommendation.",
  props: z.object({
    items: z.array(CompareOption.ref),
    title: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 3) : [];
    const items = rawItems
      .map((node) => {
        const p = (node?.props ?? {}) as Record<string, unknown>;
        const title = safeText(p.title, 100).trim();
        if (!title) return null;
        const verdict = safeText(p.verdict, 240).trim();
        const pros = Array.isArray(p.pros)
          ? p.pros.slice(0, 6).map((x) => safeText(x, 180).trim()).filter(Boolean)
          : [];
        const cons = Array.isArray(p.cons)
          ? p.cons.slice(0, 6).map((x) => safeText(x, 180).trim()).filter(Boolean)
          : [];
        return { title, verdict, pros, cons, recommended: p.recommended === true };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (items.length === 0) return null;
    const sectionTitle = safeText(props.title, 120).trim();
    return (
      <div className={styles.sectionWrap} data-testid="openui-compare-cards">
        {sectionTitle && <span className={styles.sectionLabel}>{sectionTitle}</span>}
        <div className={styles.compareGrid}>
          {items.map((opt, idx) => (
            <article
              key={`${opt.title}-${idx}`}
              className={`${styles.compareCard} ${opt.recommended ? styles.compareCardRec : ""}`}
            >
              <div className={styles.compareHead}>
                <span className={styles.compareTitle}>{opt.title}</span>
                {opt.recommended && <span className={styles.badge}>Recommended</span>}
              </div>
              {opt.verdict && <p className={styles.compareVerdict}>{opt.verdict}</p>}
              {opt.pros.length > 0 && (
                <ul className={styles.compareList} aria-label="Pros">
                  {opt.pros.map((pro, pIdx) => (
                    <li key={`p-${pIdx}`} className={styles.comparePro}>
                      <span className={styles.compareProMark} aria-hidden="true">+</span>
                      <span className={styles.srOnly}>Pro: </span>
                      <span>{pro}</span>
                    </li>
                  ))}
                </ul>
              )}
              {opt.cons.length > 0 && (
                <ul className={styles.compareList} aria-label="Cons">
                  {opt.cons.map((con, cIdx) => (
                    <li key={`c-${cIdx}`} className={styles.compareCon}>
                      <span className={styles.compareConMark} aria-hidden="true">−</span>
                      <span className={styles.srOnly}>Con: </span>
                      <span>{con}</span>
                    </li>
                  ))}
                </ul>
              )}
            </article>
          ))}
        </div>
      </div>
    );
  },
});

function formatQuoteTime(seekMs?: number): string {
  if (typeof seekMs !== "number" || !Number.isFinite(seekMs) || seekMs < 0) return "";
  const totalSec = Math.floor(seekMs / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
  }
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

const QuoteItem = defineComponent({
  name: "QuoteItem",
  description: "Single grounded meeting transcript quote with speaker and optional timestamp seek.",
  props: z.object({
    speaker: z.string(),
    text: z.string(),
    meetingId: z.number(),
    seekMs: z.number().nullable().optional(),
    label: z.string().nullable().optional(),
  }),
  component: () => null,
});

const QuoteEvidence = defineComponent({
  name: "QuoteEvidence",
  description: "List of grounded meeting quotes with one-click jump to meeting timestamp.",
  props: z.object({
    items: z.array(QuoteItem.ref),
    title: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const rt = useContext(TinaOpenUiRuntimeContext);
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 10) : [];
    const items = rawItems
      .map((node) => {
        const p = (node?.props ?? {}) as Record<string, unknown>;
        const speaker = safeText(p.speaker, 80).trim() || "Speaker";
        const text = safeText(p.text, 400).trim();
        if (!text) return null;
        const label = safeText(p.label, 80).trim();
        const normalizedSeek =
          typeof p.seekMs === "number" && Number.isFinite(p.seekMs) ? Math.round(p.seekMs) : p.seekMs;
        const target = validateOpenUiMeetingTarget(p.meetingId, normalizedSeek);
        return { speaker, text, label, target };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (items.length === 0) return null;
    const sectionTitle = safeText(props.title, 120).trim();
    return (
      <div className={styles.sectionWrap} data-testid="openui-quote-evidence">
        {sectionTitle && <span className={styles.sectionLabel}>{sectionTitle}</span>}
        <div className={styles.quoteList}>
          {items.map((q, idx) => {
            const initial = Array.from(q.speaker)[0]?.toUpperCase() || "?";
            const ts = formatQuoteTime(q.target?.seekMs);
            return (
              <div key={`${q.speaker}-${idx}`} className={styles.quoteRow}>
                <span className={styles.quoteAvatar} aria-hidden="true">{initial}</span>
                <div className={styles.quoteBody}>
                  <div className={styles.quoteMeta}>
                    <span className={styles.quoteSpeaker}>{q.speaker}</span>
                    {q.label && <span className={styles.quoteLabel}>{q.label}</span>}
                  </div>
                  <p className={styles.quoteText}>“{q.text}”</p>
                </div>
                {q.target && rt.onMeetingClick && (
                  <button
                    type="button"
                    className={styles.quotePlayBtn}
                    aria-label={`Jump to meeting #${q.target.meetingId}${ts ? ` at ${ts}` : ""}`}
                    onClick={() => rt.onMeetingClick?.(q.target!.meetingId, q.target!.seekMs, true)}
                  >
                    <WebIcon name="play" size={9} />
                    <span>{ts || `#${q.target.meetingId}`}</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  },
});

const ProgressItem = defineComponent({
  name: "ProgressItem",
  description: "Single horizontal progress bar entry inside ProgressList.",
  props: z.object({
    label: z.string(),
    value: z.union([z.number(), z.string()]),
    max: z.union([z.number(), z.string()]).nullable().optional(),
    detail: z.string().nullable().optional(),
    tone: z.enum(["default", "accent", "info", "warn", "danger"]).nullable().optional(),
  }),
  component: () => null,
});

const ProgressList = defineComponent({
  name: "ProgressList",
  description: "List of 1 to 10 semantic progress bars for sprint, OKR, or task completion tracking.",
  props: z.object({
    items: z.array(ProgressItem.ref),
    title: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 10) : [];
    const items = rawItems
      .map((node) => {
        const p = (node?.props ?? {}) as Record<string, unknown>;
        const label = safeText(p.label, 100).trim();
        const val = parseStrictFiniteNum(p.value);
        if (!label || val === null) return null;
        let max = 100;
        if (p.max !== undefined && p.max !== null && !(typeof p.max === "string" && p.max.trim() === "")) {
          const parsedMax = parseStrictFiniteNum(p.max);
          if (parsedMax === null || parsedMax <= 0) return null;
          max = parsedMax;
        }
        const rawPct = (val / max) * 100;
        const barPct = Math.max(0, Math.min(100, rawPct));
        const ariaVal = Math.round(Math.max(0, Math.min(max, val)) * 100) / 100;
        const detail = safeText(p.detail, 160).trim();
        const tone = typeof p.tone === "string" ? p.tone : "accent";
        return { label, val, max, rawPct, barPct, ariaVal, detail, tone };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
    if (items.length === 0) return null;
    const sectionTitle = safeText(props.title, 120).trim();
    return (
      <div className={styles.sectionWrap} data-testid="openui-progress-list">
        {sectionTitle && <span className={styles.sectionLabel}>{sectionTitle}</span>}
        <div className={styles.progressList}>
          {items.map((it, idx) => {
            const fillTone =
              it.tone === "default"
                ? styles.progressFillDefault
                : it.tone === "info"
                  ? styles.progressFillInfo
                  : it.tone === "warn"
                    ? styles.progressFillWarn
                    : it.tone === "danger"
                      ? styles.progressFillDanger
                      : "";
            const stat = it.max === 100 ? `${Math.round(it.rawPct)}%` : `${it.val} / ${it.max}`;
            return (
              <div key={`${it.label}-${idx}`} className={styles.progressRow}>
                <div className={styles.progressHead}>
                  <span className={styles.progressLabel}>{it.label}</span>
                  <span className={styles.progressStat}>{stat}</span>
                </div>
                <div
                  className={styles.progressTrack}
                  role="progressbar"
                  aria-label={it.label}
                  aria-valuemin={0}
                  aria-valuenow={it.ariaVal}
                  aria-valuemax={it.max}
                  aria-valuetext={stat}
                >
                  <div
                    className={`${styles.progressFill} ${fillTone}`}
                    style={{ width: `${it.barPct.toFixed(1)}%` }}
                  />
                </div>
                {it.detail && <span className={styles.progressDetail}>{it.detail}</span>}
              </div>
            );
          })}
        </div>
      </div>
    );
  },
});

const ChartSeries = defineComponent({
  name: "ChartSeries",
  description: "Single named numeric series inside MultiChartBlock.",
  props: z.object({
    name: z.string(),
    values: z.array(z.union([z.number(), z.string()])),
    tone: z.enum(["mint", "sky", "indigo", "amber", "rose", "violet"]).nullable().optional(),
  }),
  component: () => null,
});

const MultiChartBlock = defineComponent({
  name: "MultiChartBlock",
  description: "Multi-series grouped bar, horizontal bar, stacked bar, or line chart reusing TINA's SVG ChartCard.",
  props: z.object({
    kind: z.enum(["bar", "horizontal_bar", "stacked_bar", "line"]),
    categories: z.array(z.string()),
    series: z.array(ChartSeries.ref),
    title: z.string().nullable().optional(),
    unit: z.string().nullable().optional(),
    unitPosition: z.enum(["prefix", "suffix"]).nullable().optional(),
  }),
  component: ({ props }) => {
    const rawCats = Array.isArray(props.categories) ? props.categories.slice(0, 12) : [];
    const keptCats: Array<{ origIdx: number; label: string }> = [];
    for (let i = 0; i < rawCats.length; i += 1) {
      const label = safeText(rawCats[i], 48).trim();
      if (label) keptCats.push({ origIdx: i, label });
    }
    if (keptCats.length === 0) return null;
    const categories = keptCats.map((c) => c.label);

    const rawSeries = Array.isArray(props.series) ? props.series.slice(0, 4) : [];
    const series: UiVizChartPayload["series"] = [];
    for (const node of rawSeries) {
      const p = (node?.props ?? {}) as Record<string, unknown>;
      const name = safeText(p.name, 48).trim();
      const rawVals = Array.isArray(p.values) ? p.values : [];
      if (!name || rawVals.length === 0) continue;
      let validCount = 0;
      const values = keptCats.map(({ origIdx }) => {
        const parsed = parseStrictFiniteNum(rawVals[origIdx]);
        if (parsed !== null) {
          validCount += 1;
          return parsed;
        }
        return 0;
      });
      if (validCount === 0) continue;
      const tone =
        typeof p.tone === "string" && VALID_CHART_TONES.has(p.tone as UiVizChartTone)
          ? (p.tone as UiVizChartTone)
          : undefined;
      series.push({ name, values, ...(tone ? { tone } : {}) });
    }
    if (series.length === 0) return null;

    let chartType: UiVizChartPayload["chart_type"] =
      props.kind === "line" && categories.length === 1 ? "horizontal_bar" : props.kind;
    if (chartType === "stacked_bar" && series.some((s) => s.values.some((v) => v < 0))) {
      chartType = "bar";
    }
    const title = safeText(props.title, 120).trim() || "Comparison Chart";
    const unit = safeText(props.unit, 16).trim() || undefined;
    const unitPos =
      props.unitPosition === "prefix" || props.unitPosition === "suffix" ? props.unitPosition : undefined;

    const payload: UiVizChartPayload = {
      kind: "viz_chart",
      version: 1,
      chart_type: chartType,
      title,
      categories,
      series,
      ...(unit ? { unit } : {}),
      ...(unitPos ? { unit_position: unitPos } : {}),
    };
    return <ChartCard payload={payload} embedded />;
  },
});

/* ── Stage 2B: Governed Interactive Forms & Task Checklist ────────────────── */
const TaskCheckItem = defineComponent({
  name: "TaskCheckItem",
  description: "Single toggleable task row bound to an existing kg/entities/task/*.md file.",
  props: z.object({
    title: z.string(),
    path: z.string(),
    done: z.boolean().nullable().optional(),
    workspace: z.string().nullable().optional(),
    priority: z.enum(["low", "medium", "high", "urgent"]).nullable().optional(),
    due: z.string().nullable().optional(),
  }),
  component: () => null,
});

const TaskChecklist = defineComponent({
  name: "TaskChecklist",
  description: "Interactive task checklist toggling real workspace tasks with optimistic SHA concurrency.",
  props: z.object({
    items: z.array(TaskCheckItem.ref),
    title: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const isStreaming = useIsStreaming();
    const rt = useContext(TinaOpenUiRuntimeContext);
    const slotPrefix = useContext(OpenUiSlotPrefixContext);
    const rawItems = Array.isArray(props.items) ? props.items.slice(0, 15) : [];
    const items: TaskChecklistItemModel[] = [];
    const seenKeys = new Set<string>();
    for (const node of rawItems) {
      const p = (node?.props ?? {}) as Record<string, unknown>;
      const itemTitle = safeText(p.title, 200).trim();
      const safePath = isSafeTaskPath(p.path);
      if (!itemTitle || !safePath) continue;
      const wsRes = resolveTaskWorkspaceTarget(typeof p.workspace === "string" ? p.workspace : undefined);
      if (!wsRes.ok) continue;
      const dedupeKey = `${wsRes.workspace}:${safePath}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      const rawPrio = typeof p.priority === "string" ? p.priority.trim().toLowerCase() : "";
      const priority = VALID_TASK_PRIORITIES.has(rawPrio) ? rawPrio : undefined;
      const rawDue = safeText(p.due, 32).trim();
      const due = rawDue && isValidIsoDate(rawDue) ? rawDue : undefined;
      items.push({
        title: itemTitle,
        path: safePath,
        done: p.done === true,
        workspace: wsRes.workspace,
        ...(priority ? { priority } : {}),
        ...(due ? { due } : {}),
      });
    }
    if (items.length === 0) return null;
    const sectionTitle = safeText(props.title, 120).trim() || undefined;
    const slotKey = `${slotPrefix}/checklist:${sectionTitle ?? ""}:${items
      .map((i) => `${i.workspace}:${i.path}`)
      .join("|")
      .slice(0, 120)}`;
    return (
      <TaskChecklistView
        items={items}
        title={sectionTitle}
        slotKey={slotKey}
        formStore={rt.formStore}
        canMutate={Boolean(rt.canMutate && !isStreaming)}
        tainted={Boolean(rt.tainted)}
        onEntityClick={rt.onEntityClick}
        onMutated={rt.onWorkspaceMutated}
      />
    );
  },
});

const TaskDraftForm = defineComponent({
  name: "TaskDraftForm",
  description: "Pre-filled editable task draft card requiring explicit user confirmation to create.",
  props: z.object({
    title: z.string(),
    due: z.string().nullable().optional(),
    priority: z.enum(["low", "medium", "high", "urgent"]).nullable().optional(),
    workspace: z.string().nullable().optional(),
    notes: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const isStreaming = useIsStreaming();
    const rt = useContext(TinaOpenUiRuntimeContext);
    const slotPrefix = useContext(OpenUiSlotPrefixContext);
    const initialTitle = safeText(props.title, 200).trim();
    if (!initialTitle) return null;
    const initialDue = safeText(props.due, 32).trim() || undefined;
    const initialPriority = typeof props.priority === "string" ? props.priority : undefined;
    const initialWorkspace = safeText(props.workspace, 120).trim() || undefined;
    const initialNotes = safeText(props.notes, 4_000).trim() || undefined;
    const slotKey = `${slotPrefix}/task:${initialTitle.slice(0, 60)}:${initialWorkspace ?? ""}:${initialDue ?? ""}`;
    return (
      <TaskDraftFormView
        initialTitle={initialTitle}
        initialDue={initialDue}
        initialPriority={initialPriority}
        initialWorkspace={initialWorkspace}
        initialNotes={initialNotes}
        defaultSlug={rt.defaultWorkspaceSlug}
        slotKey={slotKey}
        formStore={rt.formStore}
        canMutate={Boolean(rt.canMutate && !isStreaming)}
        tainted={Boolean(rt.tainted)}
        onEntityClick={rt.onEntityClick}
        onMutated={rt.onWorkspaceMutated}
      />
    );
  },
});

const RoutineDraftForm = defineComponent({
  name: "RoutineDraftForm",
  description: "Pre-filled editable scheduled routine draft requiring explicit user confirmation to create.",
  props: z.object({
    name: z.string(),
    cron: z.string(),
    prompt: z.string(),
    timezone: z.string().nullable().optional(),
  }),
  component: ({ props }) => {
    const isStreaming = useIsStreaming();
    const rt = useContext(TinaOpenUiRuntimeContext);
    const slotPrefix = useContext(OpenUiSlotPrefixContext);
    const initialName = safeText(props.name, 120).trim();
    const initialCron = safeText(props.cron, 100).trim();
    const initialPrompt = safeText(props.prompt, 2_000).trim();
    if (!initialName) return null;
    const initialTimezone = safeText(props.timezone, 64).trim() || undefined;
    const slotKey = `${slotPrefix}/routine:${initialName.slice(0, 60)}:${initialCron.slice(0, 40)}`;
    return (
      <RoutineDraftFormView
        initialName={initialName}
        initialCron={initialCron}
        initialPrompt={initialPrompt}
        initialTimezone={initialTimezone}
        slotKey={slotKey}
        formStore={rt.formStore}
        canMutate={Boolean(rt.canMutate && !isStreaming)}
        tainted={Boolean(rt.tainted)}
        onOpenRoutines={rt.onOpenView ? () => rt.onOpenView?.("routines") : undefined}
        onMutated={rt.onWorkspaceMutated}
      />
    );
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
  CompareCards.ref,
  QuoteEvidence.ref,
  ProgressList.ref,
  MultiChartBlock.ref,
  TaskChecklist.ref,
  TaskDraftForm.ref,
  RoutineDraftForm.ref,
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
  const parentPrefix = useContext(OpenUiSlotPrefixContext);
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
                <OpenUiSlotPrefixContext.Provider value={`${parentPrefix}/acc:${idx}`}>
                  {renderNode(item.children)}
                </OpenUiSlotPrefixContext.Provider>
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
  const parentPrefix = useContext(OpenUiSlotPrefixContext);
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
          key={safeIdx}
          id={`${baseId}-panel-${safeIdx}`}
          role="tabpanel"
          aria-labelledby={`${baseId}-tab-${safeIdx}`}
          className={styles.tabPanel}
        >
          <OpenUiSlotPrefixContext.Provider value={`${parentPrefix}/tab:${safeIdx}`}>
            {renderNode(active.children)}
          </OpenUiSlotPrefixContext.Provider>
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
    const rt = useContext(TinaOpenUiRuntimeContext);
    const title = safeText(props.title, 160).trim() || "Interactive View";
    const subtitle = safeText(props.subtitle, 240).trim();
    const badge = safeText(props.badge, 32).trim();
    const showToolbar =
      !isStreaming &&
      (rt.onCopyCanvas || (rt.canSave && rt.onSaveCanvas) || (!rt.isExpanded && rt.onExpandCanvas));
    const showHeader = !rt.isExpanded || Boolean(subtitle || badge || isStreaming || showToolbar);
    const copied = rt.copyCanvasState === "copied";
    const saving = rt.saveCanvasState === "saving";
    const saved = rt.saveCanvasState === "saved";
    return (
      <section className={styles.canvas} aria-label={title} data-testid="openui-canvas">
        {showHeader && (
          <header className={styles.canvasHead}>
            <div className={styles.canvasHeadText}>
              {!rt.isExpanded && <span className={styles.canvasTitle}>{title}</span>}
              {subtitle && <span className={styles.canvasSubtitle}>{subtitle}</span>}
            </div>
            <div className={styles.canvasMeta}>
              {badge && <span className={styles.badge}>{badge}</span>}
              {isStreaming && <span className={`${styles.badge} ${styles.badgeMuted}`}>Updating…</span>}
              {showToolbar && (
                <div className={styles.canvasToolbar} role="toolbar" aria-label="Canvas actions">
                  {rt.onCopyCanvas && (
                    <button
                      type="button"
                      className={`${styles.toolIconBtn} ${copied ? styles.toolIconBtnActive : ""}`}
                      aria-label="Copy canvas as Markdown"
                      title={copied ? "Copied!" : "Copy as Markdown"}
                      onClick={rt.onCopyCanvas}
                    >
                      <WebIcon name={copied ? "check" : "copy"} size={11} />
                      {copied && <span>Copied</span>}
                    </button>
                  )}
                  {rt.canSave && rt.onSaveCanvas && (
                    <button
                      type="button"
                      className={`${styles.toolIconBtn} ${saved ? styles.toolIconBtnActive : ""}`}
                      aria-label="Save canvas as note"
                      title={saving ? "Saving…" : saved ? "Saved!" : "Save as Knowledge note"}
                      disabled={saving}
                      onClick={rt.onSaveCanvas}
                    >
                      <WebIcon name={saved ? "check" : "fileText"} size={11} />
                      {saving ? <span>Saving…</span> : saved ? <span>Saved</span> : null}
                    </button>
                  )}
                  {!rt.isExpanded && rt.onExpandCanvas && (
                    <button
                      type="button"
                      className={styles.toolIconBtn}
                      aria-label="Expand interactive view"
                      title="Expand fullscreen"
                      onClick={(e) => rt.onExpandCanvas?.(e.currentTarget)}
                    >
                      <WebIcon name="maximize" size={11} />
                    </button>
                  )}
                </div>
              )}
            </div>
          </header>
        )}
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
  CompareCards,
  CompareOption,
  QuoteEvidence,
  QuoteItem,
  ProgressList,
  ProgressItem,
  MultiChartBlock,
  ChartSeries,
  TaskChecklist,
  TaskCheckItem,
  TaskDraftForm,
  RoutineDraftForm,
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
