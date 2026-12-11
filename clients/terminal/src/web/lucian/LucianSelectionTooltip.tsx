"use client";
// Lucian UX/UI Prompt #220 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#220
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { emitWebToast } from "./webToast";
import "./lucian-220.css";

interface SelectionState {
  text: string;
  x: number;
  y: number;
  below?: boolean;
  segmentKey?: string;
}

export function LucianSelectionTooltip({
  containerRef,
  onAskQuote,
  onCreateTask,
  onToggleHighlight,
}: {
  containerRef: RefObject<HTMLElement | null>;
  onAskQuote?: (quote: string) => void;
  onCreateTask?: (quote: string) => void;
  onToggleHighlight?: (segmentKey: string) => boolean | void;
}) {
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [copied, setCopied] = useState(false);
  const [portalHost, setPortalHost] = useState<HTMLElement | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const hideTimerRef = useRef<number | null>(null);
  const inspectTimerRef = useRef<number | null>(null);
  const selectionSeqRef = useRef(0);
  const pointerInsideTipRef = useRef(false);

  useEffect(() => {
    setPortalHost(document.body);
  }, []);

  const cancelPendingTimers = useCallback(() => {
    if (hideTimerRef.current !== null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
    if (inspectTimerRef.current !== null) {
      window.clearTimeout(inspectTimerRef.current);
      inspectTimerRef.current = null;
    }
  }, []);

  const clearSelection = useCallback(() => {
    cancelPendingTimers();
    selectionSeqRef.current += 1;
    setSelection(null);
    setCopied(false);
  }, [cancelPendingTimers]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const inspectSelection = () => {
      cancelPendingTimers();
      const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        clearSelection();
        return;
      }
      const anchor = sel.anchorNode;
      const focus = sel.focusNode;
      if (!anchor || !focus || !container.contains(anchor) || !container.contains(focus)) {
        clearSelection();
        return;
      }
      const anchorEl = anchor.nodeType === 1 ? (anchor as HTMLElement) : anchor.parentElement;
      const focusEl = focus.nodeType === 1 ? (focus as HTMLElement) : focus.parentElement;
      if (
        anchorEl?.closest?.("input, textarea, select, [contenteditable='true']") ||
        focusEl?.closest?.("input, textarea, select, [contenteditable='true']")
      ) {
        clearSelection();
        return;
      }
      const text = sel.toString().replace(/\s+/g, " ").trim();
      if (text.length < 3) {
        clearSelection();
        return;
      }
      const range = sel.getRangeAt(0);
      const rawRects = typeof range.getClientRects === "function" ? Array.from(range.getClientRects()) : [];
      const validRects = rawRects.filter((r) => r.width > 0 || r.height > 0);
      const fallbackRect = range.getBoundingClientRect();
      const firstRect = validRects[0] ?? fallbackRect;
      const lastRect = validRects[validRects.length - 1] ?? fallbackRect;
      if (!firstRect || (firstRect.width === 0 && firstRect.height === 0)) return;

      const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
      const vh = typeof window !== "undefined" ? window.innerHeight : 768;
      const containerTop =
        typeof container.getBoundingClientRect === "function" ? container.getBoundingClientRect().top : 0;
      const minAboveY = Math.max(54, containerTop + 48);
      const below = firstRect.top < minAboveY;
      const anchorRect = below ? lastRect : firstRect;
      const x = Math.max(96, Math.min(vw - 96, anchorRect.left + anchorRect.width / 2));
      const y = below
        ? Math.min(Math.max(48, vh - 48), Math.max(containerTop + 8, anchorRect.bottom + 8))
        : firstRect.top;
      const row = anchorEl?.closest?.("[data-quote-key]") as HTMLElement | null;
      selectionSeqRef.current += 1;
      setCopied(false);
      setSelection({ text, x, y, below, segmentKey: row?.dataset.quoteKey });
    };

    const isInteractingWithTip = () =>
      pointerInsideTipRef.current ||
      Boolean(
        tipRef.current &&
          typeof document !== "undefined" &&
          document.activeElement &&
          tipRef.current.contains(document.activeElement),
      );

    const onMouseDown = (e: MouseEvent) => {
      if (tipRef.current?.contains(e.target as Node)) return;
      clearSelection();
    };
    const onDocumentMouseUp = (e: MouseEvent) => {
      if (tipRef.current?.contains(e.target as Node)) return;
      inspectSelection();
    };
    const onDocumentKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Escape") return;
      if (tipRef.current?.contains(e.target as Node)) return;
      if (e.shiftKey || e.key === "Shift" || e.key === "a" || e.key === "A") {
        inspectSelection();
      }
    };
    const onSelectionChange = () => {
      if (isInteractingWithTip()) return;
      const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        clearSelection();
        return;
      }
      // Support touch selection handles and keyboard selection changes that don't emit mouseup.
      if (inspectTimerRef.current !== null) window.clearTimeout(inspectTimerRef.current);
      inspectTimerRef.current = window.setTimeout(() => {
        inspectTimerRef.current = null;
        if (!isInteractingWithTip()) inspectSelection();
      }, 120);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") clearSelection();
    };
    const onScrollOrResize = () => {
      if (!isInteractingWithTip()) clearSelection();
    };
    const resetTipPointer = () => {
      pointerInsideTipRef.current = false;
    };

    document.addEventListener("mouseup", onDocumentMouseUp);
    document.addEventListener("keyup", onDocumentKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    container.addEventListener("keyup", inspectSelection);
    window.addEventListener("scroll", onScrollOrResize, { passive: true, capture: true });
    window.addEventListener("resize", onScrollOrResize, { passive: true });
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerup", resetTipPointer);
    window.addEventListener("pointercancel", resetTipPointer);
    window.addEventListener("touchend", resetTipPointer);

    return () => {
      document.removeEventListener("mouseup", onDocumentMouseUp);
      document.removeEventListener("keyup", onDocumentKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      container.removeEventListener("keyup", inspectSelection);
      window.removeEventListener("scroll", onScrollOrResize, true);
      window.removeEventListener("resize", onScrollOrResize);
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerup", resetTipPointer);
      window.removeEventListener("pointercancel", resetTipPointer);
      window.removeEventListener("touchend", resetTipPointer);
      cancelPendingTimers();
    };
  }, [containerRef, clearSelection, cancelPendingTimers]);

  const handleCopy = async () => {
    if (!selection) return;
    const seq = selectionSeqRef.current;
    const textToCopy = selection.text;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(textToCopy);
      if (selectionSeqRef.current !== seq) return;
      setCopied(true);
      emitWebToast("Copied to clipboard");
      if (hideTimerRef.current !== null) window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = window.setTimeout(() => {
        hideTimerRef.current = null;
        if (selectionSeqRef.current === seq) clearSelection();
      }, 650);
    } catch {
      if (selectionSeqRef.current !== seq) return;
      emitWebToast({ message: "Could not copy quote to clipboard.", tone: "error" });
    }
  };

  const handleAsk = () => {
    if (!selection || !onAskQuote) return;
    const quote = selection.text.slice(0, 420);
    pointerInsideTipRef.current = false;
    onAskQuote(quote);
    window.getSelection?.()?.removeAllRanges();
    clearSelection();
  };

  const handleCreateTask = () => {
    if (!selection || !onCreateTask) return;
    const quote = selection.text.slice(0, 240);
    pointerInsideTipRef.current = false;
    onCreateTask(quote);
    window.getSelection?.()?.removeAllRanges();
    clearSelection();
  };

  const handleHighlight = () => {
    if (!selection?.segmentKey || !onToggleHighlight) return;
    pointerInsideTipRef.current = false;
    const result = onToggleHighlight(selection.segmentKey);
    emitWebToast({
      message: result === false ? "Highlight removed" : "Quote highlighted",
      tone: "info",
    });
    window.getSelection?.()?.removeAllRanges();
    clearSelection();
  };

  const tooltipNode = (
    <div
      ref={tipRef}
      className={`ux u220-tip ${selection ? "is-on" : ""} ${selection?.below ? "is-below" : ""}`}
      role={selection ? "toolbar" : undefined}
      aria-label={selection ? "Quote tools" : undefined}
      aria-hidden={!selection || undefined}
      hidden={!selection}
      data-testid="lucian-selection-tooltip"
      style={
        selection
          ? { left: `${selection.x.toFixed(0)}px`, top: `${selection.y.toFixed(0)}px` }
          : undefined
      }
      onMouseDown={(e) => {
        pointerInsideTipRef.current = true;
        e.preventDefault();
      }}
      onPointerDown={() => {
        pointerInsideTipRef.current = true;
      }}
      onTouchStart={() => {
        pointerInsideTipRef.current = true;
      }}
    >
      {selection && (
        <>
          {onAskQuote && (
            <button
              type="button"
              className="u220-ask"
              aria-label="Ask Tina about selection"
              title="Ask Tina about this quote"
              onClick={handleAsk}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path
                  d="M12 2c.7 4.7 4.5 8.5 9.2 9.2-4.7.7-8.5 4.5-9.2 9.2-.7-4.7-4.5-8.5-9.2-9.2C7.5 10.5 11.3 6.7 12 2Z"
                  fill="currentColor"
                />
              </svg>
              <span>Ask Tina</span>
            </button>
          )}

          {onCreateTask && (
            <button
              type="button"
              className="u220-task"
              aria-label="Add selection as action item"
              title="Turn selected text into an action item"
              onClick={handleCreateTask}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M8 3.2v9.6M3.2 8h9.6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              </svg>
              <span>Action Item</span>
            </button>
          )}

          {onToggleHighlight && selection.segmentKey && (
            <button
              type="button"
              className="u220-hl"
              aria-label="Highlight selection"
              title="Highlight quote"
              onClick={handleHighlight}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true">
                <path d="M9.5 2.5l4 4-6 6H3.5v-4z" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
                <path d="M2 14.5h12" stroke="#FDE047" strokeWidth="2" strokeLinecap="round" />
              </svg>
            </button>
          )}

          <button
            type="button"
            className={`u220-cp ${copied ? "is-ok" : ""}`}
            aria-label="Copy quote"
            title="Copy quote"
            onClick={() => void handleCopy()}
          >
            <svg className="u220-cpi" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="5" y="5" width="8.5" height="8.5" rx="2" fill="none" stroke="currentColor" strokeWidth="1.6" />
              <path d="M10.5 3.2V3a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5" fill="none" stroke="currentColor" strokeWidth="1.6" />
            </svg>
            <svg className="u220-ok" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M3 8.5l3.2 3.2L13 5" fill="none" stroke="#4ADE80" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </button>
        </>
      )}
    </div>
  );

  return portalHost ? createPortal(tooltipNode, portalHost) : null;
}
