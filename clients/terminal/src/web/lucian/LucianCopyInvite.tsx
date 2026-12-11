"use client";
// Lucian UX/UI Prompt #008 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#008
import "./lucian-008.css";

export function LucianCopyInvite({
  value,
  copied,
  onClick,
  ariaLabel = "Workspace invite link",
  copyLabel = "Copy invite",
  copiedLabel = "Copied",
}: {
  value: string;
  copied: boolean;
  onClick: () => void;
  ariaLabel?: string;
  copyLabel?: string;
  copiedLabel?: string;
}) {
  return (
    <div className={`ux u008-inline ${copied ? "is-copied" : ""}`}>
      <div className="u008-field-wrap">
        <input
          readOnly
          aria-label={ariaLabel}
          value={value}
          className="u008-input"
          onFocus={(e) => e.currentTarget.select()}
        />
      </div>
      <button type="button" className="u008-btn" onClick={onClick}>
        <span className="u008-icon-slot" aria-hidden="true">
          <svg className="u008-cp" viewBox="0 0 24 24" aria-hidden="true">
            <rect x="8.5" y="8.5" width="11" height="11" rx="2.5" />
            <path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
          </svg>
          <svg className="u008-ok" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M5.5 12.5l4.2 4.2L18.5 8" />
          </svg>
        </span>
        <span>{copied ? copiedLabel : copyLabel}</span>
      </button>
    </div>
  );
}
