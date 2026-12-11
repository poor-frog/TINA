// Lucian UX/UI Prompt #443 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#443
"use client";

import { Fragment, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import "./lucian-443.css";

type RadioCard<T extends string> = {
  value: T;
  label: string;
  icon: ReactNode;
  description?: string;
  badge?: ReactNode;
  heading?: ReactNode;
  disabled?: boolean;
};

export function LucianRadioCards<T extends string>({
  ariaLabel, options, value, onChange, disabled = false, required = false,
}: {
  ariaLabel: string;
  options: ReadonlyArray<RadioCard<T>>;
  value: T | null;
  onChange: (value: T) => void;
  disabled?: boolean;
  required?: boolean;
}) {
  const name = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const ringRef = useRef<HTMLElement>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    const ring = ringRef.current;
    const selected = list?.querySelector<HTMLElement>(".u443-c.is-sel");
    if (!list || !ring || !selected) return;

    const measure = () => {
      ring.style.setProperty("--y", `${selected.offsetTop}px`);
      ring.style.height = `${selected.offsetHeight}px`;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    for (const child of list.children) {
      if (child !== ring) observer.observe(child);
    }
    return () => observer.disconnect();
  }, [value, options.length]);

  return (
    <div className="u443">
      <div ref={listRef} className="u443-ls" role="radiogroup" aria-label={ariaLabel}
        aria-required={required || undefined} aria-disabled={disabled || undefined}>
        <i ref={ringRef} className="u443-ring" aria-hidden="true"
          hidden={!options.some((option) => option.value === value)} />
        {options.map((option, index) => {
          const selected = option.value === value;
          const labelId = `${name}-${index}-label`;
          const descriptionId = `${name}-${index}-description`;
          return (
            <Fragment key={option.value}>
              {option.heading && <div className="u443-heading">{option.heading}</div>}
              <label className={`u443-c${selected ? " is-sel" : ""}`}>
                <input type="radio" name={name} value={option.value} checked={selected}
                  required={required} disabled={disabled || option.disabled}
                  aria-labelledby={labelId}
                  aria-describedby={option.description || option.badge ? descriptionId : undefined}
                  onChange={() => onChange(option.value)} />
                <span className="u443-mk" aria-hidden="true">{option.icon}</span>
                <span className="u443-nm">
                  <span id={labelId}>{option.label}</span>
                  {(option.description || option.badge) && (
                    <span id={descriptionId} className="u443-description">
                      {option.description && <span>{option.description}</span>}
                      {option.badge}
                    </span>
                  )}
                </span>
                <span className="u443-rd" aria-hidden="true" />
              </label>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
