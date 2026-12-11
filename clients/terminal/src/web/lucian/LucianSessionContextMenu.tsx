"use client";
// Lucian UX/UI Prompt #038 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#038
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import "./lucian-038.css";

export interface SessionContextMenuTarget {
  sessionId: string;
  title: string;
  x: number;
  y: number;
  viaKeyboard: boolean;
  returnFocusEl: HTMLElement | null;
}

const MENU_WIDTH = 200;

export function LucianSessionContextMenu({
  target,
  portalRoot,
  onClose,
  onOpen,
  onCopyLink,
  onCopyTitle,
  onDelete,
}: {
  target: SessionContextMenuTarget | null;
  portalRoot?: HTMLElement | null;
  onClose: (refocus: boolean) => void;
  onOpen: (sessionId: string) => void;
  onCopyLink: (sessionId: string) => void;
  onCopyTitle: (title: string) => void;
  onDelete: (sessionId: string, title: string, viaKeyboard: boolean) => void;
}) {
  const menuRef = useRef<HTMLDivElement | null>(null);
  const panel0Ref = useRef<HTMLUListElement | null>(null);
  const panel1Ref = useRef<HTMLUListElement | null>(null);
  const shareBtnRef = useRef<HTMLButtonElement | null>(null);
  const backBtnRef = useRef<HTMLButtonElement | null>(null);
  const subFocusTimerRef = useRef<number | null>(null);

  const [subOpen, setSubOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; origin: string }>({
    left: 0,
    top: 0,
    origin: "left top",
  });

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onDeleteRef = useRef(onDelete);
  onDeleteRef.current = onDelete;

  const isOpen = target !== null;

  useEffect(() => {
    setSubOpen(false);
    if (subFocusTimerRef.current !== null) {
      window.clearTimeout(subFocusTimerRef.current);
      subFocusTimerRef.current = null;
    }
  }, [target]);

  useEffect(() => {
    return () => {
      if (subFocusTimerRef.current !== null) {
        window.clearTimeout(subFocusTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const activePanel = subOpen ? panel1Ref.current : panel0Ref.current;
    if (!menu || !activePanel) return;
    const h = activePanel.offsetHeight;
    if (h > 0) {
      menu.style.setProperty("--mh", `${h + 12}px`);
    } else {
      menu.style.removeProperty("--mh");
    }
  }, [target, subOpen]);

  useLayoutEffect(() => {
    if (!target) return;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
    const vh = typeof window !== "undefined" ? window.innerHeight : 768;
    const estimatedHeight = (panel0Ref.current?.offsetHeight || 168) + 12;
    const left =
      target.x + MENU_WIDTH > vw - 8
        ? Math.max(8, target.x - MENU_WIDTH)
        : Math.max(8, target.x);
    const top =
      target.y + estimatedHeight > vh - 8
        ? Math.max(8, target.y - estimatedHeight)
        : Math.max(8, target.y);
    const origin = `${left < target.x ? "right" : "left"} ${top < target.y ? "bottom" : "top"}`;
    setPos({ left, top, origin });
  }, [target]);

  useEffect(() => {
    if (!target) return;
    let focusTimer: number | null = null;
    if (target.viaKeyboard) {
      focusTimer = window.setTimeout(() => {
        const first = panel0Ref.current?.querySelector<HTMLButtonElement>(".u038-mi");
        first?.focus({ preventScroll: true });
      }, 30);
    }

    const onPointerDown = (e: PointerEvent) => {
      const node = e.target as Node | null;
      if (!node) return;
      if (menuRef.current?.contains(node)) return;
      // Let the trigger button toggle-close cleanly via its own click handler.
      if (target.returnFocusEl?.contains(node)) return;
      onCloseRef.current(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current(true);
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        onCloseRef.current(true);
        return;
      }
      if ((e.key === "Backspace" || e.key === "Delete") && menuRef.current?.contains(e.target as Node | null)) {
        e.preventDefault();
        const { sessionId, title } = target;
        onCloseRef.current(false);
        onDeleteRef.current(sessionId, title, true);
      }
    };
    const onViewportChange = () => onCloseRef.current(false);

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);

    return () => {
      if (focusTimer !== null) window.clearTimeout(focusTimer);
      if (subFocusTimerRef.current !== null) {
        window.clearTimeout(subFocusTimerRef.current);
        subFocusTimerRef.current = null;
      }
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [target]);

  const toggleSub = (open: boolean, focusTarget: boolean) => {
    setSubOpen(open);
    if (subFocusTimerRef.current !== null) {
      window.clearTimeout(subFocusTimerRef.current);
      subFocusTimerRef.current = null;
    }
    if (focusTarget) {
      subFocusTimerRef.current = window.setTimeout(() => {
        subFocusTimerRef.current = null;
        (open ? backBtnRef.current : shareBtnRef.current)?.focus({ preventScroll: true });
      }, 60);
    }
  };

  const handlePanelKeyDown = (panelIdx: 0 | 1, e: React.KeyboardEvent<HTMLButtonElement>) => {
    const panel = panelIdx === 0 ? panel0Ref.current : panel1Ref.current;
    if (!panel) return;
    const buttons = Array.from(panel.querySelectorAll<HTMLButtonElement>(".u038-mi"));
    const curIdx = buttons.indexOf(e.currentTarget);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const delta = e.key === "ArrowDown" ? 1 : -1;
      const next = buttons[(curIdx + delta + buttons.length) % buttons.length];
      next?.focus({ preventScroll: true });
      return;
    }
    if (e.key === "Home") {
      e.preventDefault();
      buttons[0]?.focus({ preventScroll: true });
      return;
    }
    if (e.key === "End") {
      e.preventDefault();
      buttons[buttons.length - 1]?.focus({ preventScroll: true });
      return;
    }
    if (e.key === "ArrowRight" && panelIdx === 0 && e.currentTarget === shareBtnRef.current) {
      e.preventDefault();
      toggleSub(true, true);
      return;
    }
    if (e.key === "ArrowLeft" && panelIdx === 1) {
      e.preventDefault();
      toggleSub(false, true);
    }
  };

  if (typeof document === "undefined") return null;

  const host =
    portalRoot ??
    (document.querySelector(".tina-web") as HTMLElement | null) ??
    document.body;

  return createPortal(
    <div
      ref={menuRef}
      className={`ux u038-menu ${isOpen ? "is-open" : ""} ${subOpen ? "is-sub" : ""}`}
      role="menu"
      aria-label={target ? `Conversation actions for ${target.title}` : "Conversation actions"}
      aria-hidden={isOpen ? undefined : true}
      inert={!isOpen}
      data-testid="lucian-session-context-menu"
      style={{
        left: `${pos.left}px`,
        top: `${pos.top}px`,
        transformOrigin: pos.origin,
      }}
    >
      <div className="u038-track">
        <ul ref={panel0Ref} className="u038-p" role="none" aria-hidden={subOpen || undefined}>
          <li role="none">
            <button
              type="button"
              className="u038-mi"
              role="menuitem"
              tabIndex={isOpen && !subOpen ? 0 : -1}
              onKeyDown={(e) => handlePanelKeyDown(0, e)}
              onClick={() => {
                if (!target) return;
                const sid = target.sessionId;
                onClose(false);
                onOpen(sid);
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M14 4h6v6M20 4l-8 8M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
              </svg>
              <span>Open</span>
              <kbd>↵</kbd>
            </button>
          </li>

          <li role="none">
            <button
              ref={shareBtnRef}
              type="button"
              className="u038-mi u038-has"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={subOpen}
              tabIndex={isOpen && !subOpen ? 0 : -1}
              onKeyDown={(e) => handlePanelKeyDown(0, e)}
              onClick={() => toggleSub(true, true)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="18" cy="5.5" r="2.5" />
                <circle cx="6" cy="12" r="2.5" />
                <circle cx="18" cy="18.5" r="2.5" />
                <path d="M8.2 10.8l7.6-4.1M8.2 13.2l7.6 4.1" />
              </svg>
              <span>Share</span>
              <svg className="u038-ar" viewBox="0 0 14 14" aria-hidden="true">
                <path d="M5 3l4 4-4 4" />
              </svg>
            </button>
          </li>

          <li className="u038-sep" role="separator" />

          <li role="none">
            <button
              type="button"
              className="u038-mi danger"
              role="menuitem"
              data-del=""
              tabIndex={isOpen && !subOpen ? 0 : -1}
              onKeyDown={(e) => handlePanelKeyDown(0, e)}
              onClick={(e) => {
                if (!target) return;
                const { sessionId, title } = target;
                onClose(false);
                onDelete(sessionId, title, e.detail === 0);
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M4.5 7h15M9.5 7V4.8h5V7M7 7l.8 12.2h8.4L17 7" />
              </svg>
              <span>Delete</span>
              <kbd>⌫</kbd>
            </button>
          </li>
        </ul>

        <ul ref={panel1Ref} className="u038-p" role="none" aria-hidden={!subOpen || undefined}>
          <li role="none">
            <button
              ref={backBtnRef}
              type="button"
              className="u038-mi u038-back"
              role="menuitem"
              aria-label="Back from Share"
              tabIndex={isOpen && subOpen ? 0 : -1}
              onKeyDown={(e) => handlePanelKeyDown(1, e)}
              onClick={() => toggleSub(false, true)}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M14.5 6L8.5 12l6 6" />
              </svg>
              <span>Share</span>
            </button>
          </li>

          <li className="u038-sep" role="separator" />

          <li role="none">
            <button
              type="button"
              className="u038-mi"
              role="menuitem"
              tabIndex={isOpen && subOpen ? 0 : -1}
              onKeyDown={(e) => handlePanelKeyDown(1, e)}
              onClick={() => {
                if (!target) return;
                const sid = target.sessionId;
                onClose(true);
                onCopyLink(sid);
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
              </svg>
              <span>Copy link</span>
            </button>
          </li>

          <li role="none">
            <button
              type="button"
              className="u038-mi"
              role="menuitem"
              tabIndex={isOpen && subOpen ? 0 : -1}
              onKeyDown={(e) => handlePanelKeyDown(1, e)}
              onClick={() => {
                if (!target) return;
                const title = target.title;
                onClose(true);
                onCopyTitle(title);
              }}
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <rect x="8" y="8" width="12" height="12" rx="2.5" />
                <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
              </svg>
              <span>Copy title</span>
            </button>
          </li>
        </ul>
      </div>
    </div>,
    host,
  );
}
