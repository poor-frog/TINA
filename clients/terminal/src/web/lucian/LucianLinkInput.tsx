"use client";
// Lucian UX/UI Prompt #434 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#434
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { WebIcon } from "../Icons";
import { MeetingPlatformIcon, resolvePlatformVisual } from "../MeetingPlatformIcon";
import type { ParsedMeeting } from "../../surfaces/meetingId";
import "./lucian-434.css";

type FieldState = "idle" | "ok" | "err";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Animated meeting link input (#434 Input states) adapted for TINA meeting capture.
 * Focus softly glows, pausing or blurring with an unrecognized link shakes with a sliding red hint,
 * and a valid Google Meet / Zoom / Teams / Jitsi / Discord link pops a self-drawing mint check
 * alongside the live platform icon and parsed meeting code.
 */
export function LucianLinkInput({
  label,
  optionalBadge,
  value,
  parsed,
  placeholder,
  helpText,
  errorText = "Waiting for a valid Google Meet, Zoom, Teams, Jitsi, or Discord link",
  autoFocus = false,
  disabled = false,
  shakeSignal = 0,
  onChange,
}: {
  label: string;
  optionalBadge?: string;
  value: string;
  parsed: ParsedMeeting | null;
  placeholder: string;
  helpText: string;
  errorText?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  shakeSignal?: number;
  onChange: (nextValue: string) => void;
}) {
  const inputId = useId();
  const msgId = `${inputId}-msg`;
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const lastShakeRef = useRef(shakeSignal);
  const [focused, setFocused] = useState(false);
  const [state, setState] = useState<FieldState>(() => (parsed ? "ok" : "idle"));
  const [canPaste, setCanPaste] = useState(false);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const triggerShake = useCallback(() => {
    if (prefersReducedMotion()) return;
    const field = fieldRef.current;
    if (!field) return;
    field.classList.remove("is-err");
    void field.offsetWidth;
    field.classList.add("is-err");
  }, []);

  useEffect(() => {
    if (disabled) setFocused(false);
  }, [disabled]);

  useEffect(() => {
    setCanPaste(
      typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.readText === "function",
    );
  }, []);

  useEffect(() => {
    return () => {
      clearTimer();
    };
  }, [clearTimer]);

  // Immediately celebrate valid links (e.g. after typing or pasting), while deferring errors until pause/blur.
  useEffect(() => {
    clearTimer();
    const trimmed = value.trim();
    if (!trimmed) {
      setState("idle");
      return;
    }
    if (parsed) {
      setState("ok");
      return;
    }
    setState((prev) => (prev === "idle" ? prev : "idle"));
    const delay = prefersReducedMotion() ? 300 : 800;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      setState("err");
      triggerShake();
    }, delay);
  }, [value, parsed, clearTimer, triggerShake]);

  // Allow parent submit guard to replay the #434 shake ONLY when shakeSignal increments.
  useEffect(() => {
    if (shakeSignal === lastShakeRef.current) return;
    lastShakeRef.current = shakeSignal;
    if (shakeSignal <= 0) return;
    clearTimer();
    if (!parsed) {
      setState("err");
      triggerShake();
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [shakeSignal, parsed, clearTimer, triggerShake]);

  const handleBlur = () => {
    setFocused(false);
    clearTimer();
    const trimmed = value.trim();
    if (!trimmed) {
      setState("idle");
      return;
    }
    if (parsed) {
      setState("ok");
      return;
    }
    setState("err");
    triggerShake();
  };

  const handlePasteClick = async () => {
    if (disabled || !navigator.clipboard?.readText) return;
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) {
        inputRef.current?.focus({ preventScroll: true });
        return;
      }
      onChange(text);
      inputRef.current?.focus({ preventScroll: true });
    } catch {
      inputRef.current?.focus({ preventScroll: true });
    }
  };

  const detectedVisual = parsed ? resolvePlatformVisual(parsed.platform) : null;
  const hasValue = value.trim().length > 0;

  return (
    <div className="ux u434" data-testid="lucian-link-input">
      <div className="u434-w" data-s={state}>
        <label className="u434-lb" htmlFor={inputId}>
          <span>{label}</span>
          {optionalBadge ? <span className="u434-lb-opt">{optionalBadge}</span> : null}
        </label>

        <div
          ref={fieldRef}
          className={`u434-f ${focused ? "is-focus" : ""} ${state === "ok" ? "is-ok" : ""} ${state === "err" ? "is-err" : ""}`}
          onClick={(e) => {
            if (disabled || (e.target as HTMLElement).closest("button")) return;
            setFocused(true);
            inputRef.current?.focus({ preventScroll: true });
          }}
        >
          <span className="u434-lead" aria-hidden="true">
            {parsed ? (
              <MeetingPlatformIcon platform={parsed.platform} size={28} />
            ) : (
              <WebIcon name="link" size={15} />
            )}
          </span>

          <input
            ref={inputRef}
            id={inputId}
            className="u434-in"
            type="text"
            autoFocus={autoFocus}
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            value={value}
            placeholder={placeholder}
            aria-invalid={state === "err" ? "true" : "false"}
            aria-describedby={msgId}
            onFocus={() => setFocused(true)}
            onBlur={handleBlur}
            onChange={(e) => onChange(e.target.value)}
          />

          <div className="u434-actions">
            {!hasValue && canPaste && !disabled && (
              <button
                type="button"
                className="u434-paste"
                aria-label="Paste meeting link"
                onClick={() => void handlePasteClick()}
              >
                <WebIcon name="copy" size={12} />
                <span>Paste</span>
              </button>
            )}
            {hasValue && !disabled && (
              <button
                type="button"
                className="u434-clear"
                aria-label="Clear meeting link"
                onClick={() => {
                  onChange("");
                  inputRef.current?.focus({ preventScroll: true });
                }}
              >
                <WebIcon name="close" size={13} />
              </button>
            )}
            <span className="u434-ic" aria-hidden="true">
              <span className="ok u434-ok">
                <svg viewBox="0 0 24 24">
                  <path d="m5.5 12.5 4 4 9-9.5" />
                </svg>
              </span>
              <span className="no">
                <svg viewBox="0 0 24 24">
                  <path d="M12 7v6M12 17h.01" />
                </svg>
              </span>
            </span>
          </div>
        </div>

        <p id={msgId} className="u434-msg" aria-live="polite">
          <span className="h" aria-hidden={state !== "idle" ? "true" : undefined}>
            {helpText}
          </span>
          <span className="e" aria-hidden={state !== "err" ? "true" : undefined}>
            {errorText}
          </span>
          <span className="s" aria-hidden={state !== "ok" ? "true" : undefined}>
            {parsed && detectedVisual ? (
              <>
                <span>Detected {detectedVisual.label}</span>
                <span className="u434-code">{parsed.native_meeting_id}</span>
              </>
            ) : null}
          </span>
        </p>
      </div>
    </div>
  );
}
