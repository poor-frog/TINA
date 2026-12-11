"use client";
// Lucian UX/UI Prompt #128 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#128
import { useEffect, useMemo, useRef, useState } from "react";
import "./lucian-128.css";

export interface FindMatchRange {
  start: number;
  end: number;
}

export interface LucianFindReplaceBarProps {
  text: string;
  initialQuery?: string;
  /** Increment to refocus & select the Find input when already open (e.g. second Cmd/Ctrl+F press). */
  focusSeq?: number;
  onReplaceText: (nextText: string, nextMatchRange?: FindMatchRange) => void;
  onSelectRange: (range: FindMatchRange) => void;
  onClose: () => void;
  testId?: string;
}

function findMatches(text: string, query: string, matchCase: boolean): FindMatchRange[] {
  if (!query) return [];
  const haystack = matchCase ? text : text.toLocaleLowerCase();
  const needle = matchCase ? query : query.toLocaleLowerCase();
  if (!needle) return [];
  const out: FindMatchRange[] = [];
  let pos = 0;
  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    out.push({ start: idx, end: idx + needle.length });
    pos = idx + Math.max(1, needle.length);
  }
  return out;
}

function buildContextSnippet(text: string, range: FindMatchRange): { before: string; hit: string; after: string } {
  const pad = 34;
  const sliceStart = Math.max(0, range.start - pad);
  const sliceEnd = Math.min(text.length, range.end + pad);
  const clean = (s: string) => s.replace(/\s+/g, " ");
  return {
    before: `${sliceStart > 0 ? "…" : ""}${clean(text.slice(sliceStart, range.start))}`,
    hit: clean(text.slice(range.start, range.end)),
    after: `${clean(text.slice(range.end, sliceEnd))}${sliceEnd < text.length ? "…" : ""}`,
  };
}

export function LucianFindReplaceBar({
  text,
  initialQuery = "",
  focusSeq = 0,
  onReplaceText,
  onSelectRange,
  onClose,
  testId = "lucian-find-replace",
}: LucianFindReplaceBarProps) {
  const [query, setQuery] = useState(initialQuery);
  const [replacement, setReplacement] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [statusMessage, setStatusMessage] = useState("");
  const barRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const preserveReplaceStatusRef = useRef(false);

  useEffect(() => {
    if (initialQuery) setQuery(initialQuery);
  }, [initialQuery, focusSeq]);

  useEffect(() => {
    findInputRef.current?.focus({ preventScroll: true });
    findInputRef.current?.select();
  }, [focusSeq]);

  const matches = useMemo(() => findMatches(text, query, matchCase), [text, query, matchCase]);
  const safeIdx = matches.length > 0 ? Math.min(activeIdx, matches.length - 1) : 0;
  const activeMatch = matches[safeIdx] ?? null;

  useEffect(() => {
    if (preserveReplaceStatusRef.current) {
      preserveReplaceStatusRef.current = false;
      return;
    }
    if (!query) {
      setStatusMessage("");
      return;
    }
    setStatusMessage(`${matches.length} ${matches.length === 1 ? "match" : "matches"}`);
  }, [matches.length, query]);

  const pulseBar = () => {
    const node = barRef.current;
    if (
      node?.animate &&
      (typeof window === "undefined" ||
        typeof window.matchMedia !== "function" ||
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches)
    ) {
      node.animate([{ opacity: 0.72 }, { opacity: 1 }], {
        duration: 220,
        easing: "cubic-bezier(.2,.8,.2,1)",
      });
    }
  };

  const jumpTo = (delta: number) => {
    if (matches.length === 0) return;
    const nextIdx = (safeIdx + delta + matches.length) % matches.length;
    setActiveIdx(nextIdx);
    onSelectRange(matches[nextIdx]);
  };

  const handleReplaceCurrent = () => {
    if (!activeMatch) return;
    const next = `${text.slice(0, activeMatch.start)}${replacement}${text.slice(activeMatch.end)}`;
    const afterPos = activeMatch.start + replacement.length;
    const nextMatches = findMatches(next, query, matchCase);
    let nextIdx = 0;
    if (nextMatches.length > 0) {
      const found = nextMatches.findIndex((m) => m.start >= afterPos);
      nextIdx = found >= 0 ? found : 0;
    }
    setActiveIdx(nextIdx);
    preserveReplaceStatusRef.current = true;
    setStatusMessage("1 replaced");
    onReplaceText(next, nextMatches[nextIdx]);
    pulseBar();
  };

  const handleReplaceAll = () => {
    if (matches.length === 0) return;
    let out = "";
    let last = 0;
    for (const m of matches) {
      out += text.slice(last, m.start) + replacement;
      last = m.end;
    }
    out += text.slice(last);
    const count = matches.length;
    setActiveIdx(0);
    preserveReplaceStatusRef.current = true;
    setStatusMessage(`${count} replaced`);
    onReplaceText(out);
    pulseBar();
  };

  const snippet = activeMatch ? buildContextSnippet(text, activeMatch) : null;

  return (
    <div
      ref={barRef}
      className="ux u128-bar"
      role="region"
      aria-label="Find and replace"
      data-testid={testId}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="u128-row">
        <div className="u128-field">
          <input
            ref={findInputRef}
            type="text"
            aria-label="Find"
            placeholder="Find in page…"
            value={query}
            onChange={(e) => {
              preserveReplaceStatusRef.current = false;
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                jumpTo(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="u128-count" aria-hidden="true">
            {query ? (matches.length > 0 ? `${safeIdx + 1} / ${matches.length}` : "0 matches") : ""}
          </span>
        </div>

        <span className="u128-arrow" aria-hidden="true">
          →
        </span>

        <div className="u128-field">
          <input
            type="text"
            aria-label="Replace with"
            placeholder="Replace with…"
            value={replacement}
            onChange={(e) => setReplacement(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                handleReplaceAll();
              } else if (e.key === "Enter") {
                e.preventDefault();
                handleReplaceCurrent();
              }
            }}
          />
        </div>

        <div className="u128-actions">
          <button
            type="button"
            className={["u128-btn", matchCase && "is-active"].filter(Boolean).join(" ")}
            aria-label="Match case"
            aria-pressed={matchCase}
            title="Match case"
            onClick={() => {
              preserveReplaceStatusRef.current = false;
              setMatchCase((v) => !v);
              setActiveIdx(0);
            }}
          >
            Aa
          </button>
          <button
            type="button"
            className="u128-btn"
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
            disabled={matches.length === 0}
            onClick={() => jumpTo(-1)}
          >
            ↑
          </button>
          <button
            type="button"
            className="u128-btn"
            aria-label="Next match"
            title="Next match (Enter)"
            disabled={matches.length === 0}
            onClick={() => jumpTo(1)}
          >
            ↓
          </button>
          <button
            type="button"
            className="u128-btn"
            disabled={!activeMatch}
            onClick={handleReplaceCurrent}
          >
            Replace
          </button>
          <button
            type="button"
            className="u128-btn primary"
            disabled={matches.length === 0}
            onClick={handleReplaceAll}
          >
            Replace all
          </button>
          <button
            type="button"
            className="u128-btn"
            aria-label="Close find and replace"
            title="Close (Esc)"
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      {snippet && (
        <div className="u128-preview" aria-label="Matched excerpt">
          {snippet.before}
          <mark>{snippet.hit}</mark>
          {snippet.after}
        </div>
      )}

      <span className="u128-sr" aria-live="polite" role="status">
        {statusMessage}
      </span>
    </div>
  );
}
