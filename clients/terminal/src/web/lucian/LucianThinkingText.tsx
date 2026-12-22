"use client";
// Lucian UX/UI Prompt #453 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#453
// Upgraded with Libraries.dev ThinkingOrb (monochrome 2D canvas) + shimmer + live elapsed timer.
import { useEffect, useId, useRef, useState } from "react";
import { ThinkingOrb, type OrbState } from "thinking-orbs";
import "./lucian-453.css";

function readIsLightTheme(): boolean {
  if (typeof document === "undefined") return false;
  return document.documentElement.getAttribute("data-theme") === "light";
}

export function deriveThinkingOrbState(label: string): OrbState {
  const lower = label.toLowerCase();
  if (/listen|hear|mic|voice|nghe/.test(lower)) return "listening";
  if (/search|read|check|lookup|scan|find|fetch|browse|đọc|tìm|kiểm tra/.test(lower)) return "searching";
  if (/plan|think|analyz|reason|solv|council|review|suy nghĩ|phân tích|lập kế hoạch/.test(lower)) return "solving";
  if (/writ|draft|compos|summar|recap|reply|viết|soạn|tóm tắt/.test(lower)) return "composing";
  if (/connect|sync|mcp|tool|kết nối|đồng bộ/.test(lower)) return "connecting";
  if (/weav|synthes|merge|multi|agent|relay|tổng hợp/.test(lower)) return "weaving";
  return "working";
}

export interface LucianThinkingTextProps {
  label: string;
  done?: boolean;
  doneLabel?: string;
  lines?: string[];
  compact?: boolean;
  defaultExpanded?: boolean;
  /** Optional explicit ThinkingOrb animation state; otherwise derived from `label`. */
  orbState?: OrbState;
}

export function LucianThinkingText({
  label,
  done = false,
  doneLabel,
  lines = [],
  compact = false,
  defaultExpanded = false,
  orbState,
}: LucianThinkingTextProps) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [isLight, setIsLight] = useState<boolean>(readIsLightTheme);
  const startedAtRef = useRef<number>(Date.now());
  const prevDoneRef = useRef<boolean>(done);

  // Sync explicitly with html[data-theme="light"] because TINA defaults to dark without data-theme="dark".
  useEffect(() => {
    setIsLight(readIsLightTheme());
    if (typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => setIsLight(readIsLightTheme()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (done) return;
    startedAtRef.current = Date.now();
    setElapsedSec(0);
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(1, Math.floor((Date.now() - startedAtRef.current) / 1000)));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [done]);

  useEffect(() => {
    if (!prevDoneRef.current && done) {
      setElapsedSec(Math.max(1, Math.round((Date.now() - startedAtRef.current) / 1000)));
      setExpanded(false);
    }
    prevDoneRef.current = done;
  }, [done]);

  const hasDetails = lines.length > 0;
  const resolvedDoneLabel = doneLabel ?? `Worked for ${Math.max(1, elapsedSec)}s`;
  const activeOrbState: OrbState = done ? "breathing" : (orbState ?? deriveThinkingOrbState(label));
  const orbTheme = isLight ? "light" : "dark";

  return (
    <div
      className={`ux u453 ${done ? "is-done" : ""} ${compact ? "is-compact" : ""}`}
      data-testid="lucian-thinking-text"
    >
      <div className="u453-w">
        <button
          type="button"
          className="u453-h"
          disabled={!hasDetails}
          aria-expanded={hasDetails ? expanded : undefined}
          aria-controls={hasDetails ? panelId : undefined}
          onClick={() => {
            if (hasDetails) setExpanded((v) => !v);
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape" && expanded) {
              e.preventDefault();
              e.stopPropagation();
              setExpanded(false);
            }
          }}
        >
          <span className="u453-ic" aria-hidden="true">
            <ThinkingOrb
              className="u453-orb"
              state={activeOrbState}
              size={20}
              theme={orbTheme}
              paused={done}
              aria-hidden="true"
              data-testid="thinking-orb"
              data-orb-state={activeOrbState}
              data-orb-theme={orbTheme}
              data-paused={done ? "true" : "false"}
            />
          </span>
          <span className="u453-tx">
            <span className="u453-a" aria-hidden={done || undefined}>
              {label}
            </span>
            <span className="u453-b" aria-hidden={!done || undefined}>
              {resolvedDoneLabel}
            </span>
          </span>
          {!done && elapsedSec > 0 && (
            <span className="u453-tm" aria-hidden="true">
              {elapsedSec}s
            </span>
          )}
          {hasDetails && (
            <svg className="u453-cv" viewBox="0 0 24 24" aria-hidden="true">
              <path d="m9.5 6 6 6-6 6" />
            </svg>
          )}
        </button>

        {hasDetails && (
          <div id={panelId} className="u453-pn">
            <div className="u453-in">
              <div className="u453-ls">
                {lines.map((line, idx) => (
                  <p key={`${idx}-${line}`} className="u453-ln is-on">
                    <span>
                      <span>{line}</span>
                    </span>
                  </p>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      <p className="u453-live" role="status">
        {done ? resolvedDoneLabel : label}
      </p>
    </div>
  );
}
