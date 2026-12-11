"use client";
// Lucian UX/UI Prompt #269 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#269
import { useEffect, useRef, useState } from "react";
import "./lucian-269.css";

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export interface LucianTypeNameConfirmProps {
  expectedName: string;
  value: string;
  onChange: (next: string) => void;
  disabled?: boolean;
  inputAriaLabel?: string;
  testId?: string;
}

export function LucianTypeNameConfirm({
  expectedName,
  value,
  onChange,
  disabled = false,
  inputAriaLabel = "Confirm space name",
  testId = "lucian-type-name-confirm",
}: LucianTypeNameConfirmProps) {
  const [shaking, setShaking] = useState(false);
  const lastLenRef = useRef(Array.from(value.trimStart()).length);
  const shakeTimerRef = useRef<number>(0);
  const rafIdRef = useRef<number>(0);

  const cancelPendingShake = () => {
    if (rafIdRef.current) {
      window.cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = 0;
    }
    if (shakeTimerRef.current) {
      window.clearTimeout(shakeTimerRef.current);
      shakeTimerRef.current = 0;
    }
  };

  useEffect(() => {
    cancelPendingShake();
    lastLenRef.current = 0;
    setShaking(false);
  }, [expectedName]);

  useEffect(() => {
    lastLenRef.current = Array.from(value.trimStart()).length;
  }, [value]);

  useEffect(() => {
    return () => {
      cancelPendingShake();
    };
  }, []);

  // Case-insensitive prefix match (ignoring leading/trailing paste whitespace) so " project notes " lights up cleanly
  const trimmedExpected = expectedName.trim();
  const chars = Array.from(trimmedExpected);
  const typedChars = Array.from(value.trimStart());
  let matchedPrefix = 0;
  while (
    matchedPrefix < typedChars.length &&
    matchedPrefix < chars.length &&
    typedChars[matchedPrefix].toLocaleLowerCase() === chars[matchedPrefix].toLocaleLowerCase()
  ) {
    matchedPrefix += 1;
  }
  const isFullMatch =
    value.trim().length > 0 && value.trim().toLocaleLowerCase() === trimmedExpected.toLocaleLowerCase();

  const handleInputChange = (next: string) => {
    const nextNormalized = next.trimStart();
    const nextChars = Array.from(nextNormalized);
    let k = 0;
    while (
      k < nextChars.length &&
      k < chars.length &&
      nextChars[k].toLocaleLowerCase() === chars[k].toLocaleLowerCase()
    ) {
      k += 1;
    }
    const nextFullMatch =
      next.trim().length > 0 && next.trim().toLocaleLowerCase() === trimmedExpected.toLocaleLowerCase();
    const grew = nextChars.length > lastLenRef.current;
    lastLenRef.current = nextChars.length;

    if (grew && !nextFullMatch && k < nextChars.length && !prefersReducedMotion()) {
      setShaking(false);
      cancelPendingShake();
      rafIdRef.current = window.requestAnimationFrame(() => {
        rafIdRef.current = 0;
        setShaking(true);
        shakeTimerRef.current = window.setTimeout(() => {
          shakeTimerRef.current = 0;
          setShaking(false);
        }, 360);
      });
    }
    onChange(next);
  };

  return (
    <div className="ux u269-block" data-testid={testId}>
      <span className="u269-prompt">
        Type the space name below to confirm permanent deletion:
      </span>
      <div className="u269-nm" aria-hidden="true" data-testid={`${testId}-preview`}>
        {chars.map((ch, idx) => (
          <span key={`${idx}-${ch}`} className={idx < matchedPrefix ? "is-ok" : undefined}>
            {ch}
          </span>
        ))}
      </div>
      <input
        type="text"
        className={["u269-in", isFullMatch && "is-match", shaking && "is-shake"].filter(Boolean).join(" ")}
        aria-label={inputAriaLabel}
        placeholder={expectedName}
        value={value}
        onChange={(e) => handleInputChange(e.target.value)}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        autoFocus
      />
      <span className="u269-sr" role="status" aria-live="polite">
        {isFullMatch
          ? "Space name matched. Permanent delete unlocked."
          : value.length > 0
            ? `Matched ${matchedPrefix} of ${chars.length} characters`
            : ""}
      </span>
    </div>
  );
}
