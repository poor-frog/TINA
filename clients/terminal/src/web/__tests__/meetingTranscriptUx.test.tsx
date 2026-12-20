import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, screen, cleanup, act } from "@testing-library/react";
import { computeSegmentAudioSeeks } from "../MeetingDetailView";
import { MeetingSidePanel, type PlaybackClock } from "../MeetingSidePanel";
import { projectTranslationGroups } from "../../canvas/translationGroups";
import type { TranscriptLine } from "../../surfaces/meetingModel";
import type { MeetingAudioFragment } from "../../canvas/MeetingAudioPlayer";

function makeClock(initial: number | undefined): PlaybackClock & { set: (v: number | undefined) => void } {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => current,
    subscribe: (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    set: (v) => {
      current = v;
      for (const cb of listeners) cb();
    },
  };
}

describe("Meeting transcript UI/UX regression suite (Meeting 93)", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  const ORIGIN = 1_797_528_340_366; // 00:25:40.366 (recording start)
  const MEETING_START = 1_797_528_310_000; // 00:25:10.000 (30s earlier — room join)
  const FRAGMENTS: MeetingAudioFragment[] = [
    { src: "/api/recordings/1/media/master.webm", duration: 76, audioStartMs: ORIGIN, sessionUid: "sess-1" },
  ];
  const LINES: TranscriptLine[] = [
    // Starts 4.028s before recording origin, ends 4.447s into recording -> must be playable at 00:00
    { id: "seg-1", t: "00:25:36", speaker: "Quang Thanh", text: "một hai ba bốn năm sáu bảy tám", tsMs: ORIGIN - 4028, endTsMs: ORIGIN + 4447, completed: true, sessionUid: "sess-1" },
    // Starts 4.447s into recording, duration 8.308s -> displays 00:04 (not 00:25:44)
    { id: "seg-2", t: "00:25:44", speaker: "Quang Thanh", text: "và dựng ngay một cái tháp ống khói cao vút trên nóc", tsMs: ORIGIN + 4447, endTsMs: ORIGIN + 12755, completed: true, sessionUid: "sess-1" },
    // Entirely before recording origin -> stays disabled with explanatory title
    { id: "seg-0", t: "00:25:30", speaker: "Quang Thanh", text: "đoạn này trước khi ghi âm", tsMs: ORIGIN - 10000, endTsMs: ORIGIN - 5000, completed: true, sessionUid: "sess-1" },
  ];

  it("maps pre-origin overlapping leading segment to 0s with negative rawStartSec, and rejects fully pre-origin segments", () => {
    const seeks = computeSegmentAudioSeeks(LINES, FRAGMENTS);
    expect(seeks.has("seg-0")).toBe(false);

    const s1 = seeks.get("seg-1")!;
    expect(s1).toBeDefined();
    expect(s1.secondsInFragment).toBe(0);
    expect(s1.virtualStartSec).toBe(0);
    expect(s1.rawStartSec).toBeCloseTo(-4.028, 3);
    expect(s1.rawEndSec).toBeCloseTo(4.447, 3);

    const s2 = seeks.get("seg-2")!;
    expect(s2.virtualStartSec).toBeCloseTo(4.447, 3);
    expect(s2.virtualEndSec).toBeCloseTo(12.755, 3);
  });

  it("preserves endTsMs when projecting merged translation groups", () => {
    const projected = projectTranslationGroups(
      [
        { id: "a", text: "xin chào", tsMs: ORIGIN + 1000, endTsMs: ORIGIN + 3000, completed: true },
        { id: "b", text: "mọi người", tsMs: ORIGIN + 3000, endTsMs: ORIGIN + 6000, completed: true },
      ],
      [
        {
          group_id: "g1",
          members: [
            { segment_id: "a", source_text: "xin chào" },
            { segment_id: "b", source_text: "mọi người" },
          ],
          source_text: "xin chào mọi người",
          translated_text: "hello everyone",
          ready: true,
          speaker_id: "spk-1",
          speaker_name: "Quang Thanh",
          start_ms: ORIGIN + 1000,
          end_ms: ORIGIN + 6000,
          status: "complete",
        },
      ],
    );
    expect(projected).toHaveLength(1);
    expect(projected[0].endTsMs).toBe(ORIGIN + 6000);
  });

  it("drives karaoke off recording-aligned virtualSec (not meetingStartMs), renders full-contrast text when paused, shows relative times matching player, and supports word seek", () => {
    const seeks = computeSegmentAudioSeeks(LINES, FRAGMENTS);
    const playableIds = new Set(seeks.keys());
    const clock = makeClock(8.6); // ~50% through seg-2 (4.447..12.755)
    const onSeekVirtual = vi.fn();
    const onSegmentClick = vi.fn();

    const baseProps = {
      meetingId: "93",
      firstName: "Quang",
      meetingsOnly: false,
      sideTab: "transcript" as const,
      onSideTabChange: () => {},
      lines: LINES,
      processedNotes: [],
      voiceReplies: [],
      meetingStartMs: MEETING_START, // 30s earlier than recording origin!
      isLive: false,
      language: "bilingual" as const,
      translationSnapshot: null,
      translationError: "",
      onRetryTranslation: () => {},
      speakerFilter: "",
      trackerFilter: "",
      onClearSpeaker: () => {},
      onClearTracker: () => {},
      playableSegmentIds: playableIds,
      segmentAudioSpans: seeks,
      activeSegmentId: "seg-2",
      playbackClock: clock,
      onSegmentClick,
      onSeekVirtualSec: onSeekVirtual,
      pendingPrompt: null,
      onConsumePendingPrompt: () => {},
    };

    // 1. While playing: karaoke advances past the old stuck 5% floor (several words marked is-done).
    const { container, rerender } = render(<MeetingSidePanel {...baseProps} isAudioPlaying={true} />);
    expect(container.querySelector('[data-testid="lucian-read-aloud"]')).not.toBeNull();
    const doneWords = container.querySelectorAll(".u476-w.is-done");
    expect(doneWords.length).toBeGreaterThanOrEqual(4);

    // 2. Relative timestamps match MeetingBottomPlayer (00:00, 00:04) with wall-clock preserved in tooltip.
    const btn1 = screen.getByRole("button", { name: "Jump to 00:00" }) as HTMLButtonElement;
    expect(btn1.disabled).toBe(false);
    expect(btn1.title).toContain("00:25:36");
    expect(btn1.title).toContain("mid-segment");

    const btn2 = screen.getByRole("button", { name: "Jump to 00:04" }) as HTMLButtonElement;
    expect(btn2.disabled).toBe(false);
    expect(btn2.title).toContain("00:25:44");

    // Disabled pre-origin segment gets explanatory tooltip & aria-label.
    const btn0 = screen.getByRole("button", { name: "00:25:30 (audio unavailable)" }) as HTMLButtonElement;
    expect(btn0.disabled).toBe(true);
    expect(btn0.title).toContain("Audio not available");

    // 3. Clicking a word in the active row seeks into the middle of seg-2 (not back to row start).
    const allWords = Array.from(container.querySelectorAll(".u476-w"));
    fireEvent.click(allWords[6]);
    expect(onSeekVirtual).toHaveBeenCalledTimes(1);
    expect(onSeekVirtual.mock.calls[0][0]).toBeGreaterThan(6.5);
    expect(onSeekVirtual.mock.calls[0][0]).toBeLessThan(12.5);
    expect(onSegmentClick).not.toHaveBeenCalled();

    // 4. When paused (isAudioPlaying=false): karaoke unmounts so text stays crisp & un-dimmed.
    rerender(<MeetingSidePanel {...baseProps} isAudioPlaying={false} />);
    expect(container.querySelector('[data-testid="lucian-read-aloud"]')).toBeNull();
    expect(screen.getByText("và dựng ngay một cái tháp ống khói cao vút trên nóc")).toBeTruthy();

    // 5. Leading partial segment karaoke at t=0 starts midway (~47.5%) instead of 0%.
    act(() => clock.set(0));
    rerender(<MeetingSidePanel {...baseProps} activeSegmentId="seg-1" isAudioPlaying={true} />);
    const seg1Done = container.querySelectorAll(".u476-w.is-done");
    expect(seg1Done.length).toBeGreaterThanOrEqual(2);
  });

  it("auto-scrolls active playing segment into view and pauses auto-scroll right after manual wheel scroll", () => {
    const seeks = computeSegmentAudioSeeks(LINES, FRAGMENTS);
    const playableIds = new Set(seeks.keys());
    const clock = makeClock(0);
    const scrollToSpy = vi.fn();

    const { container, rerender } = render(
      <MeetingSidePanel
        meetingId="93"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => {}}
        lines={LINES}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => {}}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => {}}
        onClearTracker={() => {}}
        playableSegmentIds={playableIds}
        segmentAudioSpans={seeks}
        activeSegmentId="seg-1"
        isAudioPlaying={true}
        playbackClock={clock}
        pendingPrompt={null}
        onConsumePendingPrompt={() => {}}
      />,
    );

    const scrollEl = container.querySelector('[class*="transcriptScroll"]') as HTMLDivElement;
    expect(scrollEl).not.toBeNull();
    Object.defineProperty(scrollEl, "scrollTo", { value: scrollToSpy, configurable: true });
    vi.spyOn(scrollEl, "getBoundingClientRect").mockReturnValue({
      top: 0, bottom: 200, left: 0, right: 400, width: 400, height: 200, x: 0, y: 0, toJSON: () => ({}),
    });
    const row2 = container.querySelector('[data-quote-key="seg-2"]') as HTMLElement;
    vi.spyOn(row2, "getBoundingClientRect").mockReturnValue({
      top: 420, bottom: 500, left: 0, right: 400, width: 400, height: 80, x: 0, y: 420, toJSON: () => ({}),
    });

    // Switching activeSegmentId to off-screen row 2 scrolls it into view.
    rerender(
      <MeetingSidePanel
        meetingId="93"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => {}}
        lines={LINES}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => {}}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => {}}
        onClearTracker={() => {}}
        playableSegmentIds={playableIds}
        segmentAudioSpans={seeks}
        activeSegmentId="seg-2"
        isAudioPlaying={true}
        playbackClock={clock}
        pendingPrompt={null}
        onConsumePendingPrompt={() => {}}
      />,
    );
    expect(scrollToSpy).toHaveBeenCalledTimes(1);

    // Manual wheel scroll suppresses immediate auto-scroll when active segment advances again.
    fireEvent.wheel(scrollEl, { deltaY: -120 });
    const row1 = container.querySelector('[data-quote-key="seg-1"]') as HTMLElement;
    vi.spyOn(row1, "getBoundingClientRect").mockReturnValue({
      top: -200, bottom: -120, left: 0, right: 400, width: 400, height: 80, x: 0, y: -200, toJSON: () => ({}),
    });
    rerender(
      <MeetingSidePanel
        meetingId="93"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => {}}
        lines={LINES}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="vi"
        translationSnapshot={null}
        translationError=""
        onRetryTranslation={() => {}}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => {}}
        onClearTracker={() => {}}
        playableSegmentIds={playableIds}
        segmentAudioSpans={seeks}
        activeSegmentId="seg-1"
        isAudioPlaying={true}
        playbackClock={clock}
        pendingPrompt={null}
        onConsumePendingPrompt={() => {}}
      />,
    );
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
  });

  it("hides routine VI to EN progress counts while preserving Retry notice on translation error", () => {
    const onRetry = vi.fn();
    const { rerender } = render(
      <MeetingSidePanel
        meetingId="94"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => {}}
        lines={LINES}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="bilingual"
        translationSnapshot={{
          version: "meeting-translation.v2",
          meeting_id: 94,
          status: "complete",
          total: 16,
          completed: 16,
          retry_after: 0,
          groups: [],
        }}
        translationError=""
        onRetryTranslation={onRetry}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => {}}
        onClearTracker={() => {}}
        playableSegmentIds={new Set(["seg-1"])}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => {}}
      />,
    );

    expect(screen.queryByText(/VI to EN/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    rerender(
      <MeetingSidePanel
        meetingId="94"
        firstName="Quang"
        meetingsOnly={false}
        sideTab="transcript"
        onSideTabChange={() => {}}
        lines={LINES}
        processedNotes={[]}
        voiceReplies={[]}
        isLive={false}
        language="bilingual"
        translationSnapshot={null}
        translationError="Translation unavailable"
        onRetryTranslation={onRetry}
        speakerFilter=""
        trackerFilter=""
        onClearSpeaker={() => {}}
        onClearTracker={() => {}}
        playableSegmentIds={new Set(["seg-1"])}
        activeSegmentId={null}
        pendingPrompt={null}
        onConsumePendingPrompt={() => {}}
      />,
    );

    expect(screen.getByRole("status").textContent).toBe("Translation unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
