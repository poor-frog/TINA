"use client";
// Lucian UX/UI Prompt #072 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#072
import type { CSSProperties, ReactNode } from "react";
import "./lucian-072.css";

export type InlineAlertTone = "danger" | "warn" | "info" | "success";

const TONE_VAR: Record<InlineAlertTone, string> = {
  danger: "var(--ux-danger, var(--danger, #e11d48))",
  warn: "var(--ux-warn, var(--warn, #d97706))",
  info: "var(--ux-accent, var(--accent, #176b5b))",
  success: "var(--ux-mint, var(--green, #10b981))",
};

/**
 * Collapsing inline alert (#072) with left status accent rail, icon badge,
 * optional dismiss control, and inline confirmation actions.
 */
export function LucianInlineAlert({
  tone,
  title,
  message,
  role,
  onDismiss,
  dismissLabel = "Dismiss alert",
  actions,
}: {
  tone: InlineAlertTone;
  title?: string;
  message: ReactNode;
  role?: "alert" | "status";
  onDismiss?: () => void;
  dismissLabel?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="ux u072-it" data-testid={`lucian-inline-alert-${tone}`}>
      <div>
        <div
          className="u072-a"
          role={role}
          style={{ "--c": TONE_VAR[tone] } as CSSProperties}
        >
          <span className="u072-ic" aria-hidden="true">
            {tone === "danger" ? (
              <svg viewBox="0 0 16 16">
                <path d="M8 4.5v4M8 11.2h.01" />
              </svg>
            ) : tone === "warn" ? (
              <svg viewBox="0 0 16 16">
                <path d="M8 2.5l6 10.5H2zM8 7v2.5M8 11.3h.01" />
              </svg>
            ) : tone === "success" ? (
              <svg viewBox="0 0 16 16">
                <path d="M4 8.4l2.6 2.6L12 5.5" />
              </svg>
            ) : (
              <svg viewBox="0 0 16 16">
                <path d="M8 7.5v4M8 4.8h.01" />
              </svg>
            )}
          </span>
          <div className="u072-tx">
            {title && <b>{title}</b>}
            <p>{message}</p>
            {actions && <div className="u072-actions">{actions}</div>}
          </div>
          {onDismiss && (
            <button
              type="button"
              className="u072-x"
              aria-label={dismissLabel}
              onClick={onDismiss}
            >
              <svg viewBox="0 0 13 13" aria-hidden="true">
                <path d="M3 3l7 7M10 3l-7 7" />
              </svg>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
