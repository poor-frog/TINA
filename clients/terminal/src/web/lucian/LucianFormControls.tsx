"use client";
// Lucian UX/UI Prompt #433 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#433
import { useState, type ChangeEventHandler, type ReactNode } from "react";
import "./lucian-433.css";

export function LucianSwitch({
  checked,
  disabled = false,
  onChange,
  label,
  hint,
  ariaLabel,
  title,
  size = "compact",
  tabIndex,
  className = "",
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: ChangeEventHandler<HTMLInputElement>;
  label?: ReactNode;
  hint?: ReactNode;
  ariaLabel?: string;
  title?: string;
  size?: "compact" | "default";
  tabIndex?: number;
  className?: string;
}) {
  const [pressed, setPressed] = useState(false);

  return (
    <label
      className={`ux u433-inline u433-row u433-sw-row ${size === "default" ? "u433-sw-lg" : ""} ${pressed ? "is-press" : ""} ${disabled ? "is-disabled" : ""} ${className}`}
      title={title}
      onPointerDown={(e) => {
        if (e.button === 0 && !disabled) setPressed(true);
      }}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
    >
      <input
        className="u433-in"
        type="checkbox"
        role="switch"
        aria-checked={checked}
        aria-label={ariaLabel}
        checked={checked}
        disabled={disabled}
        tabIndex={tabIndex}
        onChange={onChange}
        onKeyDown={(e) => {
          if (e.key === " " && !disabled) setPressed(true);
        }}
        onKeyUp={() => setPressed(false)}
      />
      <span className="u433-sw" aria-hidden="true" />
      {label ? <span>{label}</span> : null}
      {hint}
    </label>
  );
}

export function LucianCheckbox({
  checked,
  disabled = false,
  onChange,
  children,
  tabIndex,
  className = "",
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: ChangeEventHandler<HTMLInputElement>;
  children: ReactNode;
  tabIndex?: number;
  className?: string;
}) {
  return (
    <label className={`ux u433-row u433-cb-row ${disabled ? "is-disabled" : ""} ${className}`}>
      <input
        className="u433-in"
        type="checkbox"
        checked={checked}
        disabled={disabled}
        tabIndex={tabIndex}
        onChange={onChange}
      />
      <span className="u433-cb" aria-hidden="true">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="m5.5 12.5 4 4 9-9.5" />
        </svg>
      </span>
      <span className="u433-cb-text">{children}</span>
    </label>
  );
}
