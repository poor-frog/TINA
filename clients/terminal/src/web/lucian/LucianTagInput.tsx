"use client";
// Lucian UX/UI Prompt #029 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#029
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import "./lucian-029.css";

const TAG_PALETTE = [
  "#7B61FF",
  "#E0457B",
  "#0E9F8E",
  "#D6731E",
  "#2F7FE0",
  "#B04FD0",
] as const;

export function tagColorOf(value: string): string {
  let hash = 0;
  for (let i = 0; i < value.length; i += 1) {
    hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
  }
  return TAG_PALETTE[hash % TAG_PALETTE.length]!;
}

/**
 * Colored tag input (#029) adapted for controlled async-backed tag lists.
 * Supports Enter / comma commit, double-Backspace arm-then-remove on the last tag,
 * pop-in chips, shake feedback on validation/limit errors, and optional suggestions.
 */
export function LucianTagInput({
  tags,
  draft,
  onDraftChange,
  onCommitDraft,
  onRemoveTag,
  removingTags,
  maxTags,
  disabled = false,
  inputDisabled,
  inputReadOnly = false,
  inputAriaLabel,
  listAriaLabel = "Saved tags",
  placeholder,
  maxLength = 256,
  prefix = "",
  shakeKey = 0,
  helperText,
  helperWarn = false,
  actionSlot,
  suggestions,
  onPickSuggestion,
}: {
  tags: readonly string[];
  draft: string;
  onDraftChange: (next: string) => void;
  onCommitDraft: () => void;
  onRemoveTag: (tag: string) => void;
  removingTags?: ReadonlySet<string>;
  maxTags: number;
  disabled?: boolean;
  inputDisabled?: boolean;
  inputReadOnly?: boolean;
  inputAriaLabel: string;
  listAriaLabel?: string;
  placeholder?: string;
  maxLength?: number;
  prefix?: string;
  shakeKey?: number;
  helperText?: string;
  helperWarn?: boolean;
  actionSlot?: ReactNode;
  suggestions?: readonly string[];
  onPickSuggestion?: (value: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const fieldRef = useRef<HTMLDivElement | null>(null);
  const [armedTag, setArmedTag] = useState<string | null>(null);
  const [shaking, setShaking] = useState(false);

  // Clear armed state whenever tags change or user types.
  useEffect(() => {
    if (armedTag && !tags.includes(armedTag)) {
      setArmedTag(null);
    }
  }, [armedTag, tags]);

  // Trigger #029 field shake whenever shakeKey increments.
  useEffect(() => {
    if (shakeKey <= 0) return;
    setShaking(false);
    const frame = window.requestAnimationFrame(() => {
      setShaking(true);
    });
    const timer = window.setTimeout(() => setShaking(false), 450);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [shakeKey]);

  const atLimit = tags.length >= maxTags;
  const isInputDisabled = inputDisabled ?? disabled;
  const isInputReadOnly = inputReadOnly || atLimit;
  const fieldDisabled = isInputDisabled;

  return (
    <div className="ux u029" data-testid="lucian-tag-input">
      <div
        ref={fieldRef}
        className={`u029-field ${shaking ? "shake" : ""} ${fieldDisabled ? "is-disabled" : ""}`}
        onClick={(e) => {
          if (e.target === fieldRef.current && !isInputDisabled) {
            inputRef.current?.focus();
          }
        }}
      >
        {tags.length > 0 && (
          <div className="u029-list" role="list" aria-label={listAriaLabel}>
            {tags.map((tag) => {
              const isArmed = armedTag === tag;
              const isRemoving = removingTags?.has(tag) ?? false;
              return (
                <span
                  key={tag}
                  role="listitem"
                  className={`u029-tag ${isArmed ? "armed" : ""} ${isRemoving ? "out" : ""}`}
                  style={{ "--c": tagColorOf(tag) } as CSSProperties}
                >
                  <span className="u029-tag-label">
                    {prefix}
                    {tag}
                  </span>
                  <button
                    type="button"
                    className="u029-x"
                    aria-label={`Remove ${tag}`}
                    disabled={disabled || isRemoving}
                    onClick={() => {
                      setArmedTag(null);
                      onRemoveTag(tag);
                      inputRef.current?.focus();
                    }}
                  >
                    <svg viewBox="0 0 10 10" aria-hidden="true">
                      <path d="M2 2l6 6M8 2L2 8" />
                    </svg>
                  </button>
                </span>
              );
            })}
          </div>
        )}

        <input
          ref={inputRef}
          type="text"
          className="u029-in"
          aria-label={inputAriaLabel}
          placeholder={atLimit ? `Limit reached (${maxTags} terms)` : placeholder}
          value={draft}
          disabled={isInputDisabled}
          readOnly={isInputReadOnly}
          aria-readonly={isInputReadOnly || undefined}
          maxLength={maxLength}
          autoComplete="off"
          onChange={(e) => {
            if (isInputDisabled || isInputReadOnly) return;
            if (armedTag) setArmedTag(null);
            onDraftChange(e.target.value);
          }}
          onBlur={() => {
            if (armedTag) setArmedTag(null);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if (e.key === "Enter" || e.key === ",") {
              e.preventDefault();
              if (armedTag) setArmedTag(null);
              if (draft.trim() || atLimit) {
                onCommitDraft();
              }
              return;
            }
            if (e.key === "Backspace" && !draft) {
              const last = tags[tags.length - 1];
              if (!last || disabled) return;
              e.preventDefault();
              if (armedTag === last) {
                setArmedTag(null);
                onRemoveTag(last);
              } else {
                setArmedTag(last);
              }
              return;
            }
            if (armedTag) setArmedTag(null);
          }}
        />
      </div>

      <div className="u029-footer">
        <p className={`u029-hint ${helperWarn ? "warn" : ""}`} aria-live="polite">
          {armedTag
            ? `Press Backspace again to remove “${armedTag}”`
            : helperText ?? "Press Enter or comma to add · Backspace twice removes the last term."}
        </p>
        {actionSlot}
      </div>

      {suggestions && suggestions.length > 0 && onPickSuggestion && (
        <div className="u029-sg-row" role="group" aria-label="Suggested terms">
          {suggestions.map((item) => {
            const used = tags.some((t) => t.toLowerCase() === item.toLowerCase());
            return (
              <button
                key={item}
                type="button"
                className={`u029-sg ${used ? "used" : ""}`}
                disabled={disabled || used || atLimit}
                aria-label={`Add term ${item}`}
                onClick={() => onPickSuggestion(item)}
              >
                <svg viewBox="0 0 12 12" aria-hidden="true">
                  <path d="M6 2v8M2 6h8" />
                </svg>
                {item}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
