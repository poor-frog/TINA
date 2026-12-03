"use client";
// Lucian UX/UI Prompt #444 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#444
import { Fragment, useRef } from "react";
import "./lucian-444.css";

export interface PrepReadinessStep {
  id: string;
  label: string;
  done: boolean;
  hint?: string;
  accent?: boolean;
  onClick: () => void;
}

export function LucianPrepStepper({
  steps,
  ariaLabel = "Meeting readiness checklist",
  summaryText,
  allReady,
}: {
  steps: ReadonlyArray<PrepReadinessStep>;
  ariaLabel?: string;
  summaryText: string;
  allReady: boolean;
}) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const firstPendingIdx = steps.findIndex((s) => !s.done);
  const accentIdx = steps.findIndex((s) => s.accent && !s.done);
  const curIdx = accentIdx !== -1 ? accentIdx : firstPendingIdx;

  return (
    <nav className="ux u444" aria-label={ariaLabel}>
      <ol
        className="u444-st"
        onKeyDown={(e) => {
          const delta = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
          if (!delta) return;
          const currentFocused = btnRefs.current.findIndex((el) => el === document.activeElement);
          if (currentFocused === -1) return;
          e.preventDefault();
          const next = Math.max(0, Math.min(steps.length - 1, currentFocused + delta));
          btnRefs.current[next]?.focus({ preventScroll: true });
        }}
      >
        {steps.map((step, idx) => {
          const isCur = idx === curIdx;
          const prevDone = idx > 0 && steps[idx - 1]?.done;
          return (
            <Fragment key={step.id}>
              {idx > 0 && (
                <li
                  className={`u444-ln ${prevDone ? "is-on" : ""}`}
                  aria-hidden="true"
                >
                  <i />
                </li>
              )}
              <li
                className={`u444-s ${step.done ? "is-done" : ""} ${isCur ? "is-cur" : ""}`}
                aria-current={isCur ? "step" : undefined}
              >
                <button
                  ref={(el) => {
                    btnRefs.current[idx] = el;
                  }}
                  type="button"
                  className="u444-step-btn"
                  onClick={step.onClick}
                >
                  <span className="u444-dot" aria-hidden="true">
                    <b>{idx + 1}</b>
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                      <path d="m5.5 12.5 4 4 9-9.5" />
                    </svg>
                  </span>
                  <span className="u444-label">{step.label}</span>
                  {step.hint && <span className="u444-hint">{step.hint}</span>}
                </button>
              </li>
            </Fragment>
          );
        })}
      </ol>
      <span className={`u444-summary ${allReady ? "is-ready" : ""}`} role="status">
        {summaryText}
      </span>
    </nav>
  );
}
