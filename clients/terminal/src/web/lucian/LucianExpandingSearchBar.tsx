"use client";
// Lucian UX/UI Prompt #027 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#027
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import "./lucian-027.css";

/** Highlights case-insensitive search matches inside conversation titles. */
export function highlightSearchMatch(text: string, query: string): ReactNode {
  const q = query.trim();
  if (!q) return text;
  const lowerText = text.toLowerCase();
  const lowerQ = q.toLowerCase();
  const parts: ReactNode[] = [];
  let cursor = 0;
  let idx = lowerText.indexOf(lowerQ, cursor);
  let key = 0;
  while (idx !== -1) {
    if (idx > cursor) {
      parts.push(<Fragment key={key++}>{text.slice(cursor, idx)}</Fragment>);
    }
    parts.push(
      <mark key={key++} className="u027-mark">
        {text.slice(idx, idx + q.length)}
      </mark>,
    );
    cursor = idx + q.length;
    idx = lowerText.indexOf(lowerQ, cursor);
  }
  if (parts.length === 0) return text;
  if (cursor < text.length) {
    parts.push(<Fragment key={key++}>{text.slice(cursor)}</Fragment>);
  }
  return parts;
}

export function LucianExpandingSearchBar({
  value,
  onChange,
  onNewConversation,
  newLabel = "New conversation",
  placeholder = "Search chats…",
  searchAriaLabel = "Search conversations",
  inputRef,
  newButtonRef,
  onNavigateList,
}: {
  value: string;
  onChange: (next: string) => void;
  onNewConversation: () => void;
  newLabel?: string;
  placeholder?: string;
  searchAriaLabel?: string;
  inputRef?: MutableRefObject<HTMLInputElement | null>;
  newButtonRef?: MutableRefObject<HTMLButtonElement | null>;
  onNavigateList?: (direction: 1 | -1) => void;
}) {
  const [open, setOpen] = useState(() => value.length > 0);
  const localInputRef = useRef<HTMLInputElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const focusTimerRef = useRef<number | null>(null);

  const isOpen = open || value.length > 0;

  useEffect(() => {
    return () => {
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
    };
  }, []);

  const assignInputRef = (node: HTMLInputElement | null) => {
    localInputRef.current = node;
    if (inputRef) inputRef.current = node;
  };

  const openSearch = () => {
    setOpen(true);
    if (focusTimerRef.current !== null) window.clearTimeout(focusTimerRef.current);
    focusTimerRef.current = window.setTimeout(() => {
      localInputRef.current?.focus({ preventScroll: true });
    }, 120);
  };

  const closeSearch = () => {
    if (focusTimerRef.current !== null) {
      window.clearTimeout(focusTimerRef.current);
      focusTimerRef.current = null;
    }
    setOpen(false);
    if (value) onChange("");
    triggerRef.current?.focus({ preventScroll: true });
  };

  return (
    <div
      className={`ux u027 ${isOpen ? "is-open" : ""}`}
      data-testid="lucian-expanding-search"
      onKeyDown={(e) => {
        if (e.key === "Escape" && isOpen) {
          e.preventDefault();
          e.stopPropagation();
          closeSearch();
        }
      }}
    >
      <div className="u027-bar">
        <button
          ref={newButtonRef}
          type="button"
          className="u027-action tina-web-ask-new-btn"
          tabIndex={isOpen ? -1 : 0}
          aria-hidden={isOpen || undefined}
          onClick={onNewConversation}
        >
          <span className="u027-action-ic" aria-hidden="true">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </span>
          <span>{newLabel}</span>
        </button>

        <div className="u027-field">
          <button
            ref={triggerRef}
            type="button"
            className="u027-go"
            aria-label="Open chat search"
            aria-expanded={isOpen}
            aria-hidden={isOpen || undefined}
            tabIndex={isOpen ? -1 : 0}
            title="Search conversations"
            onClick={() => {
              if (isOpen) localInputRef.current?.focus({ preventScroll: true });
              else openSearch();
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <circle cx="11" cy="11" r="6.5" />
              <path d="M16 16l4.2 4.2" />
            </svg>
          </button>

          <input
            ref={assignInputRef}
            type="search"
            className="u027-in"
            aria-label={searchAriaLabel}
            aria-hidden={!isOpen || undefined}
            placeholder={placeholder}
            value={value}
            tabIndex={isOpen ? 0 : -1}
            autoComplete="off"
            onFocus={() => {
              if (!open) setOpen(true);
            }}
            onChange={(e) => {
              const next = e.target.value;
              if (next && !open) setOpen(true);
              onChange(next);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" && onNavigateList) {
                e.preventDefault();
                onNavigateList(1);
                return;
              }
              if (e.key === "ArrowUp" && onNavigateList) {
                e.preventDefault();
                onNavigateList(-1);
              }
            }}
          />

          <button
            type="button"
            className="u027-x"
            aria-label="Close chat search"
            aria-hidden={!isOpen || undefined}
            title="Close search"
            tabIndex={isOpen ? 0 : -1}
            onClick={closeSearch}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M7 7l10 10M17 7L7 17" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
}
