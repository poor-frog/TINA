"use client";
/** ContextUsageMeter — Compact circular token-usage ring + viewport-clamped portal breakdown popover
 *  for the Ask Tina composer bar (adapted from shadcn.io/ai Context). */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usesSeparateCacheAccounting, type ChatUsage } from "../surfaces/chatMeta";
import styles from "./ContextUsageMeter.module.css";

export function resolveContextWindow(model?: string): number {
  const m = (model || "").toLowerCase();
  if (!m) return 200_000;
  if (m.includes("1m") || m.includes("gemini-2.") || m.includes("gemini-1.5") || m.includes("gemini-3")) {
    return 1_000_000;
  }
  if (m.includes("gpt-4.1")) return 1_000_000;
  if (m.includes("gpt-5")) return 400_000;
  if (m.includes("claude")) return 200_000;
  if (/\bo[134](?:-|$)/.test(m)) return 200_000;
  if (m.includes("gpt-4o") || m.includes("deepseek") || m.includes("qwen") || m.includes("llama") || m.includes("nova")) {
    return 128_000;
  }
  return 200_000;
}

export function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${m >= 10 ? Math.round(m) : m.toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (tokens >= 1_000) {
    const k = tokens / 1_000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(tokens));
}

export interface ContextMetrics {
  usedTokens: number;
  maxTokens: number;
  ratio: number;
  percentLabel: string;
  tone: "normal" | "warn" | "danger";
}

export function computeContextMetrics(
  usage: ChatUsage | undefined,
  model?: string,
  provider?: string,
): ContextMetrics | null {
  if (!usage) return null;
  const maxTokens = resolveContextWindow(model);
  let usedTokens = usage.context_tokens ?? 0;
  if (usedTokens <= 0) {
    const inTok = usage.input_tokens ?? 0;
    const outTok = usage.output_tokens ?? 0;
    const cachedTok = usage.cached_tokens ?? 0;
    const cacheWriteTok = usage.cache_write_tokens ?? 0;
    const thinkingTok = usage.thinking_tokens ?? 0;
    const separateCache = usesSeparateCacheAccounting(model, provider);
    const isGemini = (provider || "").toLowerCase().includes("gemini") || (model || "").toLowerCase().includes("gemini");
    usedTokens = inTok + outTok + (separateCache ? cachedTok + cacheWriteTok : 0) + (isGemini ? thinkingTok : 0);
  }
  if (usedTokens <= 0) return null;
  const ratio = Math.min(1, Math.max(0, usedTokens / maxTokens));
  const rawPct = (usedTokens / maxTokens) * 100;
  const percentLabel = rawPct > 0 && rawPct < 1 ? "<1%" : `${Math.min(100, Math.round(rawPct))}%`;
  const tone: ContextMetrics["tone"] = rawPct >= 90 ? "danger" : rawPct >= 70 ? "warn" : "normal";
  return { usedTokens, maxTokens, ratio, percentLabel, tone };
}

function shortModelLabel(model?: string): string {
  if (!model) return "";
  const cleaned = model
    .replace(/^(?:us|eu|ap|global)\./i, "")
    .replace(/^(?:anthropic|amazon|meta|openai|google)\./i, "")
    .replace(/-v\d+:\d+$/, "");
  return cleaned.length > 26 ? `${cleaned.slice(0, 25)}…` : cleaned;
}

const RING_R = 5.6;
const RING_C = 2 * Math.PI * RING_R;
const POP_W = 252;
const POP_EST_H = 220;
const VIEWPORT_PAD = 12;

export function ContextUsageMeter({
  usage,
  model,
  provider,
  sessionTotalTokens,
  onStartFresh,
}: {
  usage?: ChatUsage;
  model?: string;
  provider?: string;
  sessionTotalTokens?: number;
  onStartFresh?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ left: number; top: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const popId = useId();

  const metrics = useMemo(() => computeContextMetrics(usage, model, provider), [usage, model, provider]);

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const updateCoords = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger || typeof window === "undefined") return;
    const rect = trigger.getBoundingClientRect();
    const popW = popRef.current?.offsetWidth || Math.min(POP_W, window.innerWidth - VIEWPORT_PAD * 2);
    const popH = popRef.current?.offsetHeight || POP_EST_H;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = rect.right - popW;
    left = Math.max(VIEWPORT_PAD, Math.min(vw - popW - VIEWPORT_PAD, left));
    const openAbove = rect.top >= popH + 16 || vh - rect.bottom < popH + 16;
    let top = openAbove ? rect.top - popH - 10 : rect.bottom + 10;
    top = Math.max(VIEWPORT_PAD, Math.min(vh - popH - VIEWPORT_PAD, top));
    setCoords({ left, top });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    updateCoords();
  }, [open, updateCoords]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (wrapRef.current?.contains(target) || popRef.current?.contains(target)) return;
      closePopover(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closePopover(true);
      }
    };
    const onViewportChange = () => updateCoords();
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [open, closePopover, updateCoords]);

  const handleFocusLeave = (related: EventTarget | null) => {
    const nextNode = related as Node | null;
    if (wrapRef.current?.contains(nextNode) || popRef.current?.contains(nextNode)) return;
    closePopover(false);
  };

  if (!metrics || !usage) return null;

  const toneClass =
    metrics.tone === "danger" ? styles.toneDanger : metrics.tone === "warn" ? styles.toneWarn : "";
  const showPercentLabel = metrics.ratio >= 0.1;
  const dashOffset = RING_C * (1 - Math.max(0.03, metrics.ratio));
  const modelDisplay = shortModelLabel(model);

  const popoverNode = open ? (
    <div
      ref={popRef}
      id={popId}
      role="dialog"
      aria-label="Context window usage"
      className={`${styles.popover} ${toneClass}`}
      style={
        coords
          ? { left: `${coords.left}px`, top: `${coords.top}px` }
          : { left: `${VIEWPORT_PAD}px`, top: `${VIEWPORT_PAD}px` }
      }
      onBlur={(e) => handleFocusLeave(e.relatedTarget)}
    >
      <div className={styles.popHead}>
        <span className={styles.popTitle}>Context window</span>
        <span className={styles.popPct}>{metrics.percentLabel}</span>
      </div>
      <div className={styles.barTrack} aria-hidden="true">
        <div
          className={styles.barFill}
          style={{ transform: `translateX(${Math.max(2, Math.round(metrics.ratio * 100)) - 100}%)` }}
        />
      </div>
      <div className={styles.capacity}>
        {formatCompactTokens(metrics.usedTokens)} / {formatCompactTokens(metrics.maxTokens)} tokens
      </div>

      <div className={styles.rows}>
        {typeof usage.input_tokens === "number" && usage.input_tokens > 0 && (
          <div className={styles.row}>
            <span className={styles.rowLabel}>Input</span>
            <span className={styles.rowVal}>{usage.input_tokens.toLocaleString()}</span>
          </div>
        )}
        {typeof usage.cached_tokens === "number" && usage.cached_tokens > 0 && (
          <div className={styles.row}>
            <span className={styles.rowLabel}>
              <span>Cached</span>
              <span className={styles.cachePill}>hit</span>
            </span>
            <span className={styles.rowVal}>{usage.cached_tokens.toLocaleString()}</span>
          </div>
        )}
        {typeof usage.cache_write_tokens === "number" && usage.cache_write_tokens > 0 && (
          <div className={styles.row}>
            <span className={styles.rowLabel}>Cache write</span>
            <span className={styles.rowVal}>{usage.cache_write_tokens.toLocaleString()}</span>
          </div>
        )}
        {typeof usage.thinking_tokens === "number" && usage.thinking_tokens > 0 && (
          <div className={styles.row}>
            <span className={styles.rowLabel}>Reasoning</span>
            <span className={styles.rowVal}>{usage.thinking_tokens.toLocaleString()}</span>
          </div>
        )}
        {typeof usage.output_tokens === "number" && usage.output_tokens > 0 && (
          <div className={styles.row}>
            <span className={styles.rowLabel}>Output</span>
            <span className={styles.rowVal}>{usage.output_tokens.toLocaleString()}</span>
          </div>
        )}
        {typeof sessionTotalTokens === "number" && sessionTotalTokens > metrics.usedTokens && (
          <div className={styles.row}>
            <span className={styles.rowLabel}>Session total</span>
            <span className={styles.rowVal}>{formatCompactTokens(sessionTotalTokens)}</span>
          </div>
        )}
      </div>

      {(modelDisplay || (metrics.ratio >= 0.75 && onStartFresh)) && (
        <div className={styles.footer}>
          <span className={styles.modelName} title={model || undefined}>
            {modelDisplay || "Active model"}
          </span>
          {metrics.ratio >= 0.75 && onStartFresh && (
            <button
              type="button"
              className={styles.freshBtn}
              onClick={() => {
                closePopover(false);
                onStartFresh();
              }}
            >
              New chat
            </button>
          )}
        </div>
      )}
    </div>
  ) : null;

  return (
    <div
      ref={wrapRef}
      className={`${styles.wrap} ${toneClass}`}
      data-testid="context-usage-meter"
      onBlur={(e) => handleFocusLeave(e.relatedTarget)}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`${styles.trigger} ${!showPercentLabel ? styles.triggerCompact : ""} ${toneClass}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? popId : undefined}
        aria-label={`Context usage ${metrics.percentLabel} (${formatCompactTokens(metrics.usedTokens)} of ${formatCompactTokens(metrics.maxTokens)} tokens)`}
        title={`Context: ${metrics.percentLabel} · ${formatCompactTokens(metrics.usedTokens)} / ${formatCompactTokens(metrics.maxTokens)} tokens`}
        onClick={() => setOpen((v) => !v)}
      >
        <svg className={styles.ring} viewBox="0 0 16 16" aria-hidden="true">
          <circle className={styles.ringTrack} cx="8" cy="8" r={RING_R} />
          <circle
            className={styles.ringFill}
            cx="8"
            cy="8"
            r={RING_R}
            strokeDasharray={RING_C.toFixed(2)}
            strokeDashoffset={dashOffset.toFixed(2)}
          />
        </svg>
        {showPercentLabel && <span className={styles.triggerPct}>{metrics.percentLabel}</span>}
      </button>

      {popoverNode && (typeof document !== "undefined" ? createPortal(popoverNode, document.body) : popoverNode)}
    </div>
  );
}
