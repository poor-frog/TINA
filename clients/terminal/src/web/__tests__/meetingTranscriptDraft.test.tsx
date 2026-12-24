import { describe, it, expect, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import { mergeMeetingTranscriptLines } from "../MeetingDetailView";
import { MeetingSidePanel } from "../MeetingSidePanel";
import type { TranscriptLine } from "../../surfaces/meetingModel";
import type { LiveSegment } from "../../surfaces/meetingLive";

describe("mergeMeetingTranscriptLines — live merge & draft -> final", () => {
  it("preserves older durable lines beyond SSE replay window while overlaying live draft -> final", () => {
    const durable: TranscriptLine[] = [
      { id: "ch-0:1:1000", t: "15:56:39", speaker: "Unknown speaker", text: "chúc", tsMs: 1_795_683_399_000, completed: true },
      { id: "ch-0:2:2000", t: "15:56:48", speaker: "JKY LEE", text: "mất sớm", tsMs: 1_795_683_408_000, completed: true },
    ];
    const live: LiveSegment[] = [
      { id: "ch-0:2:2000", t: 1_795_683_408, tsMs: 1_795_683_408_000, speaker: "JKY LEE", text: "mất sớm", completed: true },
      { id: "ch-0:3:3000", t: 1_795_683_415, tsMs: 1_795_683_415_000, speaker: "JKY LEE", text: "đang nói dở", completed: false },
    ];

    const merged = mergeMeetingTranscriptLines(durable, live, {
      isLive: true,
      liveConnected: true,
      liveEnded: false,
    });

    expect(merged.map((l) => l.id)).toEqual(["ch-0:1:1000", "ch-0:2:2000", "ch-0:3:3000"]);
    expect(merged[0].text).toBe("chúc");
    expect(merged[2].completed).toBe(false);
    expect(merged[2].t).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(merged[2].t).not.toBe("00:00");
  });

  it("does not resurrect a retracted draft from stale durable poll", () => {
    const durable: TranscriptLine[] = [
      { id: "s1", t: "15:56:48", speaker: "JKY LEE", text: "mất sớm", tsMs: 1_795_683_408_000, completed: true },
      { id: "draft-retracted", t: "15:56:52", speaker: "JKY LEE", text: "stale draft", tsMs: 1_795_683_412_000, completed: false },
    ];
    const live: LiveSegment[] = [
      { id: "s1", t: 1_795_683_408, tsMs: 1_795_683_408_000, speaker: "JKY LEE", text: "mất sớm", completed: true },
    ];

    const merged = mergeMeetingTranscriptLines(durable, live, {
      isLive: true,
      liveConnected: true,
      liveEnded: false,
      retractedIds: ["draft-retracted"],
    });

    expect(merged.map((l) => l.id)).toEqual(["s1"]);
  });

  it("keeps recent finalized live lines when meeting transitions live -> post before durable catches up", () => {
    const durable: TranscriptLine[] = [
      { id: "s1", t: "15:56:48", speaker: "JKY LEE", text: "mất sớm", tsMs: 1_795_683_408_000, completed: true },
    ];
    const live: LiveSegment[] = [
      { id: "s1", t: 1_795_683_408, tsMs: 1_795_683_408_000, speaker: "JKY LEE", text: "mất sớm", completed: true },
      { id: "s2", t: 1_795_683_420, tsMs: 1_795_683_420_000, speaker: "JKY LEE", text: "câu cuối cùng", completed: true },
    ];

    const merged = mergeMeetingTranscriptLines(durable, live, {
      isLive: false,
      liveConnected: false,
      liveEnded: true,
    });

    expect(merged.map((l) => l.id)).toEqual(["s1", "s2"]);
    expect(merged[1].text).toBe("câu cuối cùng");
    expect(merged[1].completed).toBe(true);
  });
});

describe("MeetingSidePanel — draft -> final visual progression", () => {
  afterEach(() => cleanup());

  it("renders draft indicator & waiting hint for completed:false and clears them when finalized", () => {
    const baseProps = {
      meetingId: "26",
      firstName: "Quang",
      meetingsOnly: false,
      sideTab: "transcript" as const,
      onSideTabChange: () => {},
      processedNotes: [],
      voiceReplies: [],
      isLive: true,
      language: "bilingual" as const,
      translationSnapshot: null,
      translationError: "",
      onRetryTranslation: () => {},
      speakerFilter: "",
      trackerFilter: "",
      onClearSpeaker: () => {},
      onClearTracker: () => {},
      playableSegmentIds: new Set<string>(),
      activeSegmentId: null,
      pendingPrompt: null,
      onConsumePendingPrompt: () => {},
    };

    const draftLines: TranscriptLine[] = [
      { id: "seg-1", t: "15:56:48", speaker: "JKY LEE", text: "mất sớm", tsMs: 1_795_683_408_000, completed: true },
      { id: "seg-2", t: "15:56:56", speaker: "JKY LEE", text: "thắc mắc tại sao phụ nữ", tsMs: 1_795_683_416_000, completed: false },
    ];

    const { container, rerender } = render(<MeetingSidePanel {...baseProps} lines={draftLines} />);

    const draftRow = container.querySelector('[data-segment-id="seg-2"]');
    const finalRow = container.querySelector('[data-segment-id="seg-1"]');
    expect(draftRow?.getAttribute("data-draft")).toBe("true");
    expect(finalRow?.getAttribute("data-draft")).toBe("false");
    expect(screen.getByText("Draft")).toBeTruthy();
    expect(screen.getByText("thắc mắc tại sao phụ nữ…")).toBeTruthy();
    expect(screen.getByText("Waiting for utterance to finish…")).toBeTruthy();

    // Finalize seg-2 in place (same id, completed: true)
    const finalizedLines: TranscriptLine[] = [
      draftLines[0],
      { id: "seg-2", t: "15:56:56", speaker: "JKY LEE", text: "thắc mắc tại sao phụ nữ ở đây ít người biết chạy xe", tsMs: 1_795_683_416_000, completed: true },
    ];
    rerender(<MeetingSidePanel {...baseProps} lines={finalizedLines} />);

    expect(container.querySelector('[data-segment-id="seg-2"]')?.getAttribute("data-draft")).toBe("false");
    expect(screen.queryByText("Draft")).toBeNull();
    expect(screen.queryByText("Waiting for utterance to finish…")).toBeNull();
    expect(screen.getByText("thắc mắc tại sao phụ nữ ở đây ít người biết chạy xe")).toBeTruthy();
  });

  it("displays live partial translation draft in bilingual and English modes instead of discarding it", () => {
    const baseProps = {
      meetingId: "26",
      firstName: "Quang",
      meetingsOnly: false,
      sideTab: "transcript" as const,
      onSideTabChange: () => {},
      processedNotes: [],
      voiceReplies: [],
      isLive: true,
      translationError: "",
      onRetryTranslation: () => {},
      speakerFilter: "",
      trackerFilter: "",
      onClearSpeaker: () => {},
      onClearTracker: () => {},
      playableSegmentIds: new Set<string>(),
      activeSegmentId: null,
      pendingPrompt: null,
      onConsumePendingPrompt: () => {},
    };
    const draftLines: TranscriptLine[] = [
      { id: "seg-live", t: "15:56:56", speaker: "JKY LEE", text: "chúng ta cần kiểm tra", tsMs: 1_795_683_416_000, completed: false },
    ];
    const snapshot = {
      version: "meeting-translation.v2" as const,
      meeting_id: 26,
      target_language: "en" as const,
      status: "pending" as const,
      retry_after: 0,
      total: 1,
      completed: 0,
      groups: [
        {
          group_id: "live:seg-live",
          members: [{ segment_id: "seg-live", source_text: "chúng ta cần kiểm tra" }],
          source_text: "chúng ta cần kiểm tra",
          translated_text: "we need to check",
          ready: false,
          status: "waiting" as const,
          speaker_id: "",
          speaker_name: "JKY LEE",
          start_ms: 1_795_683_416_000,
          end_ms: 1_795_683_417_000,
        },
      ],
    };

    const { rerender } = render(
      <MeetingSidePanel {...baseProps} language="bilingual" lines={draftLines} translationSnapshot={snapshot} />,
    );
    expect(screen.getByText("chúng ta cần kiểm tra…")).toBeTruthy();
    expect(screen.getByText("we need to check")).toBeTruthy();
    expect(screen.queryByText("Waiting for utterance to finish…")).toBeNull();

    rerender(
      <MeetingSidePanel {...baseProps} language="en" lines={draftLines} translationSnapshot={snapshot} />,
    );
    expect(screen.getByText("we need to check…")).toBeTruthy();
    expect(screen.queryByText("Waiting for utterance to finish…")).toBeNull();

    // P1-4: Once live ASR grows past an older short prefix draft, en/vi must NOT truncate newly spoken words.
    const grownDraftLines: TranscriptLine[] = [
      { id: "seg-live", t: "15:56:56", speaker: "JKY LEE", text: "chúng ta cần kiểm tra thêm pipeline ASR mới", tsMs: 1_795_683_416_000, completed: false },
    ];
    rerender(
      <MeetingSidePanel {...baseProps} language="en" lines={grownDraftLines} translationSnapshot={snapshot} />,
    );
    expect(screen.getByText("chúng ta cần kiểm tra thêm pipeline ASR mới…")).toBeTruthy();
    expect(screen.queryByText("we need to check…")).toBeNull();

    // In bilingual mode, primary keeps full growing ASR while secondary still displays the helpful prefix draft.
    rerender(
      <MeetingSidePanel {...baseProps} language="bilingual" lines={grownDraftLines} translationSnapshot={snapshot} />,
    );
    expect(screen.getByText("chúng ta cần kiểm tra thêm pipeline ASR mới…")).toBeTruthy();
    expect(screen.getByText("we need to check")).toBeTruthy();
  });

  it("displays 3A grouped fallback and 3B clean Vietnamese ASR directly in vi mode with no toggle button", () => {
    const baseProps = {
      meetingId: "26",
      firstName: "Quang",
      meetingsOnly: false,
      sideTab: "transcript" as const,
      onSideTabChange: () => {},
      processedNotes: [],
      voiceReplies: [],
      isLive: false,
      language: "vi" as const,
      translationError: "",
      onRetryTranslation: () => {},
      speakerFilter: "",
      trackerFilter: "",
      onClearSpeaker: () => {},
      onClearTracker: () => {},
      playableSegmentIds: new Set<string>(["s1", "s2"]),
      activeSegmentId: null,
      pendingPrompt: null,
      onConsumePendingPrompt: () => {},
    };
    const rawLines: TranscriptLine[] = [
      { id: "s1", t: "10:00:01", speaker: "Quang", text: "ờ hôm nay chúng ta", tsMs: 1_795_683_401_000, endTsMs: 1_795_683_402_500, completed: true },
      { id: "s2", t: "10:00:03", speaker: "Quang", text: "review viegem nhé", tsMs: 1_795_683_403_000, endTsMs: 1_795_683_404_500, completed: true },
    ];

    // 1. Before server snapshot arrives (or offline), 3A groups fragmented same-speaker lines cleanly.
    const { container, rerender } = render(
      <MeetingSidePanel {...baseProps} lines={rawLines} translationSnapshot={null} />,
    );
    expect(screen.getByText("ờ hôm nay chúng ta review viegem nhé")).toBeTruthy();
    expect(container.querySelectorAll('[data-transcript-segments]').length).toBe(1);
    expect(screen.queryByRole("button", { name: /original/i })).toBeNull();

    // 2. Stale English snapshot must never leak English text into vi mode.
    rerender(
      <MeetingSidePanel
        {...baseProps}
        lines={rawLines}
        translationSnapshot={{
          version: "meeting-translation.v2",
          meeting_id: 26,
          target_language: "en",
          status: "complete",
          retry_after: 0,
          total: 1,
          completed: 1,
          groups: [
            {
              group_id: "phrase:s1",
              members: [
                { segment_id: "s1", source_text: "ờ hôm nay chúng ta" },
                { segment_id: "s2", source_text: "review viegem nhé" },
              ],
              source_text: "ờ hôm nay chúng ta review viegem nhé",
              translated_text: "Today we review VieGem.",
              ready: true,
              status: "complete",
              speaker_id: "",
              speaker_name: "Quang",
              start_ms: 1_795_683_401_000,
              end_ms: 1_795_683_404_500,
            },
          ],
        }}
      />,
    );
    expect(screen.queryByText("Today we review VieGem.")).toBeNull();
    expect(screen.getByText("ờ hôm nay chúng ta review viegem nhé")).toBeTruthy();

    // 3. Clean Vietnamese overlay (target_language: "vi") replaces display directly without any toggle button.
    rerender(
      <MeetingSidePanel
        {...baseProps}
        lines={rawLines}
        translationSnapshot={{
          version: "meeting-translation.v2",
          meeting_id: 26,
          target_language: "vi",
          status: "complete",
          retry_after: 0,
          total: 1,
          completed: 1,
          groups: [
            {
              group_id: "phrase:s1",
              members: [
                { segment_id: "s1", source_text: "ờ hôm nay chúng ta" },
                { segment_id: "s2", source_text: "review viegem nhé" },
              ],
              source_text: "ờ hôm nay chúng ta review viegem nhé",
              translated_text: "Hôm nay chúng ta review VieGem nhé.",
              ready: true,
              status: "complete",
              speaker_id: "",
              speaker_name: "Quang",
              start_ms: 1_795_683_401_000,
              end_ms: 1_795_683_404_500,
            },
          ],
        }}
      />,
    );
    expect(screen.getByText("Hôm nay chúng ta review VieGem nhé.")).toBeTruthy();
    expect(screen.queryByText("ờ hôm nay chúng ta review viegem nhé")).toBeNull();
    expect(screen.queryByRole("button", { name: /original/i })).toBeNull();
  });
});
