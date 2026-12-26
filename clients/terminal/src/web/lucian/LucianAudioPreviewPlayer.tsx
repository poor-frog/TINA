"use client";
// Lucian UX/UI Prompt #007 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#007
import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type MutableRefObject } from "react";
import "./lucian-007.css";

const PLAY_PTS = [
  [[13, 8], [22.5, 13.6], [22.5, 26.4], [13, 32]],
  [[22.5, 13.6], [32, 20], [32, 20], [22.5, 26.4]],
] as const;

const PAUSE_PTS = [
  [[11, 9], [17, 9], [17, 31], [11, 31]],
  [[23, 9], [29, 9], [29, 31], [23, 31]],
] as const;

const BAR_COUNT = 36;

function formatSeconds(sec: number): string {
  const safe = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

function pointsFor(t: number): [string, string] {
  const pair = [0, 1].map((k) =>
    PLAY_PTS[k]
      .map((p, j) => {
        const q = PAUSE_PTS[k][j];
        return `${(p[0] + (q[0] - p[0]) * t).toFixed(2)},${(p[1] + (q[1] - p[1]) * t).toFixed(2)}`;
      })
      .join(" "),
  );
  return [pair[0]!, pair[1]!];
}

/**
 * Morphing Play–Pause audio preview player (#007) bound to a real HTMLAudioElement.
 * Splits the play triangle into two pause bars while progress ring & seekable waveform track playback.
 */
export function LucianAudioPreviewPlayer({
  src,
  audioRef,
  title,
  subtitle = "Preview plays in your browser only",
  ariaLabel = "TINA voice preview",
  onPlayingChange,
}: {
  src: string;
  audioRef: MutableRefObject<HTMLAudioElement | null>;
  title: string;
  subtitle?: string;
  ariaLabel?: string;
  onPlayingChange?: (playing: boolean) => void;
}) {
  const uid = useId().replace(/:/g, "");
  const gradId = `u007-g-${uid}`;
  const leftPolyRef = useRef<SVGPolygonElement | null>(null);
  const rightPolyRef = useRef<SVGPolygonElement | null>(null);
  const waveRef = useRef<HTMLDivElement | null>(null);
  const shapeRef = useRef(0);
  const morphRafRef = useRef(0);
  const tickRafRef = useRef(0);

  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  const bars = useMemo(
    () =>
      Array.from({ length: BAR_COUNT }, (_, i) => {
        const h = 30 + Math.abs(Math.sin(i * 0.9) * 46 + Math.sin(i * 0.37) * 24);
        return {
          h: Math.min(100, Math.round(h)),
          d: Number(((i % 7) / 7).toFixed(2)),
        };
      }),
    [],
  );

  const drawShape = useCallback((t: number) => {
    const [leftPts, rightPts] = pointsFor(t);
    leftPolyRef.current?.setAttribute("points", leftPts);
    rightPolyRef.current?.setAttribute("points", rightPts);
  }, []);

  const morphTo = useCallback(
    (target: 0 | 1) => {
      if (morphRafRef.current) {
        window.cancelAnimationFrame(morphRafRef.current);
        morphRafRef.current = 0;
      }
      const reduced =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (reduced) {
        shapeRef.current = target;
        drawShape(target);
        return;
      }
      const from = shapeRef.current;
      const start = performance.now();
      const dur = 420;
      const step = (now: number) => {
        const x = Math.max(0, Math.min(1, (now - start) / dur));
        const eased = 1 + 2.2 * Math.pow(x - 1, 3) + 1.2 * Math.pow(x - 1, 2);
        shapeRef.current = from + (target - from) * eased;
        drawShape(shapeRef.current);
        if (x < 1) {
          morphRafRef.current = window.requestAnimationFrame(step);
        } else {
          morphRafRef.current = 0;
        }
      };
      morphRafRef.current = window.requestAnimationFrame(step);
    },
    [drawShape],
  );

  useEffect(() => {
    drawShape(0);
    return () => {
      if (morphRafRef.current) window.cancelAnimationFrame(morphRafRef.current);
      if (tickRafRef.current) window.cancelAnimationFrame(tickRafRef.current);
    };
  }, [drawShape]);

  useEffect(() => {
    morphTo(playing ? 1 : 0);
  }, [playing, morphTo]);

  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;

  useEffect(() => {
    onPlayingChangeRef.current?.(playing);
  }, [playing]);

  useEffect(() => {
    return () => {
      onPlayingChangeRef.current?.(false);
    };
  }, []);

  useEffect(() => {
    const el = audioRef.current;
    setCurrentTime(0);
    setDuration(0);
    // Sync from the live audio element rather than blindly forcing `false` so parent
    // auto-play (`audio.current?.play()`) triggered on the same render commit isn't clobbered.
    setPlaying(Boolean(el && !el.paused && !el.ended));
  }, [src, audioRef]);

  useEffect(() => {
    if (!playing) return;
    const loop = () => {
      const el = audioRef.current;
      if (el && !el.paused) {
        setCurrentTime(el.currentTime || 0);
        if (Number.isFinite(el.duration) && el.duration > 0) {
          setDuration(el.duration);
        }
        tickRafRef.current = window.requestAnimationFrame(loop);
      } else {
        tickRafRef.current = 0;
      }
    };
    tickRafRef.current = window.requestAnimationFrame(loop);
    return () => {
      if (tickRafRef.current) window.cancelAnimationFrame(tickRafRef.current);
    };
  }, [playing, src, audioRef]);

  const togglePlayback = () => {
    const el = audioRef.current;
    if (!el) return;
    if (el.paused) {
      if (Number.isFinite(el.duration) && el.duration > 0 && el.currentTime >= el.duration - 0.05) {
        el.currentTime = 0;
      }
      void el.play().catch(() => {
        /* browser autoplay restriction handled by caller */
      });
    } else {
      el.pause();
    }
  };

  const seekByFraction = (fraction: number) => {
    const el = audioRef.current;
    if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return;
    const clamped = Math.max(0, Math.min(1, fraction));
    const nextTime = clamped * el.duration;
    el.currentTime = nextTime;
    setCurrentTime(nextTime);
  };

  const seekAtClientX = (clientX: number) => {
    const wave = waveRef.current;
    if (!wave) return;
    const rect = wave.getBoundingClientRect();
    if (rect.width <= 0) return;
    seekByFraction((clientX - rect.left) / rect.width);
  };

  const progress = duration > 0 ? Math.max(0, Math.min(1, currentTime / duration)) : 0;
  const activeBarCount = Math.round(progress * BAR_COUNT);
  const [initLeft, initRight] = pointsFor(0);

  return (
    <div
      className={`ux u007 ${playing ? "is-play" : ""}`}
      style={{ "--p": progress.toFixed(4) } as CSSProperties}
      data-testid="lucian-audio-preview"
    >
      <audio
        ref={audioRef}
        src={src}
        preload="metadata"
        aria-label={ariaLabel}
        className="u007-audio-hidden"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onTimeUpdate={(e) => {
          setCurrentTime(e.currentTarget.currentTime || 0);
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEmptied={() => {
          setCurrentTime(0);
          setDuration(0);
          setPlaying(false);
        }}
        onError={() => setPlaying(false)}
        onEnded={(e) => {
          setPlaying(false);
          const d = e.currentTarget.duration;
          const end = Number.isFinite(d) && d > 0 ? d : e.currentTarget.currentTime;
          if (end > 0) {
            setDuration(end);
            setCurrentTime(end);
          }
        }}
      />

      <div className="u007-disc">
        <svg className="u007-ring" viewBox="0 0 68 68" aria-hidden="true">
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="var(--grad1)" />
              <stop offset="1" stopColor="var(--grad2)" />
            </linearGradient>
          </defs>
          <circle className="u007-track" cx="34" cy="34" r="31" />
          <circle className="u007-arc" cx="34" cy="34" r="31" style={{ stroke: `url(#${gradId})` }} />
        </svg>
        <span className="u007-pulse" aria-hidden="true" />
        <button
          type="button"
          className="u007-btn"
          aria-label={playing ? "Pause preview" : "Play preview"}
          aria-pressed={playing}
          onClick={togglePlayback}
        >
          <svg viewBox="0 0 40 40" aria-hidden="true">
            <polygon ref={leftPolyRef} className="u007-l" points={initLeft} />
            <polygon ref={rightPolyRef} className="u007-r" points={initRight} />
          </svg>
        </button>
      </div>

      <div className="u007-body">
        <div className="u007-meta">
          <div className="u007-info">
            <b>{title}</b>
            <span>{subtitle}</span>
          </div>
          <div className="u007-time">
            <b className="u007-now">{formatSeconds(currentTime)}</b>
            <span>/</span>
            <span>{duration > 0 ? formatSeconds(duration) : "--:--"}</span>
          </div>
        </div>

        <div
          ref={waveRef}
          className="u007-wave"
          role="slider"
          tabIndex={0}
          aria-label="Preview playback position"
          aria-valuemin={0}
          aria-valuemax={Math.max(1, Math.round(duration))}
          aria-valuenow={Math.round(currentTime)}
          aria-valuetext={`${formatSeconds(currentTime)} of ${duration > 0 ? formatSeconds(duration) : "preview"}`}
          onPointerDown={(e) => {
            try {
              e.currentTarget.setPointerCapture?.(e.pointerId);
            } catch {
              /* ignore synthetic environments */
            }
            seekAtClientX(e.clientX);
          }}
          onPointerMove={(e) => {
            if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
              seekAtClientX(e.clientX);
            }
          }}
          onKeyDown={(e) => {
            const el = audioRef.current;
            if (!el || !Number.isFinite(el.duration) || el.duration <= 0) return;
            const step = 2;
            let next: number | null = null;
            if (e.key === "ArrowRight" || e.key === "ArrowUp") next = Math.min(el.duration, el.currentTime + step);
            else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = Math.max(0, el.currentTime - step);
            else if (e.key === "Home") next = 0;
            else if (e.key === "End") next = el.duration;
            if (next !== null) {
              e.preventDefault();
              el.currentTime = next;
              setCurrentTime(next);
            }
          }}
        >
          {bars.map((bar, idx) => (
            <i
              key={idx}
              className={idx < activeBarCount ? "on" : undefined}
              style={{ "--h": bar.h, "--d": bar.d } as CSSProperties}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
