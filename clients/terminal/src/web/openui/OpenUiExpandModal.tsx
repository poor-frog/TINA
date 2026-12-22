"use client";
/** OpenUiExpandModal — Accessible fullscreen portal overlay so wide Tables, CompareCards,
 *  and MultiChartBlocks remain readable even when generated inside a 340px side rail.
 *  Portals inside `.tina-web` so dark/light `--tw-*` theme tokens remain inherited. */
import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { WebIcon } from "../Icons";
import styles from "./openui.module.css";

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

let activeModalScrollLocks = 0;
let savedBodyOverflow = "";

export function OpenUiExpandModal({
  open,
  title,
  onClose,
  returnFocusTo,
  children,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  returnFocusTo?: HTMLElement | null;
  children: ReactNode;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const returnFocusToRef = useRef(returnFocusTo);
  returnFocusToRef.current = returnFocusTo;

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    if (activeModalScrollLocks === 0) {
      savedBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    activeModalScrollLocks += 1;
    closeBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      // Allow portaled OpenUI overlays (Popover, Select) to handle Escape and Tab themselves.
      const targetEl = e.target instanceof Element ? e.target : null;
      const activeEl = document.activeElement instanceof Element ? document.activeElement : null;
      if (
        targetEl?.closest("[data-openui-overlay-root]") ||
        activeEl?.closest("[data-openui-overlay-root]")
      ) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === "Tab") {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
          (el) => el.tabIndex !== -1 && !el.hasAttribute("disabled"),
        );
        if (focusables.length === 0) {
          e.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (e.shiftKey) {
          if (!active || active === first || !dialog.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !dialog.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      activeModalScrollLocks = Math.max(0, activeModalScrollLocks - 1);
      if (activeModalScrollLocks === 0) {
        document.body.style.overflow = savedBodyOverflow;
      }
      window.removeEventListener("keydown", onKeyDown, true);
      const trigger = returnFocusToRef.current;
      if (trigger && trigger.isConnected && typeof trigger.focus === "function") {
        trigger.focus();
      }
    };
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  const portalRoot =
    (returnFocusTo?.closest(".tina-web") as HTMLElement | null) ??
    (document.querySelector(".tina-web") as HTMLElement | null) ??
    document.body;

  return createPortal(
    <div
      className={styles.modalBackdrop}
      role="presentation"
      data-testid="openui-expand-backdrop"
      onMouseDown={(e) => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (startedOnBackdrop && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={styles.modalDialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="openui-expand-modal"
      >
        <div className={styles.modalTopBar}>
          <span id={titleId} className={styles.modalTitle}>
            {title || "Interactive View"}
          </span>
          <button
            ref={closeBtnRef}
            type="button"
            className={styles.toolIconBtn}
            aria-label="Close expanded view"
            onClick={onClose}
          >
            <WebIcon name="close" size={13} />
            <span>Close</span>
          </button>
        </div>
        <div className={styles.modalContent}>{children}</div>
      </div>
    </div>,
    portalRoot,
  );
}
