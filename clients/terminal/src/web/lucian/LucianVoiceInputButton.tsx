"use client";
// Lucian UX/UI Prompt #457 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#457
import { useEffect, useRef, useState } from "react";
import { Mic } from "lucide-react";
import { useShouldReduceMotion } from "@animate-ui/react/utils/motion";
import "./lucian-457.css";

const BAR_COUNT = 16;
const IDLE_W = 30;
const REC_W = 214;
const PILL_H = 30;

function formatElapsed(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

export interface LucianVoiceInputButtonProps {
  recording: boolean;
  disabled?: boolean;
  /** Optional real-time normalized [0..1] mic levels getter (read inside rAF with zero rerenders). */
  getLevels?: (barCount: number) => ArrayLike<number> | null;
  onToggle: () => void;
  onCancel?: () => void;
}

export function LucianVoiceInputButton({
  recording,
  disabled = false,
  getLevels,
  onToggle,
  onCancel,
}: LucianVoiceInputButtonProps) {
  const [elapsedSec, setElapsedSec] = useState(0);
  const reduced = useShouldReduceMotion();
  const waveRef = useRef<HTMLSpanElement>(null);
  const getLevelsRef = useRef(getLevels);
  getLevelsRef.current = getLevels;
  const onToggleRef = useRef(onToggle);
  onToggleRef.current = onToggle;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    const waveEl = waveRef.current;
    if (!recording) {
      setElapsedSec(0);
      if (waveEl) {
        Array.from(waveEl.children).forEach((child) => {
          (child as HTMLElement).style.transform = "scaleY(.12)";
        });
      }
      return;
    }

    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const clock = window.setInterval(() => {
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      setElapsedSec(Math.floor((now - t0) / 1000));
    }, 250);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        (onCancelRef.current ?? onToggleRef.current)();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const bars = waveEl ? (Array.from(waveEl.children) as HTMLElement[]) : [];
    const levels = bars.map(() => 0.12);
    let raf = 0;

    const stopWave = () => {
      if (raf) {
        window.cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    const tick = (now: number) => {
      raf = 0;
      if (document.visibilityState === "hidden") return;
      const realLevels = getLevelsRef.current?.(bars.length);
      if (realLevels && realLevels.length > 0) {
        // Real live microphone response: fast attack, gentle decay, flat resting baseline on silence.
        for (let i = 0; i < bars.length; i++) {
          const raw = Number(realLevels[i] ?? 0);
          const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0;
          const target = 0.12 + 0.88 * clamped;
          const coeff = target > levels[i] ? 0.44 : 0.22;
          levels[i] += (target - levels[i]) * coeff;
          bars[i].style.transform = `scaleY(${levels[i].toFixed(3)})`;
        }
      } else {
        // Calm subtle idle pulse only before the real mic analyser attaches (never fake speech spikes).
        const t = (now - t0) / 1000;
        const breathe = 0.04 * (0.5 + 0.5 * Math.sin(t * 2.2));
        for (let i = 0; i < bars.length; i++) {
          const mid = 1 - Math.abs(i - (bars.length - 1) / 2) / (bars.length / 2) * 0.45;
          const target = 0.12 + breathe * mid;
          levels[i] += (target - levels[i]) * 0.2;
          bars[i].style.transform = `scaleY(${levels[i].toFixed(3)})`;
        }
      }
      raf = window.requestAnimationFrame(tick);
    };

    const syncWave = () => {
      if (document.visibilityState !== "hidden" && !raf) {
        raf = window.requestAnimationFrame(tick);
      } else if (document.visibilityState === "hidden") {
        stopWave();
      }
    };

    if (reduced) {
      bars.forEach((bar, i) => {
        bar.style.transform = `scaleY(${(0.3 + 0.4 * Math.abs(Math.sin(i * 1.3))).toFixed(2)})`;
      });
    } else if (typeof window.requestAnimationFrame === "function" && bars.length > 0) {
      document.addEventListener("visibilitychange", syncWave);
      syncWave();
    }

    return () => {
      window.clearInterval(clock);
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("visibilitychange", syncWave);
      stopWave();
    };
  }, [recording, reduced]);

  return (
    <div className="ux u457" data-testid="lucian-voice-input">
      <div
        className="u457-p"
        data-s={recording ? "rec" : "idle"}
        style={
          {
            "--u457-w": `${recording ? REC_W : IDLE_W}px`,
            "--u457-h": `${PILL_H}px`,
          } as React.CSSProperties
        }
      >
        <div className="u457-rec" aria-hidden="true">
          <i className="u457-dot" />
          <span className="u457-tm">{formatElapsed(elapsedSec)}</span>
          <span ref={waveRef} className="u457-wv">
            {Array.from({ length: BAR_COUNT }, (_, idx) => (
              <i key={idx} />
            ))}
          </span>
        </div>

        <button
          type="button"
          className="u457-b"
          disabled={disabled}
          aria-label={recording ? "Stop dictation" : "Voice input"}
          title={recording ? "Stop dictation (Esc to cancel)" : "Dictate with microphone"}
          onClick={onToggle}
        >
          <Mic className="u457-mic" size={15} strokeWidth={1.75} aria-hidden="true" />
          <i className="u457-sq" aria-hidden="true" />
        </button>
      </div>
      <p className="u457-live" role="status">
        {recording ? "Listening" : ""}
      </p>
    </div>
  );
}
