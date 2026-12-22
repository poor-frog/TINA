"use client";
// Lucian UX/UI Prompt #453 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#453
// Upgraded with Beautiful UI 3×3 Pixel-Grid Loader + shimmer + live elapsed timer matching Tina Pixel Pet.
import { useEffect, useId, useRef, useState } from "react";
import "./lucian-453.css";

const PULSE_MS = 1800;

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const PIXEL_CELLS: ReadonlyArray<{ x: number; y: number; delayMs: number }> = [
  { x: 0, y: 0, delayMs: 0 },
  { x: 4, y: 0, delayMs: 120 },
  { x: 8, y: 0, delayMs: 240 },
  { x: 0, y: 4, delayMs: 120 },
  { x: 4, y: 4, delayMs: 240 },
  { x: 8, y: 4, delayMs: 360 },
  { x: 0, y: 8, delayMs: 240 },
  { x: 4, y: 8, delayMs: 360 },
  { x: 8, y: 8, delayMs: 480 },
];

export interface LucianThinkingTextProps {
  label: string;
  done?: boolean;
  doneLabel?: string;
  lines?: string[];
  compact?: boolean;
  defaultExpanded?: boolean;
}

export function LucianThinkingText({
  label,
  done = false,
  doneLabel,
  lines = [],
  compact = false,
  defaultExpanded = false,
}: LucianThinkingTextProps) {
  const panelId = useId();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [elapsedSec, setElapsedSec] = useState(0);
  const startedAtRef = useRef<number>(Date.now());
  const gridSvgRef = useRef<SVGSVGElement>(null);
  const pulseAnimRef = useRef<Animation | null>(null);
  const settleAnimRef = useRef<Animation | null>(null);
  const prevDoneRef = useRef<boolean>(done);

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
    return () => {
      pulseAnimRef.current?.cancel();
      pulseAnimRef.current = null;
      settleAnimRef.current?.cancel();
      settleAnimRef.current = null;
    };
  }, []);

  useEffect(() => {
    const svg = gridSvgRef.current;
    if (!svg || typeof svg.animate !== "function" || prefersReducedMotion()) return;

    if (!done) {
      settleAnimRef.current?.cancel();
      settleAnimRef.current = null;
      pulseAnimRef.current?.cancel();
      pulseAnimRef.current = svg.animate(
        [
          { transform: "scale(1)" },
          { transform: "scale(0.92)" },
          { transform: "scale(1)" },
        ],
        { duration: PULSE_MS, iterations: Infinity, easing: "ease-in-out" },
      );
      return;
    }

    const activePulse = pulseAnimRef.current;
    if (activePulse) {
      activePulse.cancel();
      pulseAnimRef.current = null;
      settleAnimRef.current?.cancel();
      settleAnimRef.current = svg.animate(
        [
          { transform: "scale(0.92)" },
          { transform: "scale(1)" },
        ],
        { duration: 360, easing: "cubic-bezier(.23,1,.32,1)", fill: "forwards" },
      );
    }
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
            <svg
              ref={gridSvgRef}
              className="u453-grid"
              viewBox="0 0 11 11"
              shapeRendering="crispEdges"
              data-testid="pixel-grid-loader"
            >
              {PIXEL_CELLS.map((cell, idx) => (
                <rect
                  key={idx}
                  x={cell.x}
                  y={cell.y}
                  width="2.5"
                  height="2.5"
                  rx="0.5"
                  className="u453-px"
                  style={done ? undefined : { animationDelay: `${cell.delayMs}ms` }}
                />
              ))}
            </svg>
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
