"use client";
// Lucian UX/UI Prompt #233 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#233
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import "./lucian-233.css";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface PromptSuggestionChip {
  id: string;
  label: string;
  prompt: string;
}

/** #233 rotating typing/erasing placeholder overlay rendered inside the prompt input slot. */
export function LucianRotatingPlaceholder({
  examples,
  active,
}: {
  examples: ReadonlyArray<string>;
  active: boolean;
}) {
  const [text, setText] = useState("");
  const examplesKey = examples.join("\u0000");

  useEffect(() => {
    if (!active || examples.length === 0) {
      setText("");
      return;
    }

    const rm = prefersReducedMotion();
    let ex = 0;
    let pos = 0;
    let dir: 1 | -1 = 1;
    let timer = 0;
    let cancelled = false;

    const tick = () => {
      if (cancelled || (typeof document !== "undefined" && document.hidden)) return;
      const current = examples[ex] ?? "";
      if (rm) {
        setText(current);
        ex = (ex + 1) % examples.length;
        timer = window.setTimeout(tick, 2600);
        return;
      }

      const chars = Array.from(current);
      pos += dir;
      setText(chars.slice(0, Math.max(0, pos)).join(""));

      let wait = 55;
      if (dir > 0 && pos >= chars.length) {
        dir = -1;
        wait = 1500;
      } else if (dir < 0 && pos <= 0) {
        dir = 1;
        ex = (ex + 1) % examples.length;
        wait = 350;
      } else if (dir < 0) {
        wait = 22;
      }
      timer = window.setTimeout(tick, wait);
    };

    const onVisibility = () => {
      if (cancelled) return;
      if (document.hidden) {
        window.clearTimeout(timer);
        timer = 0;
      } else if (!timer) {
        tick();
      }
    };

    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }
    if (typeof document === "undefined" || !document.hidden) {
      tick();
    }

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, examplesKey]);

  if (!active) return null;

  return (
    <span className="u233-ph" aria-hidden="true" data-testid="lucian-rotating-placeholder">
      {text}
    </span>
  );
}

/** #233 cancellable typewriter controller for clicking suggestion chips (28ms/char or instant on reduced motion). */
export function useLucianChipTyper({
  onUpdate,
  onDone,
}: {
  onUpdate: (value: string) => void;
  onDone?: (value: string) => void;
}) {
  const timerRef = useRef<number>(0);
  const pendingPromptRef = useRef<string | null>(null);
  const onUpdateRef = useRef(onUpdate);
  const onDoneRef = useRef(onDone);
  onUpdateRef.current = onUpdate;
  onDoneRef.current = onDone;

  const cancel = useCallback(() => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
    pendingPromptRef.current = null;
  }, []);

  /** If a chip prompt is mid-typing, stops typing and returns the full prompt so Enter never sends a half-typed string. */
  const flushTyping = useCallback((): string | null => {
    const pending = pendingPromptRef.current;
    if (!pending) return null;
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = 0;
    }
    pendingPromptRef.current = null;
    onUpdateRef.current(pending);
    return pending;
  }, []);

  useEffect(() => cancel, [cancel]);

  const typePrompt = useCallback(
    (prompt: string) => {
      cancel();
      if (prefersReducedMotion()) {
        onUpdateRef.current(prompt);
        onDoneRef.current?.(prompt);
        return;
      }
      pendingPromptRef.current = prompt;
      const chars = Array.from(prompt);
      let k = 0;
      onUpdateRef.current("");
      const step = () => {
        k += 1;
        const next = chars.slice(0, k).join("");
        onUpdateRef.current(next);
        if (k < chars.length) {
          timerRef.current = window.setTimeout(step, 28);
        } else {
          timerRef.current = 0;
          pendingPromptRef.current = null;
          onDoneRef.current?.(prompt);
        }
      };
      step();
    },
    [cancel],
  );

  return { typePrompt, cancelTyping: cancel, flushTyping };
}

/** #233 quick suggestion chip row paired with the rotating-example prompt box. */
export function LucianPromptChips({
  chips,
  hidden = false,
  disabled = false,
  onSelect,
}: {
  chips: ReadonlyArray<PromptSuggestionChip>;
  hidden?: boolean;
  disabled?: boolean;
  onSelect: (chip: PromptSuggestionChip) => void;
}) {
  return (
    <div
      className={["ux", "u233-chs", hidden && "is-hidden"].filter(Boolean).join(" ")}
      role="group"
      aria-label="Suggested prompts"
      aria-hidden={hidden || undefined}
      inert={hidden || undefined}
      data-testid="lucian-prompt-chips"
    >
      {chips.map((chip) => (
        <button
          key={chip.id}
          type="button"
          className="u233-ch"
          disabled={disabled || hidden}
          tabIndex={hidden ? -1 : 0}
          onClick={() => onSelect(chip)}
        >
          {chip.label}
        </button>
      ))}
    </div>
  );
}

/** #233 rotating conic-gradient glowing border frame wrapping the prompt box. */
export function LucianPromptGlowFrame({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={["ux", "u233-bx", className].filter(Boolean).join(" ")} data-testid="lucian-prompt-glow-frame">
      {children}
    </div>
  );
}
