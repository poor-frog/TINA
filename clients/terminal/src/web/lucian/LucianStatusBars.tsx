"use client";
// Lucian UX/UI Prompt #238 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#238
import { useEffect, useId, useState, type CSSProperties } from "react";
import "./lucian-238.css";

export type StatusTone = "ok" | "warn" | "err" | "muted";

export interface StatusBarCell {
  id: string;
  tone: StatusTone;
  heading: string;
  detail: string;
}

export interface StatusIncidentNote {
  id: string;
  tone: StatusTone;
  text: string;
  tag?: string;
}

export interface StatusComponentRow {
  id: string;
  name: string;
  metric: string;
  leftAxis: string;
  rightAxis: string;
  bars: ReadonlyArray<StatusBarCell>;
  notes: ReadonlyArray<StatusIncidentNote>;
}

const DOT_COLOR: Record<StatusTone, string> = {
  ok: "#10B981",
  warn: "#F59E0B",
  err: "#E11D48",
  muted: "#64748B",
};

/**
 * Status page with pulsing health header, animated bar strips, hover/focus tooltips,
 * and expandable diagnostics rows (#238), driven strictly by live measured telemetry.
 */
export function LucianStatusBars({
  tone,
  headline,
  subtitle,
  badge,
  rows,
}: {
  tone: "ok" | "warn" | "err";
  headline: string;
  subtitle: string;
  badge?: string;
  rows: ReadonlyArray<StatusComponentRow>;
}) {
  const uid = useId().replace(/:/g, "");
  const [entered, setEntered] = useState(false);
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({});
  const [hovered, setHovered] = useState<{ rowId: string; index: number } | null>(null);

  useEffect(() => {
    const raf = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(raf);
  }, []);

  // WCAG 1.4.13: dismiss pointer/focus tooltip with Escape without moving focus.
  useEffect(() => {
    if (!hovered) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setHovered(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [hovered]);

  return (
    <div className={`ux u238 ${entered ? "is-in" : ""}`} data-testid="lucian-status-bars">
      <div
        className={`u238-hd ${tone === "warn" ? "is-warn" : tone === "err" ? "is-err" : ""}`}
        role="status"
      >
        <span className="u238-pu" aria-hidden="true" />
        <div className="u238-hd-copy">
          <b>{headline}</b>
          <small>{subtitle}</small>
        </div>
        {badge && <span className="u238-pill">{badge}</span>}
      </div>

      {rows.length > 0 && (
        <div className="u238-ls">
          {rows.map((row, rowIdx) => {
            const isOpen = !!openRows[row.id];
            const detailsId = `u238-hx-${uid}-${row.id}`;
            const tipId = `u238-tt-${uid}-${row.id}`;
            const activeTip =
              hovered && hovered.rowId === row.id ? row.bars[hovered.index] ?? null : null;
            const rawPct =
              hovered && hovered.rowId === row.id && row.bars.length > 0
                ? ((hovered.index + 0.5) / row.bars.length) * 100
                : 50;
            const tipEdge = rawPct < 24 ? "is-left" : rawPct > 76 ? "is-right" : "";
            const tipStyle = tipEdge === "" ? { left: `${rawPct}%` } : undefined;

            return (
              <div key={row.id} className={`u238-it ${isOpen ? "is-open" : ""}`}>
                <div className="u238-tp">
                  <button
                    type="button"
                    className="u238-nm"
                    aria-expanded={isOpen}
                    aria-controls={detailsId}
                    onClick={() =>
                      setOpenRows((prev) => ({
                        ...prev,
                        [row.id]: !prev[row.id],
                      }))
                    }
                  >
                    <svg viewBox="0 0 9 9" aria-hidden="true">
                      <path
                        d="M3 1.5l3 3-3 3"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.6"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                    <span>{row.name}</span>
                  </button>
                  <em>{row.metric}</em>
                </div>

                {row.bars.length > 0 && (
                  <div
                    className="u238-bar-wrap"
                    onPointerLeave={() => setHovered((cur) => (cur?.rowId === row.id ? null : cur))}
                  >
                    {activeTip && (
                      <div
                        id={tipId}
                        className={`u238-tt ${tipEdge}`.trim()}
                        role="tooltip"
                        style={tipStyle}
                      >
                        <b>{activeTip.heading}</b>
                        <span>{activeTip.detail}</span>
                      </div>
                    )}
                    <div className="u238-bar">
                      {row.bars.map((cell, barIdx) => {
                        const cls =
                          cell.tone === "warn"
                            ? "w"
                            : cell.tone === "err"
                              ? "e"
                              : cell.tone === "muted"
                                ? "m"
                                : "";
                        const isActiveBar =
                          hovered !== null &&
                          hovered.rowId === row.id &&
                          hovered.index === barIdx;
                        const isDim =
                          hovered !== null &&
                          hovered.rowId === row.id &&
                          hovered.index !== barIdx;
                        return (
                          <button
                            key={cell.id}
                            type="button"
                            className={`${cls} ${isDim ? "is-hl" : ""}`.trim()}
                            aria-label={`${cell.heading}: ${cell.detail}`}
                            aria-describedby={isActiveBar ? tipId : undefined}
                            style={
                              {
                                "--d": `${(barIdx * 0.018 + rowIdx * 0.06).toFixed(3)}s`,
                              } as CSSProperties
                            }
                            onPointerEnter={() => setHovered({ rowId: row.id, index: barIdx })}
                            onFocus={() => setHovered({ rowId: row.id, index: barIdx })}
                            onKeyDown={(e) => {
                              if (e.key === "Escape" && isActiveBar) {
                                e.preventDefault();
                                setHovered(null);
                              }
                            }}
                            onBlur={() =>
                              setHovered((cur) =>
                                cur?.rowId === row.id && cur.index === barIdx ? null : cur,
                              )
                            }
                          />
                        );
                      })}
                    </div>
                    <div className="u238-ax">
                      <span>{row.leftAxis}</span>
                      <span>{row.rightAxis}</span>
                    </div>
                  </div>
                )}

                <div id={detailsId} className="u238-hx" aria-hidden={!isOpen}>
                  <div>
                    {row.notes.map((note) => (
                      <p key={note.id}>
                        <i style={{ background: DOT_COLOR[note.tone] }} aria-hidden="true" />
                        <span>{note.text}</span>
                        {note.tag && <small data-tone={note.tone}>{note.tag}</small>}
                      </p>
                    ))}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
