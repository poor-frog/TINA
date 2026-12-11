"use client";
// Lucian UX/UI Prompt #355 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#355
import "./lucian-355.css";

export type SyncIndicatorState = "idle" | "saving" | "sync" | "saved" | "error";

/**
 * Cloud sync indicator (#355) displaying live sync, saved checkmark, idle cloud,
 * or error slash state without replacing or mutating the caller's sync text.
 */
export function LucianSyncStatus({
  state,
  text,
}: {
  state: SyncIndicatorState;
  text: string;
}) {
  return (
    <span
      className="ux u355-st"
      data-s={state}
      aria-live="polite"
      aria-atomic="true"
      data-testid="lucian-sync-status"
    >
      <svg viewBox="0 0 24 20" aria-hidden="true">
        <path
          className="u355-cl"
          d="M7 16.5h10.5a4 4 0 0 0 .6-7.95A5.5 5.5 0 0 0 7.4 7.6 4.5 4.5 0 0 0 7 16.5z"
        />
        <circle className="u355-d" cx="9" cy="12" r="1.2" />
        <circle className="u355-d" cx="12.5" cy="12" r="1.2" />
        <circle className="u355-d" cx="16" cy="12" r="1.2" />
        <path className="u355-ok" d="M9.3 12l2.2 2.1 4-4.2" />
        <path className="u355-sl" d="M4 2l17 17" />
        <path className="u355-sy" d="M15.5 10.5a3.4 3.4 0 1 1-1-2.4M15.5 6.8v1.8h-1.8" />
      </svg>
      <span className="u355-tx">{text}</span>
    </span>
  );
}
