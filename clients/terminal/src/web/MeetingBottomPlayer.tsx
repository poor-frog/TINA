"use client";
/** MeetingBottomPlayer — Studio-style docked bottom audio transport bar wired to TINA's real
 *  multi-fragment recording streams (`/api/recordings/{id}/master?type=audio`), with playback speed,
 *  ±10s jump, scrubber, loop region, chapter rail, download, and copy transcript. */
import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { WebIcon } from "./Icons";
import { LucianChapterRail, type ChapterRailItem } from "./lucian/LucianChapterRail";
import { LucianAudioLoopRegion } from "./lucian/LucianAudioLoopRegion";
import type { MeetingAudioFragment, MeetingAudioPlayerHandle, MeetingAudioPosition } from "../canvas/MeetingAudioPlayer";
import styles from "./meetingDetail.module.css";

const SPEEDS = [1, 1.25, 1.5, 2] as const;
const SPEED_STORAGE_KEY = "tina.web.audioPlayer.speed";
const MUTED_STORAGE_KEY = "tina.web.audioPlayer.muted";

function readStoredSpeed(): (typeof SPEEDS)[number] | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = Number(window.localStorage.getItem(SPEED_STORAGE_KEY));
    return SPEEDS.includes(raw as (typeof SPEEDS)[number]) ? (raw as (typeof SPEEDS)[number]) : null;
  } catch {
    return null;
  }
}

function readStoredMuted(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(MUTED_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return null;
  } catch {
    return null;
  }
}

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const totalSec = Math.floor(seconds);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export interface PlayerSentimentMarker {
  id: string;
  seconds: number;
  time: string;
  polarity: "positive" | "negative";
  reason: string;
  segmentId?: string;
}

export interface MeetingBottomPlayerHandle extends MeetingAudioPlayerHandle {
  togglePlay(): void;
  seekVirtual?(seconds: number, autoPlay?: boolean): void;
}

export const MeetingBottomPlayer = forwardRef<
  MeetingBottomPlayerHandle,
  {
    fragments: MeetingAudioFragment[];
    audioLoading: boolean;
    audioMessage: string;
    isLive: boolean;
    fallbackDurationSec: number;
    copiedTranscript: boolean;
    chapters?: ChapterRailItem[];
    sentimentMarkers?: PlayerSentimentMarker[];
    onSelectChapter?: (chapter: ChapterRailItem) => void;
    onSelectSentimentMarker?: (marker: PlayerSentimentMarker) => void;
    onCopyTranscript: () => void;
    onPositionChange?: (position: MeetingAudioPosition) => void;
    onPlayingChange?: (playing: boolean) => void;
  }
>(function MeetingBottomPlayer(
  {
    fragments,
    audioLoading,
    audioMessage,
    isLive,
    fallbackDurationSec,
    copiedTranscript,
    chapters = [],
    sentimentMarkers = [],
    onSelectChapter,
    onSelectSentimentMarker,
    onCopyTranscript,
    onPositionChange,
    onPlayingChange,
  },
  ref,
) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const pendingSeek = useRef<number | null>(null);
  const playAfterLoad = useRef(false);
  const wantPlayingRef = useRef(false);
  const switchingFragmentRef = useRef(false);
  const playGenRef = useRef(0);

  const [fragmentIndex, setFragmentIndex] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [durations, setDurations] = useState<number[]>(() => fragments.map((f) => f.duration || 0));
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [error, setError] = useState("");
  const [openDrawer, setOpenDrawer] = useState<"chapters" | "loop" | null>(null);
  const [activeChapterIdx, setActiveChapterIdx] = useState(0);
  const [loopActive, setLoopActive] = useState(false);
  const [loopStartPct, setLoopStartPct] = useState(20);
  const [loopEndPct, setLoopEndPct] = useState(65);

  useEffect(() => {
    const storedSpeed = readStoredSpeed();
    if (storedSpeed != null) setSpeed(storedSpeed);
    const storedMuted = readStoredMuted();
    if (storedMuted != null) setMuted(storedMuted);
  }, []);

  useEffect(() => {
    pendingSeek.current = null;
    playAfterLoad.current = false;
    wantPlayingRef.current = false;
    switchingFragmentRef.current = false;
    playGenRef.current++;
    if (audioRef.current) {
      audioRef.current.pause();
    }
    setFragmentIndex(0);
    setCurrentTime(0);
    setPlaying(false);
    setLoading(false);
    setLoopActive(false);
    setActiveChapterIdx(0);
    setError("");
    setDurations(fragments.map((f) => f.duration || 0));
  }, [fragments]);

  const onPlayingChangeRef = useRef(onPlayingChange);
  onPlayingChangeRef.current = onPlayingChange;

  useEffect(() => {
    onPlayingChange?.(playing);
  }, [onPlayingChange, playing]);

  useEffect(() => {
    return () => {
      playGenRef.current++;
      wantPlayingRef.current = false;
      playAfterLoad.current = false;
      switchingFragmentRef.current = false;
      onPlayingChangeRef.current?.(false);
      const audio = audioRef.current;
      if (audio) {
        audio.pause();
        audio.removeAttribute("src");
        try {
          audio.load();
        } catch {
          /* ignore media teardown error */
        }
      }
    };
  }, []);

  const fragment = fragments[fragmentIndex];
  const src = fragment?.src ?? "";
  const hasAudio = fragments.length > 0 && !!src;

  const offset = useMemo(
    () => durations.slice(0, fragmentIndex).reduce((sum, d) => sum + d, 0),
    [durations, fragmentIndex],
  );
  const totalDuration = useMemo(() => {
    const sum = durations.reduce((acc, d) => acc + d, 0);
    return sum > 0 ? sum : fallbackDurationSec;
  }, [durations, fallbackDurationSec]);

  const virtualTime = offset + currentTime;
  const progress = totalDuration > 0 ? Math.min(100, Math.max(0, (virtualTime / totalDuration) * 100)) : 0;

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = speed;
  }, [speed, fragmentIndex, hasAudio]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.muted = muted;
  }, [muted, fragmentIndex, hasAudio]);

  const reportPosition = (index: number, seconds: number) => {
    const base = durations.slice(0, index).reduce((sum, d) => sum + d, 0);
    onPositionChange?.({ fragmentIndex: index, secondsInFragment: seconds, virtualTime: base + seconds });
  };

  const playElement = (audio: HTMLAudioElement) => {
    const gen = ++playGenRef.current;
    wantPlayingRef.current = true;
    setError("");
    audio.playbackRate = speed;
    audio.muted = muted;
    void audio
      .play()
      .then(() => {
        if (gen !== playGenRef.current) return;
        setPlaying(true);
      })
      .catch((err: unknown) => {
        if (gen !== playGenRef.current) return;
        // Rapid scrub / fragment switch / pause aborts the previous play() promise — not an error.
        if ((err instanceof DOMException || err instanceof Error) && err.name === "AbortError") {
          if (!switchingFragmentRef.current && audio.paused) {
            wantPlayingRef.current = false;
            setPlaying(false);
          }
          return;
        }
        wantPlayingRef.current = false;
        setPlaying(false);
        setError("Audio playback was blocked or unavailable.");
      });
  };

  const seekToFragment = (index: number, seconds: number) => {
    const audio = audioRef.current;
    if (!audio || index < 0 || index >= fragments.length || !Number.isFinite(seconds) || seconds < 0) return;
    const limit = durations[index] > 0 ? Math.max(0, durations[index] - 0.05) : seconds;
    const target = Math.min(seconds, limit);
    setError("");
    wantPlayingRef.current = true;
    reportPosition(index, target);
    if (index !== fragmentIndex) {
      pendingSeek.current = target;
      playAfterLoad.current = true;
      switchingFragmentRef.current = true;
      setLoading(true);
      setFragmentIndex(index);
      return;
    }
    if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
      pendingSeek.current = target;
      playAfterLoad.current = true;
      setLoading(true);
      if (audio.error || audio.networkState === HTMLMediaElement.NETWORK_EMPTY) {
        try {
          audio.load();
        } catch {
          /* ignore media reload error */
        }
      }
      return;
    }
    audio.currentTime = target;
    setCurrentTime(target);
    playElement(audio);
  };

  const seekVirtual = (rawValue: number, autoPlay?: boolean) => {
    if (!hasAudio) return;
    const audio = audioRef.current;
    if (!audio) return;
    const shouldPlay = autoPlay ?? wantPlayingRef.current;
    if (autoPlay !== undefined) wantPlayingRef.current = autoPlay;

    const clamped = Math.min(totalDuration > 0 ? totalDuration : rawValue, Math.max(0, rawValue));
    const hasKnownDurations = durations.some((d) => d > 0);
    let targetIndex = fragmentIndex;
    let target = clamped;

    if (hasKnownDurations) {
      let remaining = clamped;
      targetIndex = durations.length - 1;
      for (let index = 0; index < durations.length; index++) {
        const dur = durations[index] > 0 ? durations[index] : 0;
        if (index === durations.length - 1) {
          targetIndex = index;
          target = dur > 0 ? Math.min(Math.max(0, remaining), Math.max(0, dur - 0.05)) : Math.max(0, remaining);
          break;
        }
        if (dur > 0 && remaining < dur) {
          targetIndex = index;
          target = Math.max(0, remaining);
          break;
        }
        remaining -= dur;
      }
    }

    reportPosition(targetIndex, target);
    if (targetIndex !== fragmentIndex) {
      pendingSeek.current = target;
      playAfterLoad.current = shouldPlay;
      switchingFragmentRef.current = true;
      setCurrentTime(target);
      setFragmentIndex(targetIndex);
      setLoading(true);
    } else if (audio.readyState < HTMLMediaElement.HAVE_METADATA) {
      pendingSeek.current = target;
      playAfterLoad.current = shouldPlay;
      setLoading(true);
      if (audio.error || audio.networkState === HTMLMediaElement.NETWORK_EMPTY) {
        try {
          audio.load();
        } catch {
          /* ignore media reload error */
        }
      }
    } else {
      audio.currentTime = target;
      setCurrentTime(target);
      if (shouldPlay && audio.paused) {
        playElement(audio);
      }
    }
  };

  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio || !hasAudio) return;
    if (playing || wantPlayingRef.current || playAfterLoad.current) {
      wantPlayingRef.current = false;
      playAfterLoad.current = false;
      switchingFragmentRef.current = false;
      playGenRef.current++;
      audio.pause();
      setPlaying(false);
      setLoading(false);
    } else {
      playElement(audio);
    }
  };

  useImperativeHandle(
    ref,
    () => ({ seekToFragment, seekVirtual, togglePlay }),
    [fragmentIndex, fragments, durations, playing, hasAudio, speed, muted, totalDuration, onPositionChange],
  );

  const onLoadedMetadata = (event: SyntheticEvent<HTMLAudioElement>) => {
    const audio = event.currentTarget;
    const duration = Number.isFinite(audio.duration) ? audio.duration : 0;
    if (duration > 0) {
      setDurations((cur) => cur.map((val, i) => (i === fragmentIndex ? duration : val)));
    }
    audio.playbackRate = speed;
    audio.muted = muted;
    switchingFragmentRef.current = false;
    setLoading(false);
    setError("");
    if (pendingSeek.current !== null) {
      const rawTarget = pendingSeek.current;
      pendingSeek.current = null;
      const target = duration > 0 ? Math.min(Math.max(0, rawTarget), Math.max(0, duration - 0.05)) : Math.max(0, rawTarget);
      audio.currentTime = target;
      setCurrentTime(target);
      reportPosition(fragmentIndex, target);
      if (playAfterLoad.current) {
        playAfterLoad.current = false;
        if (wantPlayingRef.current) {
          playElement(audio);
        }
      }
    }
  };

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(speed);
    const next = SPEEDS[(idx + 1) % SPEEDS.length];
    setSpeed(next);
    try {
      window.localStorage.setItem(SPEED_STORAGE_KEY, String(next));
    } catch {
      /* ignore storage errors */
    }
  };

  const statusNote = error
    ? error
    : isLive
      ? "Recording in progress"
      : audioLoading
        ? "Preparing recording…"
        : !hasAudio
          ? audioMessage || "No audio recording"
          : "";

  return (
    <footer className={styles.playerBar} aria-label="Meeting recording player">
      {hasAudio && (
        <audio
          ref={audioRef}
          src={src}
          muted={muted}
          preload="metadata"
          onLoadedMetadata={onLoadedMetadata}
          onTimeUpdate={(e) => {
            if (switchingFragmentRef.current) return;
            const sec = e.currentTarget.currentTime;
            const nextVirtual = offset + sec;
            if (loopActive && totalDuration > 0) {
              const loopStartSec = (loopStartPct / 100) * totalDuration;
              const loopEndSec = (loopEndPct / 100) * totalDuration;
              if (nextVirtual >= loopEndSec && loopEndSec > loopStartSec) {
                seekVirtual(loopStartSec, true);
                return;
              }
            }
            setCurrentTime(sec);
            reportPosition(fragmentIndex, sec);
            if (chapters.length > 0) {
              let idx = 0;
              for (let i = 0; i < chapters.length; i++) {
                if (nextVirtual >= chapters[i].seconds) idx = i;
              }
              setActiveChapterIdx(idx);
            }
          }}
          onCanPlay={() => {
            setLoading(false);
            setError("");
          }}
          onWaiting={() => setLoading(true)}
          onStalled={() => setLoading(false)}
          onPlaying={() => {
            setLoading(false);
            setPlaying(true);
          }}
          onPlay={() => setPlaying(true)}
          onPause={() => {
            setPlaying(false);
            if (!switchingFragmentRef.current) {
              wantPlayingRef.current = false;
            }
          }}
          onEnded={() => {
            if (loopActive && totalDuration > 0 && loopEndPct > loopStartPct) {
              const fragDur = durations[fragmentIndex] || audioRef.current?.duration || 0;
              const fragmentEndVirtual = offset + (Number.isFinite(fragDur) ? fragDur : 0);
              const loopEndSec = (loopEndPct / 100) * totalDuration;
              if (fragmentIndex === fragments.length - 1 || fragmentEndVirtual >= loopEndSec - 0.1) {
                seekVirtual((loopStartPct / 100) * totalDuration, true);
                return;
              }
            }
            if (fragmentIndex < fragments.length - 1) {
              pendingSeek.current = 0;
              playAfterLoad.current = true;
              wantPlayingRef.current = true;
              switchingFragmentRef.current = true;
              setCurrentTime(0);
              setLoading(true);
              setFragmentIndex((i) => i + 1);
            } else {
              wantPlayingRef.current = false;
              setPlaying(false);
            }
          }}
          onError={() => {
            pendingSeek.current = null;
            playAfterLoad.current = false;
            wantPlayingRef.current = false;
            switchingFragmentRef.current = false;
            setLoading(false);
            setPlaying(false);
            setError("Recording could not be loaded.");
          }}
        />
      )}

      {openDrawer && (
        <div className={styles.playerDrawer} role="region" aria-label={openDrawer === "chapters" ? "Meeting chapter rail" : "Audio loop region editor"}>
          <div className={styles.playerDrawerHead}>
            <span>
              {openDrawer === "chapters"
                ? chapters.length > 0 && sentimentMarkers.length > 0
                  ? `Chapters (${chapters.length}) · Hotspots (${sentimentMarkers.length})`
                  : chapters.length > 0
                    ? `Chapters (${chapters.length})`
                    : `Sentiment Hotspots (${sentimentMarkers.length})`
                : "Audio loop region"}
            </span>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="Close audio drawer"
              onClick={() => setOpenDrawer(null)}
            >
              <WebIcon name="close" size={14} />
            </button>
          </div>
          {openDrawer === "chapters" ? (
            <>
              {chapters.length > 0 && (
                <LucianChapterRail
                  chapters={chapters}
                  activeIndex={activeChapterIdx}
                  onSelect={(chapter, idx) => {
                    setActiveChapterIdx(idx);
                    if (onSelectChapter) {
                      onSelectChapter(chapter);
                    } else if (hasAudio) {
                      seekVirtual(chapter.seconds);
                    }
                  }}
                />
              )}
              {sentimentMarkers.length > 0 && (
                <div className={styles.playerMomentsBlock} aria-label="Sentiment hotspots">
                  {chapters.length > 0 && <span className={styles.playerMomentsTitle}>Sentiment hotspots</span>}
                  <div className={styles.playerMomentsList}>
                    {sentimentMarkers.map((mk) => (
                      <button
                        key={mk.id}
                        type="button"
                        className={`${styles.playerMomentChip} ${mk.polarity === "positive" ? styles.playerMomentChipPos : styles.playerMomentChipNeg}`}
                        title={`${mk.polarity === "positive" ? "Positive" : "Negative"} · ${mk.reason}`}
                        onClick={() => {
                          if (onSelectSentimentMarker) {
                            onSelectSentimentMarker(mk);
                          } else if (hasAudio) {
                            seekVirtual(mk.seconds, true);
                          }
                        }}
                      >
                        <span
                          className={`${styles.sentimentDot} ${mk.polarity === "positive" ? styles.sentimentDotPos : styles.sentimentDotNeg}`}
                          aria-hidden="true"
                        />
                        <b>{mk.time || formatClock(mk.seconds)}</b>
                        <span>{mk.reason}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <LucianAudioLoopRegion
              durationSec={totalDuration}
              currentSec={virtualTime}
              hasAudio={hasAudio}
              loopActive={loopActive}
              startPct={loopStartPct}
              endPct={loopEndPct}
              onChangeRange={(s, e) => {
                setLoopStartPct(s);
                setLoopEndPct(e);
              }}
              onToggleLoop={() => {
                const next = !loopActive;
                setLoopActive(next);
                if (next && hasAudio && totalDuration > 0) {
                  const startSec = (loopStartPct / 100) * totalDuration;
                  seekVirtual(startSec, true);
                }
              }}
            />
          )}
        </div>
      )}

      {/* Full-width top-edge scrubber */}
      <div className={styles.scrubberWrap}>
        <div className={styles.scrubberTrack} aria-hidden="true">
          <span className={styles.scrubberFill} style={{ width: `${progress}%` }} />
          {totalDuration > 0 &&
            chapters.map((ch) => {
              const pct = Math.min(99, Math.max(1, (ch.seconds / totalDuration) * 100));
              return <span key={ch.id} className={styles.chapterTick} style={{ left: `${pct}%` }} />;
            })}
        </div>
        {totalDuration > 0 && sentimentMarkers.length > 0 && (
          <div className={styles.scrubberMarkers} aria-hidden="true">
            {sentimentMarkers.map((mk) => {
              const pct = Math.min(99, Math.max(1, (mk.seconds / totalDuration) * 100));
              return (
                <span
                  key={mk.id}
                  data-sentiment-marker={mk.polarity}
                  className={`${styles.sentimentTick} ${mk.polarity === "positive" ? styles.sentimentTickPos : styles.sentimentTickNeg}`}
                  style={{ left: `${pct}%` }}
                />
              );
            })}
          </div>
        )}
        <input
          className={styles.scrubberRange}
          type="range"
          min={0}
          max={totalDuration || 1}
          step={0.1}
          value={Math.min(virtualTime, totalDuration || virtualTime)}
          aria-label="Seek in meeting recording"
          disabled={!hasAudio || !totalDuration}
          onChange={(e) => seekVirtual(Number(e.currentTarget.value))}
        />
      </div>

      <div className={styles.playerLeft}>
        <span>
          {formatClock(virtualTime)}{" "}
          <span className={styles.playerTotal}>/ {formatClock(totalDuration)}</span>
        </span>
        {statusNote && (
          <span className={styles.playerStatus} role="status">
            {statusNote}
          </span>
        )}
      </div>

      <div className={styles.playerCenter}>
        <button
          type="button"
          className={styles.speedBtn}
          disabled={!hasAudio}
          onClick={cycleSpeed}
          aria-label={`Playback speed ${speed}x`}
          title="Change playback speed"
        >
          {speed}×
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          disabled={!hasAudio}
          aria-label="Rewind 10 seconds"
          title="Rewind 10 seconds"
          onClick={() => seekVirtual(virtualTime - 10)}
        >
          <WebIcon name="rotateCcw" size={17} />
        </button>

        <button
          type="button"
          className={styles.playBtn}
          disabled={!hasAudio || (loading && !playing)}
          aria-label={playing ? "Pause recording" : "Play recording"}
          onClick={togglePlay}
        >
          <WebIcon name={playing ? "pause" : "play"} size={15} />
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          disabled={!hasAudio}
          aria-label="Forward 10 seconds"
          title="Forward 10 seconds"
          onClick={() => seekVirtual(virtualTime + 10)}
        >
          <WebIcon name="rotateCw" size={17} />
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          disabled={!hasAudio}
          aria-label={muted ? "Unmute recording" : "Mute recording"}
          title={muted ? "Unmute" : "Mute"}
          onClick={() => {
            const audio = audioRef.current;
            if (!audio) return;
            const next = !muted;
            audio.muted = next;
            setMuted(next);
            try {
              window.localStorage.setItem(MUTED_STORAGE_KEY, String(next));
            } catch {
              /* ignore storage errors */
            }
          }}
        >
          <WebIcon name={muted ? "volumeX" : "volume"} size={16} />
        </button>

        {hasAudio ? (
          <a
            href={src}
            download
            className={styles.iconBtn}
            aria-label="Download recording audio"
            title="Download recording"
          >
            <WebIcon name="download" size={16} />
          </a>
        ) : (
          <button
            type="button"
            className={styles.iconBtn}
            disabled
            aria-label="Download recording unavailable"
          >
            <WebIcon name="download" size={16} />
          </button>
        )}
      </div>

      <div className={styles.playerRight}>
        {(chapters.length > 0 || sentimentMarkers.length > 0) && (
          <button
            type="button"
            className={`${styles.iconBtn} ${openDrawer === "chapters" ? styles.iconBtnActive : ""}`}
            aria-label={chapters.length > 0 ? "Toggle chapter rail" : "Toggle sentiment hotspots"}
            aria-expanded={openDrawer === "chapters"}
            title={
              chapters.length > 0 && sentimentMarkers.length > 0
                ? "Chapters & sentiment hotspots"
                : chapters.length > 0
                  ? "Chapters"
                  : "Sentiment hotspots"
            }
            onClick={() => setOpenDrawer((cur) => (cur === "chapters" ? null : "chapters"))}
          >
            <WebIcon name="listChecks" size={16} />
          </button>
        )}

        <button
          type="button"
          className={`${styles.iconBtn} ${openDrawer === "loop" || loopActive ? styles.iconBtnActive : ""}`}
          aria-label="Audio loop region"
          aria-expanded={openDrawer === "loop"}
          title={loopActive ? "Audio loop active" : "Loop audio region"}
          onClick={() => setOpenDrawer((cur) => (cur === "loop" ? null : "loop"))}
        >
          <WebIcon name="refresh" size={15} />
        </button>

        <button
          type="button"
          className={styles.iconBtn}
          aria-label="Copy transcript"
          title={copiedTranscript ? "Transcript copied" : "Copy full transcript"}
          onClick={onCopyTranscript}
        >
          <WebIcon name={copiedTranscript ? "check" : "copy"} size={16} />
        </button>
      </div>
    </footer>
  );
});
