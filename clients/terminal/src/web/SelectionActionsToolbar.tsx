"use client";
/** SelectionActionsToolbar — Floating contextual toolbar triggered when the user highlights
 *  text inside Tina's replies (`.tina-web-agent-prose`), offering one-click Ask Tina (quote),
 *  Create task, and Copy actions. Adapted from Beautiful UI Selection Actions. */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, ListTodo, MessageSquareQuote } from "lucide-react";
import { emitWebToast } from "./lucian/webToast";
import styles from "./selectionActions.module.css";

const MIN_SELECTION_CHARS = 3;
const MAX_SELECTION_CHARS = 1200;
const TOOLBAR_HALF_W = 148;
const VIEWPORT_PAD = 12;

interface SelectionState {
  text: string;
  left: number;
  top: number;
  below: boolean;
}

function closestElement(node: Node | null): Element | null {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
}

function isEditableOrControl(el: Element | null): boolean {
  if (!el) return false;
  return Boolean(el.closest("input, textarea, select, button, [contenteditable='true']"));
}

export function formatSelectionQuote(raw: string): string {
  const cleaned = raw.replace(/\r\n/g, "\n").trim().slice(0, MAX_SELECTION_CHARS);
  return cleaned
    .split("\n")
    .map((line) => `> ${line.trimEnd()}`)
    .join("\n");
}

export function SelectionActionsToolbar({
  containerRef,
  proseSelector = ".tina-web-agent-prose",
  disabled = false,
  onAskSelection,
  onCreateTaskFromSelection,
}: {
  containerRef: RefObject<HTMLElement | null>;
  proseSelector?: string;
  disabled?: boolean;
  onAskSelection: (selectedText: string) => void;
  onCreateTaskFromSelection: (selectedText: string) => void;
}) {
  const [selection, setSelection] = useState<SelectionState | null>(null);
  const [copied, setCopied] = useState(false);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const rafRef = useRef<number | null>(null);

  const dismiss = useCallback(() => {
    setSelection(null);
    setCopied(false);
  }, []);

  const clearBrowserSelection = useCallback(() => {
    if (typeof window === "undefined") return;
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      /* ignore */
    }
  }, []);

  const syncFromSelection = useCallback(() => {
    if (typeof window === "undefined") return;
    const container = containerRef.current;
    const sel = window.getSelection();
    if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelection(null);
      setCopied(false);
      return;
    }

    const anchorEl = closestElement(sel.anchorNode);
    const focusEl = closestElement(sel.focusNode);
    if (!anchorEl || !focusEl) {
      setSelection(null);
      return;
    }
    if (isEditableOrControl(anchorEl) || isEditableOrControl(focusEl)) {
      setSelection(null);
      return;
    }
    if (!container.contains(anchorEl) || !container.contains(focusEl)) {
      setSelection(null);
      return;
    }
    const anchorProse = anchorEl.closest(proseSelector);
    const focusProse = focusEl.closest(proseSelector);
    if (!anchorProse || !focusProse) {
      setSelection(null);
      return;
    }

    const rawText = sel.toString().replace(/\s+\n/g, "\n").trim();
    if (rawText.length < MIN_SELECTION_CHARS) {
      setSelection(null);
      return;
    }

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      setSelection(null);
      return;
    }

    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 768;
    const centerX = rect.left + rect.width / 2;
    const clampedLeft = Math.max(
      VIEWPORT_PAD + TOOLBAR_HALF_W,
      Math.min(vw - VIEWPORT_PAD - TOOLBAR_HALF_W, centerX),
    );
    const below = rect.top < 56;
    const top = below
      ? Math.min(vh - 48, rect.bottom + 8)
      : Math.max(VIEWPORT_PAD, rect.top - 44);

    setCopied(false);
    setSelection({
      text: rawText.slice(0, MAX_SELECTION_CHARS),
      left: clampedLeft,
      top,
      below,
    });
  }, [containerRef, proseSelector]);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const scheduleSync = () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = null;
        syncFromSelection();
      });
    };

    const onPointerDown = (e: MouseEvent) => {
      if (toolbarRef.current?.contains(e.target as Node)) return;
      setSelection(null);
      setCopied(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSelection(null);
        setCopied(false);
        return;
      }
      if (e.shiftKey) scheduleSync();
    };

    const container = containerRef.current;
    document.addEventListener("selectionchange", scheduleSync);
    document.addEventListener("mouseup", scheduleSync);
    document.addEventListener("keyup", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    container?.addEventListener("scroll", dismiss, { passive: true });
    window.addEventListener("resize", dismiss);

    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
      document.removeEventListener("selectionchange", scheduleSync);
      document.removeEventListener("mouseup", scheduleSync);
      document.removeEventListener("keyup", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
      container?.removeEventListener("scroll", dismiss);
      window.removeEventListener("resize", dismiss);
    };
  }, [containerRef, dismiss, syncFromSelection]);

  if (!selection) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(selection.text);
      setCopied(true);
      emitWebToast("Copied selection");
      window.setTimeout(() => {
        clearBrowserSelection();
        dismiss();
      }, 280);
    } catch {
      emitWebToast({ message: "Copy unavailable", tone: "error" });
    }
  };

  const handleAsk = () => {
    const text = selection.text;
    clearBrowserSelection();
    dismiss();
    onAskSelection(text);
  };

  const handleCreateTask = () => {
    const text = selection.text;
    clearBrowserSelection();
    dismiss();
    onCreateTaskFromSelection(text);
  };

  const node = (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label="Selection actions"
      data-testid="selection-actions-toolbar"
      className={`${styles.toolbar} ${selection.below ? styles.toolbarBelow : ""}`}
      style={{ left: `${selection.left}px`, top: `${selection.top}px` }}
      onMouseDown={(e) => e.preventDefault()}
    >
      <button
        type="button"
        className={`${styles.btn} ${styles.btnPrimary}`}
        disabled={disabled}
        onClick={handleAsk}
      >
        <MessageSquareQuote size={13} strokeWidth={1.75} aria-hidden="true" />
        <span>Ask Tina</span>
      </button>
      <span className={styles.divider} aria-hidden="true" />
      <button
        type="button"
        className={styles.btn}
        disabled={disabled}
        onClick={handleCreateTask}
      >
        <ListTodo size={13} strokeWidth={1.75} aria-hidden="true" />
        <span>Create task</span>
      </button>
      <span className={styles.divider} aria-hidden="true" />
      <button
        type="button"
        className={styles.btn}
        onClick={() => void handleCopy()}
      >
        {copied ? (
          <Check size={13} strokeWidth={1.85} aria-hidden="true" />
        ) : (
          <Copy size={13} strokeWidth={1.7} aria-hidden="true" />
        )}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(node, document.body) : node;
}
